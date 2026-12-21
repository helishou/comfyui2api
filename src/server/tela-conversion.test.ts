import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { previewTelaPreset } from "../workflows/tela-preset.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";

async function open(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}

const sourceCheckpoint = "minimax_h3_ref2va_pruned_int8_convrot.safetensors";
const otherCheckpoint = "alternate_h3.safetensors";
const graph = {
    "1": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { width: ["2", 0], height: 704, length: ["4", 1], prompt: "PRIVATE_PROMPT", ref_image: ["5", 0] } },
    "2": { class_type: "PrimitiveInt", inputs: { value: 1280 } },
    "3": { class_type: "PrimitiveFloat", inputs: { value: 8 } },
    "4": { class_type: "ComfyMathExpression", inputs: { expression: "max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17", "values.a": ["3", 0] } },
    "5": { class_type: "LoadImage", inputs: { image: "/tmp/private-reference.png" } },
    "6": { class_type: "RandomNoise", inputs: { noise_seed: 27 } },
    "7": { class_type: "BasicScheduler", inputs: { steps: 23 } },
    "8": { class_type: "SamplerCustomAdvanced", inputs: { latent_image: ["1", 1], noise: ["6", 0], sigmas: ["7", 0], model: ["11", 0] } },
    "9": { class_type: "CreateVideo", inputs: { images: ["8", 0], fps: 30 } },
    "10": { class_type: "SaveVideo", inputs: { video: ["9", 0] } },
    "11": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "private-lora.safetensors", model: ["13", 0] } },
    "13": { class_type: "UNETLoader", inputs: { unet_name: "secret-folder/" + sourceCheckpoint } },
    "12": { class_type: "BasicScheduler", inputs: { steps: 74 } }, // disconnected and ignored
};

test("native UI workflow presets use supported defaults and exclude custom data", () => {
    const widgets = {
        "画面比例": "16:9", "百万像素": 0.4, "时长秒": 5.5, "固定随机种子": false, "随机种子": 123,
        "采样步数": 12, "模型": "private-checkpoint.safetensors", "启用锁音频": true,
    };
    const workflow = { nodes: [{
        id: 1, type: "NanFengH3MultiReferenceGeneratorV15", widgets_values_named: widgets,
        inputs: Object.keys(widgets).map(name => ({ name, widget: { name } })),
    }] };
    const before = JSON.stringify(workflow);
    const preview = previewTelaPreset({ name: "native.json", workflow, config: { title: "", backend: "", operation: "", description: "", fields: [] } },
        convertComfyWorkflowToApi(workflow));
    assert.deepEqual(preview.preset.defaults, { size: "864x480", seconds: 5.5, seed: -1, steps: 12 });
    assert.match(preview.warnings.join(" "), /锁音频/);
    assert.deepEqual(preview.preset.sourceCheckpoints, ["private-checkpoint.safetensors"]);
    assert.equal(JSON.stringify(workflow), before);
});

