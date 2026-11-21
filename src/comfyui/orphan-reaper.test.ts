import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "../server/engine.js";

type ComfyMode = "gone" | "alive-queue" | "alive-history" | "unreachable";

async function boot(mode: ComfyMode) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-reap-"));
    let comfy = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url?.startsWith("/queue")) {
            if (mode === "unreachable") { res.statusCode = 500; res.end("{}"); return; }
            const entry = mode === "alive-queue"
                ? [[1, "p-kept", { inputs: {} }, { client_id: "task-kept", extra_data: {} }]]
                : [];
            res.end(JSON.stringify({ queue_running: entry, queue_pending: [] }));
            return;
        }
        if (req.url?.startsWith("/history")) {
            const history: Record<string, unknown> = mode === "alive-history"
                ? { "p-kept": { prompt: [null, { client_id: "task-kept" }], status: { status_str: "success" }, outputs: {} } }
                : {};
            res.end(JSON.stringify(history));
            return;
        }
        res.end("{}");
    });
    await new Promise<void>((resolve) => comfy.listen(0, "127.0.0.1", resolve));
    const port = (comfy.address() as { port: number }).port;
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: `http://127.0.0.1:${port}` });
    return {
        engine,
        async close() {
            await new Promise<void>((resolve) => comfy.close(() => resolve()));
            engine.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

function orphan(app: ReturnType<typeof createEngine>, id: string, withPrompt: boolean) {
    app.tasks.create(id, "workflow", {}, {});
    app.tasks.update(id, { status: "running" });
    if (withPrompt) app.tasks.addEvent(id, "submitted", { promptId: `p-${id}` });
}

test("孤儿回收：ComfyUI 在线但记录已消失 → 判 failed 并写可读错误", async () => {
    const app = await boot("gone");
    try {
        orphan(app.engine, "task-gone", true);
        const r = await app.engine.bridge.reapOrphanTasks();
        assert.equal(r.scanned, 1);
        assert.equal(r.failed, 1);
        assert.equal(r.resumed, 0);
        const task = app.engine.tasks.get("task-gone")!;
        assert.equal(task.status, "failed");
        assert.match(task.error || "", /重启|没有产出|可直接重跑/);
        const errEvt = app.engine.tasks.events("task-gone").find((e) => e.type === "error");
        assert.equal(errEvt?.payload.orphanReaped, true);
    } finally { await app.close(); }
});

test("孤儿回收：无 submitted.promptId 的运行中任务不碰（避免误杀排队/父任务）", async () => {
    const app = await boot("gone");
    try {
        orphan(app.engine, "task-noprompt", false);
        const r = await app.engine.bridge.reapOrphanTasks();
        assert.equal(r.scanned, 0, "没有提交凭证就不纳入回收候选");
        assert.equal(app.engine.tasks.get("task-noprompt")!.status, "running");
    } finally { await app.close(); }
});

test("孤儿回收：ComfyUI 不可达 → 保留任务，不误判失败", async () => {
    const app = await boot("unreachable");
    try {
        orphan(app.engine, "task-offline", true);
        const r = await app.engine.bridge.reapOrphanTasks();
        assert.equal(r.scanned, 1);
        assert.equal(r.unreachable, 1, "HTTP 500 / fetch 失败算不可达");
        assert.equal(r.failed, 0);
        assert.equal(app.engine.tasks.get("task-offline")!.status, "running");
    } finally { await app.close(); }
});

test("孤儿回收：僵尸落在最近 100 条之外仍能回收（不能依赖 list() 默认 limit）", async () => {
    const app = await boot("gone");
    try {
        // 先建僵尸（created_at 最早），再造 120 个更新的终态任务把它挤出 list() 默认前 100 条
        orphan(app.engine, "task-ancient", true);
        for (let i = 0; i < 120; i++) {
            const t = app.engine.tasks.create(`noise-${i}`, "workflow", {}, {});
            app.engine.tasks.update(t.id, { status: "succeeded", result: {} });
        }
        assert.equal(app.engine.tasks.list().some((t) => t.id === "task-ancient"), false, "前置条件：僵尸不在默认列表里");
        const r = await app.engine.bridge.reapOrphanTasks();
        assert.equal(r.scanned, 1);
        assert.equal(r.failed, 1);
        assert.equal(app.engine.tasks.get("task-ancient")!.status, "failed");
    } finally { await app.close(); }
});
