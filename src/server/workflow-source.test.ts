import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/**
 * 「从 ComfyUI 导入」的来源链接与同步（对齐画布）：
 *  - 导入时记 source{instance, relativePath, syncedSha256}；
 *  - 打开详情现场比哈希，给出 current / changed / missing；
 *  - 「从 ComfyUI 同步」把原图重新读回来（保留字段配置与模型绑定）；
 *  - 同一份文件再导入一次不该产生重复条目。
 */

const UI_WORKFLOW = (prefix: string) => ({
    nodes: [
        { id: 1, type: "LoadImage", pos: [0, 0], size: [200, 100], widgets_values: [`${prefix}.png`] },
        { id: 2, type: "SaveImage", pos: [300, 0], size: [200, 100], widgets_values: ["out"] },
    ],
    links: [[1, 1, 0, 2, 0, "IMAGE"]],
});

test("从 ComfyUI 导入：记来源、比哈希、能同步、重复导入不新增", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-source-root-"));
    fs.writeFileSync(path.join(root, "main.py"), "# fake", "utf8");
    fs.mkdirSync(path.join(root, "input"), { recursive: true });
    const workflowsDir = path.join(root, "user", "default", "workflows");
    fs.mkdirSync(workflowsDir, { recursive: true });
    fs.writeFileSync(path.join(workflowsDir, "demo.json"), JSON.stringify(UI_WORKFLOW("v1")), "utf8");

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-source-"));
    const address = "127.0.0.1:8188";
    fs.writeFileSync(path.join(dataDir, "comfyui-instances.json"), JSON.stringify({ instances: [address], roots: { [address]: root } }), "utf8");

    const engine = createEngine({ dirs: { dataDir, mediaDir: path.join(dataDir, "media") }, comfyUrl: `http://${address}` });
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = async (pathname: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("authorization", "Bearer t");
        if (init.body) headers.set("content-type", "application/json");
        return fetch(`${base}${pathname}`, { ...init, headers });
    };

    try {
        // 1) 导入 → 记来源
        const imported = await call("/api/workflows/import-comfyui", {
            method: "POST",
            body: JSON.stringify({ instance: address, relativePath: "demo.json" }),
        });
        assert.equal(imported.status, 201);
        const stored = (await imported.json()) as { name: string };
        assert.equal(stored.name, "custom/demo.json");

        const detailUrl = `/api/workflows/${encodeURIComponent(stored.name)}`;
        const first = (await (await call(detailUrl)).json()) as { source?: { syncState?: string; relativePath?: string; instance?: string } };
        assert.equal(first.source?.instance, address);
        assert.equal(first.source?.relativePath, "demo.json");
        assert.equal(first.source?.syncState, "current", "刚导入应与原文件一致");

        // 2) 改磁盘文件 → changed
        fs.writeFileSync(path.join(workflowsDir, "demo.json"), JSON.stringify(UI_WORKFLOW("v2")), "utf8");
        const changed = (await (await call(detailUrl)).json()) as { source?: { syncState?: string } };
        assert.equal(changed.source?.syncState, "changed", "ComfyUI 里改过要能看出来");

        // 3) 同步 → 图更新 + 回到 current
        const synced = await call(`${detailUrl}/sync-comfyui`, { method: "POST", body: "{}" });
        assert.equal(synced.status, 200);
        const afterSync = (await (await call(detailUrl)).json()) as {
            source?: { syncState?: string };
            workflow: Record<string, { inputs?: Record<string, unknown> }>;
        };
        assert.equal(afterSync.source?.syncState, "current");
        assert.equal(
            JSON.stringify(afterSync.workflow).includes("v2.png"),
            true,
            "同步应把 ComfyUI 里的新节点图读回来",
        );

        // 4) 再导入同一文件 → 复用同一条目
        const again = await call("/api/workflows/import-comfyui", {
            method: "POST",
            body: JSON.stringify({ instance: address, relativePath: "demo.json" }),
        });
        assert.equal(again.status, 201);
        assert.equal(((await again.json()) as { name: string }).name, "custom/demo.json");
        const library = (await (await call("/api/workflows")).json()) as { data: Array<{ name: string }> };
        assert.equal(library.data.filter((item) => item.name === "custom/demo.json").length, 1, "不该出现重复条目");

        // 5) convert-graph：UI → API，并回带 UI 原件
        const converted = await call("/api/workflows/convert-graph", {
            method: "POST",
            body: JSON.stringify({ workflow: UI_WORKFLOW("v3") }),
        });
        assert.equal(converted.status, 200);
        const payload = (await converted.json()) as { workflow: Record<string, { class_type?: string }>; uiWorkflow?: { nodes?: unknown[] } };
        assert.equal(payload.workflow["2"]?.class_type, "SaveImage", "转出来的应是 API 格式");
        assert.ok(Array.isArray(payload.uiWorkflow?.nodes), "UI 原件要一并回带");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
    }
});
