import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { setEngineDirs } from "../dirs.js";
import { openEngineDatabase } from "./database.js";
import { createEngineMediaStore, repairMediaFilePaths } from "./media-store.js";
import { createEnginePersistence } from "./persistence.js";
import { createEngineSettingStore } from "./settings-store.js";
import { createEngineTaskStore } from "./task-store.js";

function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-store-"));
    const dirs = { dataDir: root, mediaDir: path.join(root, "runtime-media"), mediaToolsDir: "" };
    setEngineDirs(dirs);
    const db = openEngineDatabase(path.join(root, "engine.sqlite"));
    return { root, dirs, db, tasks: createEngineTaskStore(db), media: createEngineMediaStore(db), settings: createEngineSettingStore(db), persistence: createEnginePersistence(db) };
}

test("任务台账：创建/更新/取消/事件/终态过滤", () => {
    const { db, tasks, root } = fixture();
    try {
        const created = tasks.create("workflow", { prompt: "x" }, { a: 1 });
        assert.equal(created.status, "queued");
        assert.equal(created.progress, 0);

        const updated = tasks.update(created.id, { status: "running", progress: 0.4 });
        assert.equal(updated.status, "running");
        const events = tasks.events(created.id);
        assert.deepEqual(events.map((event) => event.type), ["status"], "创建不写事件，状态变更才追一条");
        assert.deepEqual(events[0].payload, { status: "running" });

        const done = tasks.update(created.id, { status: "succeeded", progress: 1, result: { media: [] } });
        assert.equal(done.status, "succeeded");
        assert.deepEqual(done.result, { media: [] });
        // 终态任务不再被取消
        assert.equal(tasks.cancel(created.id).status, "succeeded");

        const pending = tasks.create("client-task", "workflow", {}, {});
        assert.equal(pending.id, "client-task");
        assert.equal(tasks.cancel("client-task").status, "cancelled");
        assert.equal(tasks.update("client-task", {status:"succeeded",result:{media:["late.mp4"]}}).status,"cancelled");
        assert.equal(tasks.get("client-task")?.result,null);
        assert.equal(tasks.transitionH3("client-task","cancelled",0,{status:"running",result:{}},{type:"late",payload:{}}),null);
        assert.equal(tasks.list({ status: "succeeded" }).length, 1);
        assert.equal(tasks.list({ status: "queued" }).length, 0);
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("任务台账：transitionH3 用状态+revision 做比较交换", () => {
    const { db, tasks, root } = fixture();
    try {
        const task = tasks.create("canvas-h3-run", {}, {});
        const first = tasks.transitionH3(task.id, "queued", 0, { status: "awaiting_confirmation", result: { step: 1 } }, { type: "confirm", payload: { ok: true } });
        assert.equal(first?.status, "awaiting_confirmation");
        // revision 已推进：同一个期望值再提交一次必须失败，不能覆盖
        assert.equal(tasks.transitionH3(task.id, "queued", 0, { status: "failed", result: {} }, { type: "x", payload: {} }), null);
        const stale = tasks.transitionH3(task.id, "awaiting_confirmation", 0, { status: "failed", result: {} }, { type: "x", payload: {} });
        assert.equal(stale, null);
        const second = tasks.transitionH3(task.id, "awaiting_confirmation", 1, { status: "succeeded", result: { ok: 1 } }, { type: "done", payload: {} });
        assert.equal(second?.status, "succeeded");
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("媒体库：写入/探测/读取/删除，storeStream 会算 sha256", async () => {
    const { db, media, root } = fixture();
    try {
        const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
        const stored = media.store(png, { mimeType: "image/png", category: "output", width: 8, height: 8 });
        assert.match(stored.storageKey, /^output:/);
        assert.equal(stored.bytes, png.length);
        assert.equal(media.meta(stored.storageKey)?.width, 8);
        assert.deepEqual(await media.read(stored.storageKey), png);
        assert.equal(media.url(stored), `/media/${encodeURIComponent(stored.storageKey)}`);

        const { Readable } = await import("node:stream");
        const streamed = await media.storeStream(Readable.from([png.subarray(0, 8), png.subarray(8)]), { category: "output" });
        assert.equal(streamed.mimeType, "image/png", "前缀嗅探应认出 PNG");
        assert.equal(streamed.sha256.length, 64);
        assert.equal(streamed.bytes, png.length);

        const dataUrl = media.storeDataUrl(`data:image/png;base64,${png.toString("base64")}`, "a.png");
        assert.equal(dataUrl.mimeType, "image/png");
        assert.ok(fs.existsSync(dataUrl.path));

        assert.equal(media.delete(stored.storageKey), 1);
        assert.equal(media.meta(stored.storageKey), null);
        assert.equal(media.delete("output:missing"), 0);
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("设置与持久化：工作流配置、字段反查、生成日志", () => {
    const { db, settings, persistence, root } = fixture();
    try {
        settings.set("comfyui.url", "http://127.0.0.1:8188");
        assert.equal(settings.get("comfyui.url"), "http://127.0.0.1:8188");
        settings.delete("comfyui.url");
        assert.equal(settings.get("comfyui.url"), undefined);

        persistence.upsertWorkflowConfig("custom/a.json", {
            title: "A", operation: "t2i", runningHubProfileId: "profile-1",
            fieldsJson: JSON.stringify([{ id: "prompt", node: "1", input: "text", name: "提示词", type: "text", isPrompt: true }]),
        });
        const row = persistence.getWorkflowConfig("custom/a.json");
        assert.equal(row?.title, "A");
        assert.deepEqual(persistence.listWorkflowNamesByRunningHubProfile("profile-1"), ["custom/a.json"]);
        const fields = persistence.getWorkflowFieldDefinitionsByIds(["prompt"]);
        assert.equal(fields[0]?.workflowName, "custom/a.json");

        persistence.upsertWorkflowConfig("custom/a.json", { title: "B" });
        assert.equal(persistence.getWorkflowConfig("custom/a.json")?.title, "B", "部分更新保留其它列");
        assert.equal(persistence.getWorkflowConfig("custom/a.json")?.runningHubProfileId, "profile-1");

        const log = persistence.createGenerationLog({
            projectId: "", status: "running", platform: "workflow", workflow: "custom/a.json",
            references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 0,
            outputs: [], params: {},
        });
        const finished = persistence.updateGenerationLog(log.id, { status: "success", outputs: [{ url: "/media/x" }], durationMs: 1200 });
        assert.equal(finished.status, "success");
        assert.deepEqual(finished.outputs, [{ url: "/media/x" }]);
        assert.equal(persistence.listGenerationLogs({ status: "success" }).length, 1);
        assert.equal(persistence.listGenerationLogs({ status: "failed" }).length, 0);

        assert.equal(persistence.deleteWorkflowConfig("custom/a.json"), 1);
        assert.equal(persistence.getWorkflowConfig("custom/a.json"), null);
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("媒体路径校正：DB 里旧根目录下的路径改到当前 mediaDir（存在才改）", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-mediafix-"));
    const legacyRoot = path.join(root, "legacy-media");
    const currentRoot = path.join(root, "runtime-media");
    setEngineDirs({ dataDir: root, mediaDir: currentRoot, mediaToolsDir: "" });
    fs.mkdirSync(path.join(legacyRoot, "output"), { recursive: true });
    fs.mkdirSync(path.join(currentRoot, "output"), { recursive: true });
    const currentFile = path.join(currentRoot, "output", "abc.mp4");
    fs.writeFileSync(currentFile, "x");
    const db = openEngineDatabase(path.join(root, "engine.sqlite"));
    db.prepare("INSERT INTO media_files (storage_key, file_path, mime_type, bytes, created_at) VALUES (?, ?, ?, ?, ?)")
        .run("output:abc", path.join(legacyRoot, "output", "abc.mp4"), "video/mp4", 1, new Date().toISOString());

    assert.equal(repairMediaFilePaths(db, legacyRoot, currentRoot), 1);
    const row = db.prepare("SELECT file_path FROM media_files WHERE storage_key = ?").get("output:abc") as { file_path: string };
    assert.equal(row.file_path, currentFile);
    assert.equal(repairMediaFilePaths(db, legacyRoot, currentRoot), 0, "重复调用应幂等");
});

test("任务摘要排除原始输入及选项，过滤分页、产物和完整查询不变", () => {
    const { db, tasks, root } = fixture();
    try {
        const big = "x".repeat(128 * 1024);
        for (let i = 0; i < 18; i++) {
            const id = `task-${i}`;
            tasks.create(id, i % 2 ? "image" : "workflow", { prompt: big }, { graph: big });
            tasks.update(id, { model: i % 3 ? "a" : "b", status: i % 4 ? "succeeded" : "failed", result: { media: [{ storageKey: id }] } });
        }
        for (const status of [undefined, "failed", "succeeded"] as const) for (const model of [undefined, "a", "b"]) {
            for (const kind of [undefined, "image", "workflow"]) for (const offset of [0, 2]) {
                const filter = { kind, status, model, limit: 3, offset };
                const full = tasks.list(filter);
                const lite = tasks.listSummaries(filter);
                assert.deepEqual(lite, full.map(task => ({ ...task, input: {}, params: {} })));
                for (const task of full) assert.equal(task.input.prompt, big);
            }
        }
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("流式入库：读流或文件类型判断失败不得遗留临时文件或覆盖旧文件", async () => {
    const { db, media, dirs, root } = fixture();
    const { Readable } = await import("node:stream");
    try {
        const old = Buffer.from("old");
        const { storageKey } = media.store(old, { storageKey: "output:keep" });
        const files = () => fs.readdirSync(path.join(dirs.mediaDir, "output"));
        const before = files();
        const broken = Readable.from((async function* () { yield Buffer.from("new"); throw new Error("断流"); })());
        await assert.rejects(media.storeStream(broken, { storageKey }), /断流/);
        await assert.rejects(media.storeStream(Readable.from(["new"]), {
            storageKey, resolveMimeType: () => { throw new Error("类型无效"); },
        }), /类型无效/);
        assert.deepEqual(files(), before);
        assert.deepEqual(await media.read(storageKey), old);
        assert.equal(media.list().length, 1);
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("流式入库：同键并发写互不串流，最终文件、字节数与哈希一致", async () => {
    const { db, media, root } = fixture();
    const { Readable } = await import("node:stream");
    const { createHash } = await import("node:crypto");
    try {
        const storageKey = "output:race";
        const inputs = [Buffer.alloc(512, 4), Buffer.alloc(32, 1), Buffer.alloc(2048, 2)];
        const writes = await Promise.allSettled(inputs.map(bytes =>
            media.storeStream(Readable.from([bytes.subarray(0, 1), bytes.subarray(1)]), { storageKey })));
        const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
        for (const [i, result] of writes.entries()) {
            assert.equal(result.status, "fulfilled");
            assert.equal(result.value.sha256, sha(inputs[i]));
            assert.deepEqual(result.value.prefix, inputs[i].subarray(0, 64));
        }
        const bytes = await media.read(storageKey);
        assert.ok(inputs.some(input => input.equals(bytes)));
        assert.equal(media.meta(storageKey)?.bytes, bytes.length);
        assert.equal(media.meta(storageKey)?.sha256, sha(bytes));
    } finally {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("单任务轻量查询不缓存状态，不解析原图与工作流，视频只保留两个选项", () => {
    const db = openEngineDatabase(":memory:");
    try {
        const tasks = createEngineTaskStore(db);
        const options = { seconds: "07", size: "720×1280" };
        const task = tasks.create("video", { image: "raw" }, { graph: "large", ...options });
        const { id } = task;
        assert.deepEqual(tasks.getSummary(id), { ...task, input: {}, params: {} });
        assert.deepEqual(tasks.getSummary(id, true), { ...task, input: {}, params: options });
        assert.equal(tasks.getState(id)?.status, "queued");
        const changed = tasks.update(id, { progress: 0.5, status: "running", result: { seed: 7, media: [{ storageKey: "frame" }] } });
        assert.equal(tasks.getState(id)?.progress, 0.5);
        assert.deepEqual(tasks.getSummary(id), { ...changed, input: {}, params: {} });
        assert.deepEqual(tasks.get(id), changed);
        db.prepare("UPDATE tasks SET params_json = 'invalid' WHERE id = ?").run(id);
        assert.deepEqual(tasks.getSummary(id, true)?.params, {});
        db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
        assert.equal(tasks.getState(id), null);
        assert.equal(tasks.getSummary(id), null);
        assert.throws(() => tasks.update(id, { status: "failed" }), /任务不存在/);
    } finally { db.close(); }
});
