import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

async function boot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-control-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), authorization: "Bearer t", ...(init.headers ?? {}) } });
    return {
        engine,
        call,
        async close() {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            engine.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

test("实例：地址列表 + 本机根目录，增删与校验", async () => {
    const app = await boot();
    try {
        assert.deepEqual((await (await app.call("/api/instances")).json() as { data: unknown[] }).data, []);

        const bad = await app.call("/api/instances", { method: "POST", body: JSON.stringify({ url: "not-a-url" }) });
        assert.equal(bad.status, 400, "非法地址要被挡下");

        const added = await app.call("/api/instances", { method: "POST", body: JSON.stringify({ url: "http://127.0.0.1:8188/", root: "E:/ComfyUI/" }) });
        assert.equal(added.status, 200);
        const listed = (await (await app.call("/api/instances")).json() as { data: Array<{ url: string; root: string | null }> }).data;
        assert.deepEqual(listed.map((item) => item.url), ["http://127.0.0.1:8188"], "末尾斜杠要去掉");
        assert.equal(listed[0].root, "E:/ComfyUI");

        const rooted = await app.call("/api/instances/root", { method: "PUT", body: JSON.stringify({ url: "http://127.0.0.1:8188", root: "" }) });
        assert.equal(rooted.status, 200);
        assert.equal((await rooted.json() as { root: string | null }).root, null, "空根目录表示删掉这条");

        assert.equal((await app.call(`/api/instances?url=${encodeURIComponent("http://127.0.0.1:8188")}`, { method: "DELETE" })).status, 200);
        assert.deepEqual((await (await app.call("/api/instances")).json() as { data: unknown[] }).data, []);
    } finally {
        await app.close();
    }
});

test("运行日志：落库、按条件查、批量删", async () => {
    const app = await boot();
    try {
        app.engine.persistence.createGenerationLog({ status: "success", platform: "workflow", workflow: "MiniMax_H3.json", prompt: "一只猫" } as never);
        app.engine.persistence.createGenerationLog({ status: "failed", platform: "canvas", model: "Drama3-TTS.json" } as never);

        const all = (await (await app.call("/api/logs")).json() as { data: Array<{ id: string; model: string }> }).data;
        assert.equal(all.length, 2);

        const succeeded = (await (await app.call("/api/logs?status=success")).json() as { data: Array<{ id: string }> }).data;
        assert.equal(succeeded.length, 1);

        const removed = await app.call("/api/logs", { method: "DELETE", body: JSON.stringify({ ids: all.map((log) => log.id) }) });
        assert.equal((await removed.json() as { removed: number }).removed, 2);
        assert.equal((await (await app.call("/api/logs")).json() as { data: unknown[] }).data.length, 0);
    } finally {
        await app.close();
    }
});

test("运行历史按工作流聚合", async () => {
    const app = await boot();
    try {
        app.engine.persistence.createGenerationLog({ status: "success", platform: "workflow", workflow: "MiniMax_H3.json" } as never);
        app.engine.persistence.createGenerationLog({ status: "failed", platform: "workflow", workflow: "MiniMax_H3.json" } as never);
        app.engine.persistence.createGenerationLog({ status: "running", platform: "workflow", workflow: "Drama3-TTS.json" } as never);

        const summary = (await (await app.call("/api/logs/summary")).json() as { data: Array<{ workflow: string; total: number; succeeded: number; failed: number; running: number }> }).data;
        const h3 = summary.find((row) => row.workflow === "MiniMax_H3.json");
        assert.equal(h3?.total, 2, "同一工作流两次运行聚合成一行");
        assert.equal(h3?.succeeded, 1);
        assert.equal(h3?.failed, 1);
        assert.equal(summary.find((row) => row.workflow === "Drama3-TTS.json")?.running, 1);
    } finally {
        await app.close();
    }
});

test("RunningHub：配置读写（密钥掩码）、档案增删", async () => {
    const app = await boot();
    try {
        const initial = await (await app.call("/api/runninghub")).json() as { config: { baseUrl: string }; status: { configured: boolean } };
        assert.equal(initial.config.baseUrl.length > 0, true);
        assert.equal(initial.status.configured, false, "没 Key 不算就绪");

        const saved = await app.call("/api/runninghub/config", { method: "PUT", body: JSON.stringify({ baseUrl: "https://www.runninghub.cn", apiKey: "rh-key-123" }) });
        assert.equal(saved.status, 200);
        const afterSave = await saved.json() as { config: { apiKey: string; baseUrl: string } };
        assert.equal(afterSave.config.baseUrl, "https://www.runninghub.cn");
        assert.notEqual(afterSave.config.apiKey, "rh-key-123", "回给前端的密钥必须是掩码");

        // 掩码原样回传不能覆盖真值
        await app.call("/api/runninghub/config", { method: "PUT", body: JSON.stringify({ apiKey: afterSave.config.apiKey }) });
        assert.equal(app.engine.runningHub.getConfig().apiKey, "rh-key-123");

        const profile = { id: "p1", name: "测试档案", workflowId: "wf-1", site: "cn", fields: [] };
        const created = await app.call("/api/runninghub/profiles", { method: "PUT", body: JSON.stringify(profile) });
        assert.equal(created.status, 200);
        const listed = (await (await app.call("/api/runninghub/profiles")).json() as { data: Array<{ id: string; name: string }> }).data;
        assert.deepEqual(listed.map((item) => item.name), ["测试档案"]);

        assert.equal((await app.call("/api/runninghub/profiles/p1", { method: "DELETE" })).status, 200);
        assert.deepEqual((await (await app.call("/api/runninghub/profiles")).json() as { data: unknown[] }).data, []);
    } finally {
        await app.close();
    }
});
