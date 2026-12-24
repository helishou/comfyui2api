import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { setEngineDirs } from "../dirs.js";
import { openEngineDatabase } from "../storage/database.js";
import { createEngineTaskStore } from "../storage/task-store.js";
import { failTasksBoundToEngineCrash } from "./local-engines.js";

/** 引擎崩溃收敛：托管引擎进程意外退出时，绑定在该引擎上的运行中任务立即失败，
 * 不再悬空等执行器超时（30 分钟无进展看门狗）或被后端收敛成「已取消」。 */
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-crash-"));
    const dirs = { dataDir: root, mediaDir: path.join(root, "runtime-media"), mediaToolsDir: "" };
    setEngineDirs(dirs);
    const db = openEngineDatabase(path.join(root, "engine.sqlite"));
    const tasks = createEngineTaskStore(db);
    const published: Array<{ type: string; entityId: string; payload: Record<string, unknown> }> = [];
    const publish = (event: { type: string; entityId: string; payload: Record<string, unknown> }) => published.push(event);
    const cleanup = () => { try { db.close(); } catch { /* 已关闭 */ } try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 文件锁偶发，留给系统临时目录 */ } };
    return { tasks, publish, published, cleanup };
}

function runningBoundTask(tasks: ReturnType<typeof createEngineTaskStore>, driver: string, base: string) {
    const task = tasks.create("workflow", { prompt: "p" }, {});
    tasks.update(task.id, { status: "running" });
    tasks.addEvent(task.id, "local_engine.bound", { driver, base });
    return task.id;
}

test("绑定在崩溃引擎上的运行中任务立即失败并带 engine_crashed 事件", () => {
    const { tasks, publish, published, cleanup } = fixture();
    try {
        const victim = runningBoundTask(tasks, "comfyui", "http://127.0.0.1:8188");

        const affected = failTasksBoundToEngineCrash(tasks, publish, "comfyui", "http://127.0.0.1:8188/", "引擎已退出（-1073741819）");

        assert.deepEqual(affected, [victim]);
        const state = tasks.getState(victim);
        assert.equal(state?.status, "failed");
        const summary = tasks.get(victim);
        assert.match(summary?.error ?? "", /^engine_crashed: 引擎已退出/);
        const events = tasks.events(victim).map(e => e.type);
        assert.ok(events.includes("engine_crashed"), "应落 engine_crashed 事件");
        assert.deepEqual(published.map(e => e.type), ["task.failed"]);
        assert.equal(published[0]?.entityId, victim);
    } finally { cleanup(); }
});

test("其他引擎/其他基址/未绑定/queued 任务不受牵连", () => {
    const { tasks, publish, published, cleanup } = fixture();
    try {
        const telaBound = runningBoundTask(tasks, "tela", "http://127.0.0.1:8765");
        const otherBase = runningBoundTask(tasks, "comfyui", "http://127.0.0.1:9999");
        const unbound = (() => { const t = tasks.create("workflow", {}, {}); tasks.update(t.id, { status: "running" }); return t.id; })();
        const queuedBound = (() => { const t = tasks.create("workflow", {}, {}); tasks.addEvent(t.id, "local_engine.bound", { driver: "comfyui", base: "http://127.0.0.1:8188" }); return t.id; })();

        const affected = failTasksBoundToEngineCrash(tasks, publish, "comfyui", "http://127.0.0.1:8188", "引擎已退出（1）");

        assert.deepEqual(affected, []);
        for (const id of [telaBound, otherBase, unbound]) {
            assert.equal(tasks.getState(id)?.status, "running", `${id} 不应被牵连`);
        }
        assert.equal(tasks.getState(queuedBound)?.status, "queued", "queued 任务不应被牵连");
        assert.equal(published.length, 0);
    } finally { cleanup(); }
});

test("同一任务多个 bound 事件时按最后一次归属判定", () => {
    const { tasks, publish, cleanup } = fixture();
    try {
        const migrated = runningBoundTask(tasks, "comfyui", "http://127.0.0.1:8188");
        tasks.addEvent(migrated, "local_engine.bound", { driver: "tela", base: "http://127.0.0.1:8765" });

        const affected = failTasksBoundToEngineCrash(tasks, publish, "comfyui", "http://127.0.0.1:8188", "引擎已退出");
        assert.deepEqual(affected, [], "最后一次 bound 已迁到 tela，comfyui 崩溃不应牵连");

        const affected2 = failTasksBoundToEngineCrash(tasks, publish, "tela", "http://127.0.0.1:8765", "引擎已退出");
        assert.deepEqual(affected2, [migrated]);
        assert.equal(tasks.getState(migrated)?.status, "failed");
    } finally { cleanup(); }
});
