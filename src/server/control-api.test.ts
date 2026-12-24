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
        app.engine.persistence.createGenerationLog({ status: "running", platform: "canvas-image", workflow: "Drama3-TTS.json" } as never);

        const body = await (await app.call("/api/logs/summary")).json() as { data: Array<{ workflow: string; total: number; succeeded: number; failed: number; running: number }>; platforms: string[] };
        const summary = body.data;
        const h3 = summary.find((row) => row.workflow === "MiniMax_H3.json");
        assert.equal(h3?.total, 2, "同一工作流两次运行聚合成一行");
        assert.equal(h3?.succeeded, 1);
        assert.equal(h3?.failed, 1);
        assert.equal(summary.find((row) => row.workflow === "Drama3-TTS.json")?.running, 1);
        assert.deepEqual(body.platforms, ["canvas-image", "workflow"], "筛选候选取自真实日志平台，而不是写死的几个值");
    } finally {
        await app.close();
    }
});

test("统计接口：按工作流聚合时长 + 标准参数值筛选 + 可选项", async () => {
    const app = await boot();
    try {
        app.engine.persistence.upsertWorkflowConfig("A.json", {
            fieldsJson: JSON.stringify([{ id: "f_seed", node: "1", input: "seed", name: "种子", type: "number", role: "seed" }]),
        } as never);
        const mk = (workflow: string, seed: number, durationMs: number) =>
            app.engine.persistence.createGenerationLog({
                status: "success", platform: "workflow", workflow, durationMs,
                params: { fields: { f_seed: seed, seed } },
            } as never);
        mk("A.json", 1, 1000);
        mk("A.json", 2, 3000);
        mk("B.json", 1, 5000);

        const all = await (await app.call("/api/stats/workflows")).json() as {
            data: Array<{ workflow: string; total: number; avgMs: number; minMs: number; maxMs: number }>;
            availableParams: Array<{ key: string; values: Array<{ value: string; count: number }> }>;
            summary: { total: number; avgMs: number };
        };
        assert.equal(all.summary.total, 3);
        assert.equal(all.summary.avgMs, 3000);
        const a = all.data.find((row) => row.workflow === "A.json")!;
        assert.deepEqual([a.total, a.avgMs, a.minMs, a.maxMs], [2, 2000, 1000, 3000]);
        const seed = all.availableParams.find((item) => item.key === "seed")!;
        assert.deepEqual(seed.values, [{ value: "1", count: 2 }, { value: "2", count: 1 }]);

        const filtered = await (await app.call("/api/stats/workflows?seed=2")).json() as {
            data: Array<{ workflow: string; avgMs: number }>;
            availableParams: Array<{ key: string; values: unknown[] }>;
        };
        assert.deepEqual(filtered.data.map((row) => row.workflow), ["A.json"], "按 seed 值只留命中的日志");
        assert.equal(filtered.data[0].avgMs, 3000);
        assert.equal(filtered.availableParams.find((item) => item.key === "seed")!.values.length, 2, "可选项不被当前筛选收窄");
    } finally {
        await app.close();
    }
});

test("运行次数按任务 model 计数", async () => {
    const app = await boot();
    try {
        const t1 = app.engine.tasks.create("workflow", { prompt: "a" }, {});
        app.engine.tasks.update(t1.id, { model: "A.json", executor: "comfyui" });
        const t2 = app.engine.tasks.create("workflow", { prompt: "b" }, {});
        app.engine.tasks.update(t2.id, { model: "A.json", executor: "comfyui" });
        const t3 = app.engine.tasks.create("tela:video", { prompt: "c" }, {});
        app.engine.tasks.update(t3.id, { model: "tela-preset-1", executor: "tela" });
        const runs = await (await app.call("/api/stats/runs")).json() as { data: Array<{ model: string; runs: number }> };
        assert.deepEqual(runs.data.sort((a, b) => a.model.localeCompare(b.model)), [
            { model: "A.json", runs: 2 },
            { model: "tela-preset-1", runs: 1 },
        ]);
    } finally {
        await app.close();
    }
});

test("统计上限：运行时可调、超限明确上报、限额写回规范化", async () => {
    const app = await boot();
    try {
        app.engine.settings.set("stats.maxScanLogs", 100);
        for (let i = 0; i < 101; i += 1) {
            app.engine.persistence.createGenerationLog({ status: "success", platform: "workflow", workflow: "A", durationMs: 1000 } as never);
        }
        const stats = await (await app.call("/api/stats/workflows")).json() as {
            scanned: number; truncated: boolean; maxScan: number; summary: { total: number };
        };
        assert.deepEqual([stats.scanned, stats.truncated, stats.maxScan, stats.summary.total], [100, true, 100, 100]);
        const health = await (await app.call("/health")).json() as { stats_max_scan_logs: number };
        assert.equal(health.stats_max_scan_logs, 100);

        const saved = await app.call("/api/settings", { method: "PUT", body: JSON.stringify({ "stats.maxScanLogs": "999999" }) });
        const savedBody = await saved.json() as { values: Record<string, number> };
        assert.equal(savedBody.values["stats.maxScanLogs"], 100000, "超界值钳到上限");
        const restored = await app.call("/api/settings", { method: "PUT", body: JSON.stringify({ "stats.maxScanLogs": "" }) });
        assert.equal((await restored.json() as { values: Record<string, number> }).values["stats.maxScanLogs"], 20000, "空串回默认");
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

test("运行日志：列表附带按标准角色归一化的关键参数（尺寸/时长）", async () => {
    const app = await boot();
    try {
        // 没有工作流字段绑定时，靠 params.fields 里的宽高/时长别名现算（历史日志也能用）
        app.engine.persistence.createGenerationLog({
            status: "success", platform: "workflow", workflow: "MiniMax_H3.json",
            prompt: "一只猫",
            params: { fields: { width: "864", height: "480", seconds: "11.5", steps: "20" } },
        } as never);

        const all = (await (await app.call("/api/logs")).json() as {
            data: Array<{ standard: Record<string, string> }>;
        }).data;
        assert.equal(all.length, 1);
        assert.equal(all[0].standard?.size, "864x480", "宽高要归一成 WxH 尺寸");
        assert.equal(all[0].standard?.seconds, "11.5", "时长要归一");
        assert.equal(all[0].standard?.steps, "20", "步数要归一");
    } finally {
        await app.close();
    }
});
