import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { listTelaPresets, saveTelaPreset, telaPresetId, type TelaPreset } from "../workflows/tela-preset.js";

async function open(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}

test("Tela 预设目录合并 ComfyUI H3 模型与 LoRA 供展示，但只允许保存 Tela 可见的 checkpoint", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tela-comfy-catalog-"));
    const comfyRoot = path.join(dir, "ComfyUI");
    await fs.mkdir(comfyRoot);
    await fs.writeFile(path.join(comfyRoot, "main.py"), "");
    await fs.mkdir(path.join(comfyRoot, "input"));
    const put = async (relative: string) => {
        const file = path.join(comfyRoot, "models", relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "stub");
    };
    await put("diffusion_models/H3/shared_h3.safetensors");
    await put("diffusion_models/H3/comfy_only_h3.safetensors");
    await put("loras/Minimax/comfy_only_h3_lora.safetensors");

    const stub = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ data: [
                { id: "tela_only_h3.safetensors", capabilities: { video: true } },
                { id: "shared_h3.safetensors", capabilities: { video: true } },
            ] }));
            return;
        }
        res.writeHead(404); res.end("{}");
    });
    const telaUrl = await open(stub);

    const engine = createEngine({
        dirs: { dataDir: path.join(dir, "data"), workflowsDir: path.join(dir, "flows"), mediaDir: path.join(dir, "media") },
        tela: { url: telaUrl, key: "fixture" },
    });
    engine.settings.set("comfyui.localRootDir", comfyRoot);
    const server = createEngineServer(engine);
    const base = await open(server);
    t.after(async () => {
        await close(server);
        await close(stub);
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    });

    const catalog = await (await fetch(base + "/api/tela-workflows/checkpoints")).json();
    assert.deepEqual(catalog.data, ["comfy_only_h3.safetensors", "shared_h3.safetensors", "tela_only_h3.safetensors"]);
    assert.deepEqual(catalog.loras, ["comfy_only_h3_lora.safetensors"]);
    assert.deepEqual(catalog.sources.tela.data, ["shared_h3.safetensors", "tela_only_h3.safetensors"]);
    assert.deepEqual(catalog.sources.comfyui.models.map((row: { name: string }) => row.name), [
        "comfy_only_h3.safetensors", "shared_h3.safetensors",
    ]);

    const preset: TelaPreset = saveTelaPreset(engine.settings, {
        id: telaPresetId("test.json"), title: "H3 测试", sourceWorkflow: "test.json",
        defaults: {}, loras: [], checkpoint: "tela_only_h3.safetensors", createdAt: "", updatedAt: "",
    }, []);
    // ComfyUI 专属 checkpoint 在目录里可见，但不能保存为 Tela 预设的模型：提交会 404 model not found。
    const comfyOnly = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "comfy_only_h3.safetensors" }),
    });
    assert.equal(comfyOnly.status, 400);
    assert.match(await comfyOnly.text(), /Tela 的 H3 模型目录/);

    const prefixedComfyOnly = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "H3\\comfy_only_h3.safetensors" }),
    });
    assert.equal(prefixedComfyOnly.status, 400, "带 ComfyUI 目录前缀也不能绕过 Tela 目录校验");

    // Tela checkpoint + ComfyUI LoRA（Tela 可按路径加载）可正常保存。
    const saved = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "tela_only_h3.safetensors", loras: [{ file: "comfy_only_h3_lora.safetensors", strength: 0.85 }] }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const updated = (await saved.json()).preset;
    assert.equal(updated.checkpoint, "tela_only_h3.safetensors");
    assert.deepEqual(updated.loras, [{ file: "comfy_only_h3_lora.safetensors", strength: 0.85 }]);

    const rejected = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "nonexistent_h3.safetensors" }),
    });
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /Tela 的 H3 模型目录/);
});

