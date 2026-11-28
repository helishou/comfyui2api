import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer, imageRequestFingerprint } from "./http.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

/**
 * 假 ComfyUI：/prompt 故意慢一点，让第一个请求还在等结果时第二个请求已经进来，
 * 这样才能测到「在途去重」。同时记录每次 /prompt 的提交，用来数真实跑了几个任务。
 */
async function startSlowComfy(delayMs: number) {
    const prompts: Array<Record<string, unknown>> = [];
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
            if (url.pathname === "/prompt") {
                try { prompts.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>); } catch { /* 坏包不算 */ }
                return setTimeout(() => json({ prompt_id: "p1" }), delayMs);
            }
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
            return json({});
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return {
        url: `http://127.0.0.1:${port}`,
        prompts,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

test("图片同步接口：同指纹在途重投只跑一次，不产出第二张图", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-dedupe-"));
    const comfy = await startSlowComfy(300);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { syncTimeoutMs: 30_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    // 关掉 WS：走 /history 轮询，测试不依赖 ComfyUI 的 ws 协议
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
        fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
        fs.writeFileSync(path.join(root, "workflows", "pipe.json"), JSON.stringify({ "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } }));

        const body = JSON.stringify({ model: "pipe.json", prompt: "同一张道具图", size: "512x512" });
        const post = () => fetch(`${base}/v1/images/generations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
        });

        // 模拟画布：响应丢失后原样重投。两次并发、请求体完全一致。
        const [first, second] = await Promise.all([post(), post()]);
        assert.equal(first.status, 200);
        assert.equal(second.status, 200);

        const a = await first.json() as { data: Array<{ url: string }>; task_id: string };
        const b = await second.json() as { data: Array<{ url: string }>; task_id: string };
        assert.ok(a.data[0]?.url, "第一次请求要拿到产物");
        assert.equal(b.data[0]?.url, a.data[0]?.url, "重投应拿到同一份产物，而不是新跑一张");
        assert.equal(b.task_id, a.task_id, "重投应复用同一个任务");
        assert.equal(comfy.prompts.length, 1, "ComfyUI 只应收到一次提交");
        assert.equal(engine.tasks.list().length, 1, "引擎只应创建一个任务");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("图片同步接口：成功后的宽限期内重投，复用结果不再跑一张", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-dedupe-grace-"));
    const comfy = await startSlowComfy(0);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { syncTimeoutMs: 30_000, imageDedupeGraceMs: 5_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
        fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
        fs.writeFileSync(path.join(root, "workflows", "pipe.json"), JSON.stringify({ "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } }));
        const body = JSON.stringify({ model: "pipe.json", prompt: "宽限期道具图", size: "512x512" });
        const post = () => fetch(`${base}/v1/images/generations`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
        });

        const first = await (await post()).json() as { data: Array<{ url: string }>; task_id: string };
        // 画布在拿到响应前断线，随后原样重投：宽限期内应拿到同一份结果
        const second = await (await post()).json() as { data: Array<{ url: string }>; task_id: string };
        assert.equal(second.data[0]?.url, first.data[0]?.url);
        assert.equal(second.task_id, first.task_id);
        assert.ok(first.task_id, "第一次请求要拿到任务 id");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("图片指纹：忽略内部字段与键顺序，参数不同则不同", () => {
    const a = imageRequestFingerprint("w.json", { p: "猫", seed: 42, __llm: { at: "2026-11-28T14:00:00Z" } }, 1);
    const b = imageRequestFingerprint("w.json", { seed: 42, p: "猫", __llm: { at: "2026-11-28T15:00:00Z" } }, 1);
    assert.equal(a, b, "键顺序与 __ 内部字段不应影响指纹");

    assert.notEqual(a, imageRequestFingerprint("w.json", { p: "猫", seed: 43 }, 1), "种子不同必须视为不同请求");
    assert.notEqual(a, imageRequestFingerprint("w.json", { p: "狗", seed: 42 }, 1), "提示词不同必须视为不同请求");
    assert.notEqual(a, imageRequestFingerprint("w.json", { p: "猫", seed: 42 }, 2), "要几张不同不算同一次请求");
    assert.notEqual(a, imageRequestFingerprint("other.json", { p: "猫", seed: 42 }, 1), "工作流不同不算同一次请求");
});
