import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "media-engine-api-"));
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

test("服务：图片同步生成 → /media 取回；视频异步 → 轮询到成功", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "media-engine-run-"));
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

        const image = await api(base)("/v1/images/generations", { method: "POST", body: JSON.stringify({ model: "pipe.json", prompt: "一只猫", size: "512x512" }) });
        const imageBody = await image.text();
        assert.equal(image.status, 200, imageBody);
        const parsed = JSON.parse(imageBody) as { data: Array<{ url: string }>; task_id: string };
        assert.ok(parsed.data[0]?.url?.startsWith(base), "产物 URL 必须是服务自身的绝对地址");
        assert.ok(parsed.task_id, "同步接口也要回任务 id");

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