test("Tela 与 ComfyUI 共用同一模型目录时，两侧 H3 checkpoint 均可保存", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tela-shared-catalog-"));
    const comfyRoot = path.join(dir, "ComfyUI");
    await fs.mkdir(comfyRoot);
    await fs.writeFile(path.join(comfyRoot, "main.py"), "");
    await fs.mkdir(path.join(comfyRoot, "input"));
    const put = async (relative: string) => {
        const file = path.join(comfyRoot, "models", relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "stub");
    };
    await put("diffusion_models/H3/minimax_h3_ref2va_pruned_int8_convrot.safetensors");
    await put("diffusion_models/H3/南风H3.safetensors");
    await put("loras/Minimax/pika_h3_flex_ref2va_v1_bf16.safetensors");

    const stub = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ data: [
                { id: "minimax_h3_ref2va_pruned_int8_convrot.safetensors", capabilities: { video: true } },
            ] }));
            return;
        }
        res.writeHead(404); res.end("{}");
    });
    const telaUrl = await open(stub);

    const oldArgs = process.env.COMFYUI2API_LAUNCH_TELA_ARGS;
    process.env.COMFYUI2API_LAUNCH_TELA_ARGS = JSON.stringify(["--models", path.join(comfyRoot, "models")]);
    t.after(() => {
        if (oldArgs === undefined) delete process.env.COMFYUI2API_LAUNCH_TELA_ARGS;
        else process.env.COMFYUI2API_LAUNCH_TELA_ARGS = oldArgs;
    });

    const engine = createEngine({
        dirs: { dataDir: path.join(dir, "data"), workflowsDir: path.join(dir, "flows"), mediaDir: path.join(dir, "media") },
        tela: { url: telaUrl, key: "fixture" },
    });
    engine.settings.set("comfyui.localRootDir", comfyRoot);
    const server = createEngineServer(engine);
    const base = await open(server);
    t.after(async () => {
        await close(server);
        await close(stub);
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    });

    const catalog = await (await fetch(base + "/api/tela-workflows/checkpoints")).json();
    assert.equal(catalog.shared, true);
    assert.equal(catalog.sharedRoot, comfyRoot);
    assert.ok(catalog.sources.tela.data.includes("南风H3.safetensors"));

    const preset: TelaPreset = saveTelaPreset(engine.settings, {
        id: telaPresetId("shared.json"), title: "共享测试", sourceWorkflow: "shared.json",
        defaults: {}, loras: [], checkpoint: "minimax_h3_ref2va_pruned_int8_convrot.safetensors", createdAt: "", updatedAt: "",
    }, []);
    const saved = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "南风H3.safetensors", loras: [{ file: "pika_h3_flex_ref2va_v1_bf16.safetensors", strength: 1 }] }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal((await saved.json()).preset.checkpoint, "南风H3.safetensors");

    const prefixed = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "H3\\南风H3.safetensors" }),
    });
    assert.equal(prefixed.status, 200, await prefixed.clone().text());
    assert.equal((await prefixed.json()).preset.checkpoint, "南风H3.safetensors", "目录前缀必须归一为 Tela 接受的裸文件名");

    const rejected = await fetch(base + "/api/tela-workflows/" + preset.id, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ checkpoint: "nonexistent_h3.safetensors" }),
    });
    assert.equal(rejected.status, 400);
});

test("带目录前缀的历史 Tela checkpoint 归一为裸文件名", async () => {
    const dir = path.join(os.tmpdir(), "tela-bare-checkpoint-" + Date.now());
    const engine = createEngine({ dirs: { dataDir: dir, mediaDir: path.join(dir, "media") },
        tela: { url: "http://127.0.0.1:8765/v1", model: "H3\\南风H3.safetensors" } });
    try {
        assert.equal(engine.tela?.effectiveCheckpoint(), "南风H3.safetensors");
        assert.equal(engine.tela?.effectiveCheckpoint("D:/ComfyUI/models/H3/a.safetensors"), "a.safetensors");
        saveTelaPreset(engine.settings, {
            id: telaPresetId("legacy-prefixed.json"), title: "旧预设", sourceWorkflow: "legacy-prefixed.json",
            defaults: {}, loras: [], checkpoint: "H3\\南风H3.safetensors", createdAt: "", updatedAt: "",
        }, []);
        assert.equal(listTelaPresets(engine.settings)[0]?.checkpoint, "南风H3.safetensors");
    } finally { engine.close(); await fs.rm(dir, { recursive: true, force: true }); }
});

test("路由指向 Tela 预设的模型详情不再把预设 ID 当工作流文件读取", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tela-model-detail-"));
    const stub = http.createServer((req, res) => {
        if (req.url === "/v1/models") {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ data: [{ id: "南风H3.safetensors", capabilities: { video: true } }] }));
            return;
        }
        res.writeHead(404); res.end("{}");
    });
    const telaUrl = await open(stub);
    const engine = createEngine({
        dirs: { dataDir: path.join(dir, "data"), workflowsDir: path.join(dir, "flows"), mediaDir: path.join(dir, "media") },
        tela: { url: telaUrl, key: "fixture" },
    });
    const preset = saveTelaPreset(engine.settings, {
        id: telaPresetId("custom/南风V17.json"), title: "南风 H3 V17 多参视频 · Tela", sourceWorkflow: "custom/南风V17.json",
        defaults: {}, loras: [], checkpoint: "南风H3.safetensors", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }, []);
    engine.settings.set("models.registry", [{
        id: "m-test-ns", name: "NS视频专用", capability: "video", workflows: [preset.id],
        routing: { text: preset.id, single: preset.id, multi: preset.id }, params: {}, origin: "manual",
    }]);
    const server = createEngineServer(engine);
    const base = await open(server);
    t.after(async () => {
        await close(server);
        await close(stub);
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    });

    for (const model of ["NS视频专用", "engine-local::NS视频专用"]) {
        const res = await fetch(base + "/v1/models/" + encodeURIComponent(model));
        assert.equal(res.status, 200, model + ": " + await res.clone().text());
        const body = await res.json() as Record<string, unknown>;
        assert.equal(body.id, preset.id);
        assert.equal(body.title, preset.title);
        assert.equal(body.driver, "tela");
    }
});
