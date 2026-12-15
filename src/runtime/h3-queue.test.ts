import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { openEngineDatabase } from "../storage/database.js";
import { createEngineSettingStore } from "../storage/settings-store.js";
import { createEngineTaskStore } from "../storage/task-store.js";
import { H3ExecutionQueue, type H3Provider } from "./h3-queue.js";

test("H3：任意 5 项本地 / 云顺序，取消、重复入队和等待确认都不越过槽位", async () => {
    // 穷举 2^5 个 provider 序列；同步入队，显式释放 barrier，不依赖计时。
    for (let mask = 0; mask < 32; mask++) {
        const db = openEngineDatabase(":memory:");
        try {
            const tasks = createEngineTaskStore(db);
            const settings = createEngineSettingStore(db);
            settings.set("runninghub.config", { concurrency: 2 });
            const queue = new H3ExecutionQueue(tasks, settings, true);
            queue.holdForConfirmation("first");
            const provider = (i: number): H3Provider => (mask >> i) & 1 ? "runninghub" : "local";
            const starts: number[] = [];
            let release!: () => void;
            const barrier = new Promise<void>(resolve => { release = resolve; });
            for (let i = 0; i < 5; i++) {
                const task = tasks.create(String(i), "canvas-h3-run", {}, {});
                const work = async () => { starts.push(i); await barrier; };
                queue.enqueue(task, provider(i), work);
                queue.enqueue(task, provider(i), work);
            }
            const cancelled = mask % 5;
            tasks.cancel(String(cancelled));
            const pending = [0, 1, 2, 3, 4].filter(i => i !== cancelled);
            const remote = pending.filter(i => provider(i) === "runninghub");
            const local = pending.filter(i => provider(i) === "local");
            queue.activate();
            await setImmediate();
            assert.deepEqual(starts, remote.slice(0, 2));
            queue.releaseConfirmationHold("first");
            await setImmediate();
            assert.deepEqual(starts, [...remote.slice(0, 2), ...local.slice(0, 1)]);
            release();
            await setImmediate();
            assert.deepEqual(starts.filter(i => provider(i) === "runninghub"), remote);
            assert.deepEqual(starts.filter(i => provider(i) === "local"), local);
            for (const id of pending) assert.equal(tasks.events(String(id)).filter(event => event.type === "h3_dispatching").length, 1);
            assert.equal(queue.status().local.active + queue.status().runninghub.active, 0);
        } finally {
            db.close();
        }
    }
});

test("H3：单轮排队扫描只取一次并发设置，刷新时再读取最新值", async () => {
    const db = openEngineDatabase(":memory:");
    try {
        const tasks = createEngineTaskStore(db);
        const settings = createEngineSettingStore(db);
        const queue = new H3ExecutionQueue(tasks, settings, true);
        let reads = 0;
        const get = settings.get;
        settings.get = (key) => { reads++; return get(key); };
        const barrier = new Promise<void>(() => {});
        for (let i = 0; i < 128; i++) {
            queue.enqueue(tasks.create(String(i), "workflow", {}, {}), "runninghub", () => barrier);
        }
        queue.activate();
        assert.equal(reads, 1);
        assert.deepEqual(queue.status().runninghub, { capacity: 1, active: 1, queued: 127 });
        settings.set("runninghub.config", { concurrency: 3 });
        queue.refresh();
        assert.deepEqual(queue.status().runninghub, { capacity: 3, active: 3, queued: 125 });
        await setImmediate();
    } finally {
        db.close();
    }
});

test("批量查询只取排队 ID，超过单批的取消和缺失不占槽；宿主可不实现该优化", async () => {
    for (const batch of [true, false]) {
        const db = openEngineDatabase(":memory:");
        try {
            const tasks = createEngineTaskStore(db);
            if (!batch) delete tasks.queuedIds;
            const settings = createEngineSettingStore(db);
            const queue = new H3ExecutionQueue(tasks, settings, true);
            queue.holdForConfirmation("first");
            const ids = Array.from({ length: 525 }, (_, i) => "job-" + i);
            const starts: string[] = [];
            for (const id of ids) {
                queue.enqueue(tasks.create(id, "workflow", {}, {}), "local", async () => { starts.push(id); });
            }
            for (const id of ids.slice(0, -2)) tasks.cancel(id);
            db.prepare("DELETE FROM tasks WHERE id = ?").run(ids.at(-2)!);
            const get = tasks.get;
            let reads = 0;
            tasks.get = id => { reads++; return get(id); };
            queue.activate();
            assert.equal(queue.status().local.queued, 1);
            assert.equal(reads, batch ? 0 : ids.length);
            queue.releaseConfirmationHold("first");
            await setImmediate();
            assert.deepEqual(starts, [ids.at(-1)]);
        } finally { db.close(); }
    }
});

test("派发与工作回调之间被取消，不得调用生成函数，且槽位必须让给下一项", async () => {
    const db = openEngineDatabase(":memory:");
    try {
        const tasks = createEngineTaskStore(db);
        const queue = new H3ExecutionQueue(tasks, createEngineSettingStore(db));
        const started: string[] = [];
        for (const id of ["cancel", "next"]) {
            queue.enqueue(tasks.create(id, "workflow", {}, {}), "local", async () => { started.push(id); });
        }
        tasks.cancel("cancel");
        queue.cancel("cancel");
        await setImmediate();
        assert.deepEqual(started, ["next"]);
        assert.deepEqual(queue.status().local, { capacity: 1, active: 0, queued: 0 });
    } finally { db.close(); }
});

test("恢复确认槽使用摘要；派发后取消仍读最新状态，老宿主无轻量查询时也生效", async () => {
    for (const legacy of [true, false]) {
        const db = openEngineDatabase(":memory:");
        try {
            const store = createEngineTaskStore(db);
            const hold = store.create("waiting", "canvas-h3-run", { text: "x".repeat(1024) }, {});
            store.update(hold.id, { status: "awaiting_confirmation" });
            let fullLists = 0, fullReads = 0;
            const tasks: import("../contracts.js").TaskStore = {
                ...store,
                list(filter) { fullLists++; return store.list(filter); },
                get(id) { fullReads++; return store.get(id); },
            };
            if (legacy) {
                delete tasks.getState;
                Reflect.deleteProperty(tasks, "listSummaries");
            }
            const queue = new H3ExecutionQueue(tasks, createEngineSettingStore(db));
            assert.equal(fullLists, legacy ? 1 : 0);
            assert.equal(queue.status().local.active, 1);
            let starts = 0;
            const job = tasks.create("job", "canvas-h3-run", {}, {});
            queue.enqueue(job, "local", async () => { starts++; });
            queue.releaseConfirmationHold(hold.id);
            fullReads = 0;
            tasks.cancel(job.id);
            await setImmediate();
            assert.equal(fullReads, legacy ? 1 : 0);
            assert.equal(starts, 0);
            assert.deepEqual(queue.status().local, { capacity: 1, active: 0, queued: 0 });
        } finally { db.close(); }
    }
});
