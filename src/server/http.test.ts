import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { TELA_H3_MODEL } from "../runtime/tela-h3.js";
import { clearWorkflowLivePreview, publishWorkflowLivePreview } from "../workflows/live-preview.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

/** 假 ComfyUI：只实现执行器真正会打的几个端点，不碰 GPU。 */
async function startFakeComfy() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const json = (body: unknown) => {
            const text = JSON.stringify(body);
            res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
            res.end(text);
        };
        req.resume();
        if (url.pathname === "/system_stats") return json({system:{},devices:[]});
        if (url.pathname === "/prompt") return json({ prompt_id: "p1" });
        if (url.pathname.startsWith("/history")) {
            return json({
                p1: {
                    outputs: { "1": { images: [{ filename: "o.png", subfolder: "", type: "output" }] } },
                    status: { status_str: "success", completed: true },
                },
            });
        }
        if (url.pathname === "/view") {
            res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
            return res.end(PNG);
        }
        if (url.pathname === "/upload/image") return json({ name: "uploaded.png", subfolder: "", type: "input" });
        return json({});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function api(base: string, token?: string) {
    return (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, {
            ...init,
            headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
        });
}

test("服务：健康检查、鉴权、模型列表", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-api-"));
    const comfy = await startFakeComfy();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { token: "secret", syncTimeoutMs: 20_000 });
    const base = await listen(server);
    try {
        fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
        fs.writeFileSync(path.join(root, "workflows", "pipe.json"), JSON.stringify({ "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } }));

        const health = await fetch(`${base}/health`);
        assert.equal(health.status, 200, "健康检查不需要鉴权");
        const healthBody = await health.json() as { ok: boolean; comfyui: string };
        assert.equal(healthBody.ok, true);
        assert.equal(healthBody.comfyui, comfy.url);

        assert.equal((await api(base)(`/v1/models`)).status, 401, "未带令牌必须拒绝");
        assert.equal((await api(base, "wrong")(`/v1/models`)).status, 401);

        const models = await api(base, "secret")("/v1/models");
        assert.equal(models.status, 200);
        const body = await models.json() as { data: Array<{ id: string; object: string }> };
        assert.ok(body.data.some((model) => model.id === "pipe.json"), "工作流应作为模型暴露");
        assert.equal(body.data.find((model) => model.id === "pipe.json")?.object, "model");

        const detail = await api(base, "secret")("/v1/models/pipe.json");
        assert.equal(detail.status, 200);
        const detailBody = await detail.json() as { id: string; fields: unknown[]; image_input: { counts: number[]; field_ids: string[] }; media_inputs: { images: string[]; videos: string[]; audios: string[] }; run_target: string };
        assert.equal(detailBody.id, "pipe.json");
        assert.deepEqual(detailBody.fields, []);
        assert.deepEqual(detailBody.image_input.counts, [0], "无图片槽的工作流应报 0 张可用");
        assert.deepEqual(detailBody.media_inputs, { images: [], videos: [], audios: [] });
        assert.equal(detailBody.run_target, "local");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("服务：Tela 模型详情声明可验证的宽高字段", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-tela-fields-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, tela: { url: "http://127.0.0.1:9" } });
    const server = createEngineServer(engine, { syncTimeoutMs: 20_000 });
    const base = await listen(server);
    try {
        const detail = await api(base)(`/v1/models/${TELA_H3_MODEL}`);
        assert.equal(detail.status, 200);
        const body = await detail.json() as { fields: Array<{ id: string; type: string; step: number }> };
        const width = body.fields.find(field => field.id === "width");
        const height = body.fields.find(field => field.id === "height");
        assert.ok(width && height, "Tela 详情应声明 width/height 字段");
        assert.equal(width.type, "slider");
        assert.equal(height.step, 32);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("服务：图片同步生成 → /media 取回；视频异步 → 轮询到成功", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-run-"));
    const comfy = await startFakeComfy();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { syncTimeoutMs: 30_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    // 关掉 WS：走 /history 轮询，测试不依赖 ComfyUI 的 ws 协议
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
        fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
        fs.writeFileSync(path.join(root, "workflows", "pipe.json"), JSON.stringify({ "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } }));
        createModel(engine, {name:"pipe.json",workflows:["pipe.json"]});

        const request = { model: "pipe.json", prompt: "一只猫", size: "512x512", output_format: "webp", background: "transparent" };
        const preview = await api(base)("/v1/images/generations", { method: "POST", body: JSON.stringify({ ...request, dry_run: true }) });
        assert.equal(preview.status, 200);
        const report = await preview.json() as { standard_unsupported: Array<{ param: string }> };
        assert.deepEqual(report.standard_unsupported.filter(item => ["output_format", "background"].includes(item.param)).map(item => item.param), ["output_format", "background"]);
        assert.equal(engine.tasks.list().length, 0);
        const image = await api(base)("/v1/images/generations", { method: "POST", body: JSON.stringify(request) });
        const imageBody = await image.text();
        assert.equal(image.status, 200, imageBody);
        const parsed = JSON.parse(imageBody) as { data: Array<{ url: string }>; task_id: string };
        assert.ok(parsed.data[0]?.url?.startsWith(base), "产物 URL 必须是服务自身的绝对地址");
        assert.ok(parsed.task_id, "同步接口也要回任务 id");
        assert.deepEqual(JSON.parse(imageBody).standard_unsupported, report.standard_unsupported);

        const media = await fetch(parsed.data[0].url);
        assert.equal(media.status, 200);
        assert.equal(media.headers.get("content-type"), "image/png");
        assert.deepEqual(Buffer.from(await media.arrayBuffer()), PNG);

        const unknown = await api(base)("/v1/images/generations", { method: "POST", body: JSON.stringify({ model: "nope.json", prompt: "x" }) });
        assert.equal(unknown.status, 404);
        assert.equal(((await unknown.json()) as { error: { code?: string } }).error.code, "model_not_found");

        const video = await api(base)("/v1/videos", { method: "POST", body: JSON.stringify({ model: "pipe.json", prompt: "摇镜" }) });
        assert.equal(video.status, 202);
        const created = await video.json() as { id: string; status: string };
        assert.equal(created.status, "queued");

        let final: { status: string; urls: string[] } | null = null;
        for (let i = 0; i < 120; i++) {
            const poll = await api(base)(`/v1/videos/${created.id}`);
            assert.equal(poll.status, 200);
            const state = await poll.json() as { status: string; urls: string[] };
            if (["completed", "failed"].includes(state.status)) { final = state; break; } // OpenAI 词表
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        assert.equal(final?.status, "completed", `视频任务应收尾：${JSON.stringify(final)}`);
        assert.ok((final?.urls.length ?? 0) > 0, "成功任务必须带产物地址");

        const task = await api(base)(`/v1/tasks/${created.id}`);
        const taskBody = await task.json() as { object: string; status: string };
        assert.equal(taskBody.object, "task");
        assert.equal(taskBody.status, "succeeded");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("服务：视频实时预览 → /v1/videos/:id/preview 给原始帧，完成后给封面 URL", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-preview-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
    const server = createEngineServer(engine, {});
    const base = await listen(server);
    let taskId = "";
    try {
        const task = engine.tasks.create("video", { prompt: "预览" }, {});
        taskId = task.id;
        const previewPath = `/v1/videos/${task.id}/preview`;
        const before = await api(base)(previewPath);
        assert.equal(before.status, 404);
        assert.equal(((await before.json()) as { error: { code: string } }).error.code, "preview_not_ready");

        const frameBytes = Buffer.from("preview-jpeg-bytes");
        publishWorkflowLivePreview([task.id], {
            dataUrl: `data:image/jpeg;base64,${frameBytes.toString("base64")}`,
            mime: "image/jpeg", step: 3, total: 10, source: "step",
        });

        const polled = await (await api(base)(`/v1/videos/${task.id}`)).json() as {
            preview_url: string; preview: { mime: string; step: number; total: number; url: string; dataUrl?: string };
        };
        assert.equal(polled.preview_url, `${base}${previewPath}`);
        assert.equal(polled.preview.mime, "image/jpeg");
        assert.equal(polled.preview.step, 3);
        assert.equal(polled.preview.total, 10);
        assert.equal(polled.preview.url, `${base}${previewPath}`);
        assert.equal(polled.preview.dataUrl, undefined, "轮询不能把 base64 塞进 JSON");

        const frame = await api(base)(previewPath, { headers: { origin: "http://example.test" } });
        assert.equal(frame.status, 200);
        assert.equal(frame.headers.get("content-type"), "image/jpeg");
        assert.equal(frame.headers.get("access-control-allow-origin"), "http://example.test");
        assert.deepEqual(Buffer.from(await frame.arrayBuffer()), frameBytes);

        // KJ 逐帧预览也可能是 video/mp4，mime 必须按帧自身返回
        publishWorkflowLivePreview([task.id], { dataUrl: `data:video/mp4;base64,${Buffer.from("mp4").toString("base64")}`, mime: "video/mp4", source: "step" });
        assert.equal((await api(base)(previewPath)).headers.get("content-type"), "video/mp4");

        clearWorkflowLivePreview([task.id]);
        assert.equal((await api(base)(previewPath)).status, 404);
        const missing = await api(base)("/v1/videos/nope/preview");
        assert.equal(missing.status, 404);
        assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "video_not_found");

        const stored = await engine.media.storeStream(Readable.from([Buffer.from("mp4")]), { category: "output", mimeType: "video/mp4" });
        engine.tasks.update(task.id, { status: "succeeded", result: { media: [{ storageKey: stored.storageKey, url: `/media/${stored.storageKey}`, mimeType: "video/mp4" }] } });
        const done = await (await api(base)(`/v1/videos/${task.id}`)).json() as { status: string; poster_url?: string };
        assert.equal(done.status, "completed");
        assert.equal(done.poster_url, `${base}/media/${encodeURIComponent(stored.storageKey)}/poster`);
    } finally {
        clearWorkflowLivePreview([taskId]);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/** 记录提交给 ComfyUI 的 /prompt 正文，用来核对动态 LoRA 真的补进了执行图。 */
async function startRecordingComfy() {
    const prompts: Array<Record<string, any>> = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const json = (body: unknown) => {
            const text = JSON.stringify(body);
            res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
            res.end(text);
        };
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
            if (url.pathname === "/system_stats") return json({system:{},devices:[]});
            if (url.pathname === "/prompt") {
                try { prompts.push(JSON.parse(Buffer.concat(chunks).toString())); } catch { /* 忽略坏包 */ }
                return json({ prompt_id: "p1" });
            }
            if (url.pathname.startsWith("/history")) {
                return json({
                    p1: {
                        outputs: { "3": { images: [{ filename: "o.png", subfolder: "", type: "output" }] } },
                        status: { status_str: "success", completed: true },
                    },
                });
            }
            if (url.pathname === "/view") {
                res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
                return res.end(PNG);
            }
            return json({});
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}`, prompts, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("服务：动态 LoRA（实验性）按请求补图，dry_run 回实验标记", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-dynlora-"));
    const comfy = await startRecordingComfy();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { syncTimeoutMs: 30_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    const loras = [
        { name: "A.safetensors", strength: 0.75 },
        { name: "B.safetensors", strength: 1.35 },
    ];
    try {
        fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
        fs.writeFileSync(path.join(root, "workflows", "lora-pipe.json"), JSON.stringify({
            "1": { class_type: "UNETLoader", inputs: { unet_name: "h3.safetensors" } },
            "4": { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: "BASE.safetensors", strength_model: 1 } },
            "2": { class_type: "MiniMaxH3MemoryEfficientSageAttentionPatch", inputs: { model: ["4", 0] } },
            "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
        }));

        createModel(engine, {name:"lora-pipe.json",workflows:["lora-pipe.json"]});
        const dry = await api(base)("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: "lora-pipe.json", prompt: "猫", loras, dry_run: true }),
        });
        assert.equal(dry.status, 200);
        const dryBody = await dry.json() as { experimental?: string[]; values: Record<string, unknown>; params_ignored?: string[] };
        assert.deepEqual(dryBody.experimental, ["dynamicLoras"]);
        assert.deepEqual(dryBody.values.__loras, loras);
        assert.ok(!(dryBody.params_ignored ?? []).some((key) => key.includes("loras")), "loras 不应落进 ignored");

        const real = await api(base)("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: "lora-pipe.json", prompt: "猫", loras }),
        });
        const text = await real.text();
        assert.equal(real.status, 200, text);
        assert.deepEqual((JSON.parse(text) as { experimental?: string[] }).experimental, ["dynamicLoras"]);
        assert.ok(comfy.prompts.length >= 1, "至少提交了一次 /prompt");
        const prompt = comfy.prompts[0].prompt as Record<string, any>;
        // 工作流原有 LoRA 必须原样保留，请求里的 LoRA 接在它后面
        assert.equal(prompt["4"]?.class_type, "LoraLoaderModelOnly");
        assert.equal(prompt["4"]?.inputs?.lora_name, "BASE.safetensors");
        assert.equal(prompt["4"]?.inputs?.strength_model, 1);
        assert.equal(prompt.dyn_lora_1?.class_type, "LoraLoaderModelOnly");
        assert.deepEqual(prompt.dyn_lora_1?.inputs?.model, ["4", 0]);
        assert.equal(prompt.dyn_lora_1?.inputs?.lora_name, "A.safetensors");
        assert.equal(prompt.dyn_lora_1?.inputs?.strength_model, 0.75);
        assert.deepEqual(prompt.dyn_lora_2?.inputs?.model, ["dyn_lora_1", 0]);
        assert.equal(prompt.dyn_lora_2?.inputs?.lora_name, "B.safetensors");
        assert.equal(prompt.dyn_lora_2?.inputs?.strength_model, 1.35);
        assert.deepEqual(prompt["2"]?.inputs?.model, ["dyn_lora_2", 0], "原下游必须接到 LoRA 链末端");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("轮询任务、视频、预览、产物不回读原始大字段，保留事件、视频选项和最新状态", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "status-probe-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
    const server = createEngineServer(engine);
    const base = await listen(server);
    const id = "check";
    t.after(async () => {
        clearWorkflowLivePreview([id]);
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const big = "x".repeat(128 * 1024);
    const { tasks, media } = engine;
    tasks.create(id, "workflow", { prompt: big }, { graph: big, seconds: "09", size: "1280x720" });
    tasks.update(id, { status: "running", progress: 0.42, model: "one" });
    const full = t.mock.method(tasks, "get");
    const get = api(base);
    publishWorkflowLivePreview([id], { source: "step", step: 4, dataUrl: "data:image/png;base64," + PNG.toString("base64") });
    const detail = await (await get("/api/tasks/check")).json() as Record<string, any>;
    assert.equal(detail.progress, 0.42);
    assert.equal(detail.preview.step, 4);
    assert.deepEqual(detail.events, tasks.events(id));
    assert.ok(!("input" in detail || "params" in detail));
    const running = await (await get("/v1/videos/check")).json() as Record<string, any>;
    assert.equal(running.status, "in_progress");
    assert.equal(running.model, "one");
    assert.equal(running.seconds, "09");
    assert.equal(running.size, "1280x720");
    assert.deepEqual(Buffer.from(await (await fetch(running.preview_url)).arrayBuffer()), PNG);
    assert.equal((await get("/v1/videos/check/content")).status, 409);
    clearWorkflowLivePreview([id]);
    const file = media.store(PNG, { name: "test.png", mimeType: "image/png", category: "output" });
    tasks.update(id, { status: "succeeded", progress: 1, result: { media: [{ url: media.url(file), storageKey: file.storageKey }] } });
    const done = await (await get("/v1/tasks/check")).json() as Record<string, any>;
    assert.equal(done.status, "succeeded");
    assert.equal(done.media[0].storage_key, file.storageKey);
    const video = await (await get("/v1/videos/check")).json() as Record<string, any>;
    assert.equal(video.status, "completed");
    assert.deepEqual(video.media, done.media);
    assert.deepEqual(Buffer.from(await (await get("/v1/videos/check/content")).arrayBuffer()), PNG);
    assert.equal((await get("/v1/videos/check/preview")).status, 404);
    for (const route of ["/v1/tasks", "/api/tasks", "/v1/videos"]) assert.equal((await get(route + "/missing")).status, 404);
    assert.equal(full.mock.callCount(), 0);
    assert.equal(tasks.get(id)?.params.graph, big);
});

test("终态日志暂时无法写入时，已经成功的生成仍可取回，不会误标失败", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "c2-log-failure-"));
    const comfy = await startFakeComfy();
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { syncTimeoutMs: 20_000 });
    const base = await listen(server);
    const originalWebSocket = globalThis.WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
        fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
        fs.writeFileSync(path.join(root, "workflows", "pipe.json"), JSON.stringify({ "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } }));
        createModel(engine, {name:"pipe.json",workflows:["pipe.json"]});
        const updateLog = engine.persistence.updateGenerationLog;
        engine.persistence.updateGenerationLog = function (id, patch) {
            if (patch.status === "success") throw new Error("fixture: could not write generation log");
            return updateLog.call(this, id, patch);
        };
        const response = await api(base)("/v1/images/generations", {
            method: "POST", body: JSON.stringify({ model: "pipe.json", prompt: "persist the result" }),
        });
        const body = await response.json();
        assert.equal(response.status, 200, JSON.stringify(body));
        assert.equal(engine.tasks.get(body.task_id)?.status, "succeeded");
        assert.equal(engine.persistence.listGenerationLogs({ runtimeTaskId: body.task_id })[0]?.status, "running");
        assert.deepEqual(Buffer.from(await (await fetch(body.data[0].url)).arrayBuffer()), PNG);
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