test("local HTTP: convert, persist, discover, dry-run, and submit via stub Tela without changing source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-conversion-"));
    const submitted: Record<string, unknown>[] = [];
    const stub = http.createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [
            { id: sourceCheckpoint, capabilities: { video: true } },
            { id: otherCheckpoint, capabilities: { video: true } },
            { id: "image.safetensors", capabilities: { video: false } },
            { id: "upscaler.safetensors", upscaler: true, capabilities: { video: true } },
        ] }));
        if (req.url === "/v1/videos" && req.method === "POST") {
            const body: Buffer[] = [];
            for await (const chunk of req) body.push(chunk);
            submitted.push(JSON.parse(Buffer.concat(body).toString()));
            return res.writeHead(202).end('{"id":"stub-1","status":"queued"}');
        }
        return res.end('{"status":"in_progress"}');
    });
    const url = await open(stub);
    const dirs = { dataDir: dir, workflowsDir: path.join(dir, "workflows"), mediaDir: path.join(dir, "media") };
    let engine = createEngine({ dirs });
    let server = createEngineServer(engine, { token: "owner" });
    let base = await open(server);
    const request = (route: string, method = "GET", payload?: unknown, token = "owner") => fetch(base + route, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    try {
        const file = await engine.workflows.upload("有 参考的 H3.json", graph);
        const name = `/api/workflows/${encodeURIComponent(file.name)}`;
        const endpoint = `${name}/tela-conversion`;
        const original = fs.readFileSync(path.join(dirs.workflowsDir, file.name), "utf8");
        const imageWorkflow = await engine.workflows.upload("h3 image.json", {
            "1": { class_type: "MiniMaxH3ImageToVideo", inputs: {} },
            "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
            "3": { class_type: "SaveVideo", inputs: {} },
        });
        assert.equal((await request(`/api/workflows/${encodeURIComponent(imageWorkflow.name)}/tela-conversion`)).status, 400);
        assert.equal((await request(endpoint, "GET", undefined, "wrong")).status, 401);
        assert.equal((await (await request(name)).json()).telaConvertible, true);
        const preview = await (await request(endpoint)).json();
        assert.equal(preview.enabled, false);
        assert.deepEqual(preview.preset.defaults, { size: "1280x704", seconds: 8, seed: 27, steps: 23 });
        assert.match(preview.warnings.join(" "), /24 fps/);
        assert.deepEqual(preview.preset.sourceCheckpoints, [sourceCheckpoint]);
        assert.doesNotMatch(JSON.stringify(preview), /secret-folder/);
        assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|private-reference|private-lora/);
        assert.deepEqual(await (await request("/api/tela-workflows")).json(), { data: [], enabled: false });
        assert.equal((await request(endpoint, "POST", { revision: "stale" })).status, 409);
        const saved = await request(endpoint, "POST", { revision: preview.revision, defaults: { seed: 79 } });
        assert.equal(saved.status, 201);
        const { preset } = await saved.json();
        assert.equal(preset.defaults.seed, 27);
        assert.equal((await request(endpoint, "POST", { revision: preview.revision })).status, 409);
        assert.equal(submitted.length, 0);
        assert.equal(fs.readFileSync(path.join(dirs.workflowsDir, file.name), "utf8"), original);
        assert.equal((await request("/v1/videos", "POST", { model: preset.id, prompt: "test" })).status, 503);

        await close(server);
        engine.close();
        engine = createEngine({ dirs, tela: { url, model: "test-backend-model" } });
        server = createEngineServer(engine, { token: "owner" });
        base = await open(server);
        const stored = await (await request("/api/tela-workflows")).json();
        assert.equal(stored.data[0].id, preset.id);
        assert.equal(stored.enabled, true);
        const models = await (await request("/v1/models")).json();
        assert.equal(models.data.find((item: { id: string }) => item.id === preset.id)?.driver, "tela");
        assert.equal((await request("/v1/videos", "POST", { model: preset.id, prompt: "test" })).status, 409);
        const live = await (await request(endpoint)).json();
        assert.equal(live.preset.checkpoint, sourceCheckpoint);
        assert.deepEqual(live.checkpoints, [otherCheckpoint, sourceCheckpoint]);
        assert.equal((await request(endpoint, "POST", { revision: live.revision, checkpoint: "image.safetensors" })).status, 409);
        assert.equal((await request(endpoint, "POST", { revision: live.revision })).status, 200);
        const detail = await (await request(`/v1/models/${preset.id}?video_workflow_plan=1`)).json();
        assert.equal(detail.checkpoint, sourceCheckpoint);
        assert.equal(detail.workflow_revision, null);
        assert.deepEqual(detail.defaults, preview.preset.defaults);
        const verify = await (await request("/v1/videos", "POST", {
            model: preset.id, prompt: "Use the supplied frame.", frames: 141, width: 960, height: 544, dry_run: true,
        })).json();
        assert.equal(verify.model, preset.id);
        assert.equal(verify.values.frames, 141);
        assert.equal(verify.values.seconds, undefined);
        assert.equal(verify.values.size, "960x544");
        assert.equal(verify.values.steps, 23);
        assert.equal(verify.values.checkpoint, sourceCheckpoint);
        assert.equal(submitted.length, 0);
        assert.equal((await request("/v1/videos/pinned", "POST", { model: preset.id, prompt: "test" })).status, 409);

        const task = await (await request("/v1/videos", "POST", { model: preset.id, prompt: "test via local stub" })).json();
        for (let tries = 0; !submitted.length && tries < 150; tries++) await sleep(20);
        assert.deepEqual(submitted, [{ prompt: "test via local stub", size: "1280x704", seconds: 8, seed: 27, steps: 23, model: sourceCheckpoint }]);
        assert.equal(task.model, preset.id);
        assert.equal(engine.tasks.get(task.id)?.model, preset.id);

        // Later source edits do not change a saved snapshot. Preview and update deliberately.
        await engine.workflows.saveWorkflow(file.name, { ...graph, "7": { class_type: "BasicScheduler", inputs: { steps: 24 } } });
        const changed = await (await request(endpoint)).json();
        assert.equal(changed.preset.defaults.steps, 24);
        assert.equal(changed.current.defaults.steps, 23);
        const updated = await (await request(endpoint, "POST", { revision: changed.revision })).json();
        assert.equal(updated.preset.id, preset.id);
        assert.equal(updated.preset.defaults.steps, 24);
        await engine.workflows.saveWorkflow(file.name, { ...graph, "13": { class_type: "UNETLoader", inputs: { unet_name: "unknown.safetensors" } } });
        const unmatched = await (await request(endpoint)).json();
        assert.equal(unmatched.preset.checkpoint, undefined);
        assert.equal((await request(endpoint, "POST", { revision: unmatched.revision })).status, 409);
        const replaced = await (await request(endpoint, "POST", { revision: unmatched.revision, checkpoint: otherCheckpoint })).json();
        assert.equal(replaced.preset.checkpoint, otherCheckpoint);
        assert.equal(submitted.length, 1);
        assert.equal((await request(`/api/tela-workflows/${preset.id}`, "DELETE")).status, 200);
        assert.equal((await request(name)).status, 200);
        assert.equal((await request(`/v1/models/${preset.id}`)).status, 404);
    } finally {
        engine.close();
        await Promise.all([close(server), close(stub)]);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
