import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer, imageIdempotencyKey, imageRequestFingerprint } from "./http.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

/**
 * 假 ComfyUI：/prompt 故意慢一点，让第一个请求还在等结果时第二个请求已经进来，
 * 这样才能测到「同键接回」。同时记录每次 /prompt 的提交，用来数真实跑了几个任务。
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

function writePipeWorkflow(root: string) {
    fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
    fs.writeFileSync(path.join(root, "workflows", "pipe.json"), JSON.stringify({ "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } }));
}

test("图片同步接口：同参数并发重投只跑一次，两次拿到同一个任务与产物", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-dedupe-"));
    const comfy = await startSlowComfy(300);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { syncTimeoutMs: 30_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    // 关掉 WS：走 /history 轮询，测试不依赖 ComfyUI 的 ws 协议
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
        writePipeWorkflow(root);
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
        assert.match(a.task_id, /^img-/, "任务 id 就是幂等键，落库后重启也能查到");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("图片同步接口：引擎重启后同参数重投仍接回原任务，不再多跑一张", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-dedupe-restart-"));
    const comfy = await startSlowComfy(0);
    const dirs = { dataDir: root, mediaDir: path.join(root, "media") };
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    const body = JSON.stringify({ model: "pipe.json", prompt: "重启后重投的道具图", size: "512x512" });
    let firstUrl = "";
    let firstTaskId = "";
    try {
        writePipeWorkflow(root);

        // 第一次：正常的引擎实例
        const engine1 = createEngine({ dirs, comfyUrl: comfy.url });
        const server1 = createEngineServer(engine1, { syncTimeoutMs: 30_000 });
        const base1 = await listen(server1);
        try {
            const res = await fetch(`${base1}/v1/images/generations`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body,
            });
            assert.equal(res.status, 200);
            const json = await res.json() as { data: Array<{ url: string }>; task_id: string };
            firstUrl = String(json.data[0]?.url ?? "");
            firstTaskId = json.task_id;
            assert.ok(firstUrl && firstTaskId, "第一次请求要拿到产物与任务 id");
        } finally {
            await new Promise<void>((resolve) => server1.close(() => resolve()));
            engine1.close();
        }
        assert.equal(comfy.prompts.length, 1);

        // 第二次：同一数据目录起一个新引擎，等于进程重启后再收到同一次请求的重投
        const engine2 = createEngine({ dirs, comfyUrl: comfy.url });
        const server2 = createEngineServer(engine2, { syncTimeoutMs: 30_000 });
        const base2 = await listen(server2);
        try {
            const res = await fetch(`${base2}/v1/images/generations`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body,
            });
            assert.equal(res.status, 200);
            const json = await res.json() as { data: Array<{ url: string }>; task_id: string };
            assert.equal(json.task_id, firstTaskId, "重启后应认出同一个幂等键");
            // 端口会变（新服务器新端口），比对产物本身而不是绝对地址。
            assert.equal(String(json.data[0]?.url ?? "").split("/media/")[1], firstUrl.split("/media/")[1], "应直接回放重启前那份产物");
            assert.equal(comfy.prompts.length, 1, "重启后不应再向 ComfyUI 提交第二次");
        } finally {
            await new Promise<void>((resolve) => server2.close(() => resolve()));
            engine2.close();
        }
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("图片指纹与幂等键：忽略内部字段与键顺序，参数不同则不同", () => {
    const a = imageRequestFingerprint("w.json", { p: "猫", seed: 42, __llm: { at: "2026-11-28T14:00:00Z" } }, 1);
    const b = imageRequestFingerprint("w.json", { seed: 42, p: "猫", __llm: { at: "2026-11-28T15:00:00Z" } }, 1);
    assert.equal(a, b, "键顺序与 __ 内部字段不应影响指纹");

    assert.notEqual(a, imageRequestFingerprint("w.json", { p: "猫", seed: 43 }, 1), "种子不同必须视为不同请求");
    assert.notEqual(a, imageRequestFingerprint("w.json", { p: "狗", seed: 42 }, 1), "提示词不同必须视为不同请求");
    assert.notEqual(a, imageRequestFingerprint("w.json", { p: "猫", seed: 42 }, 2), "要几张不同不算同一次请求");
    assert.notEqual(a, imageRequestFingerprint("other.json", { p: "猫", seed: 42 }, 1), "工作流不同不算同一次请求");

    const key = imageIdempotencyKey(a);
    assert.equal(key, imageIdempotencyKey(b), "同指纹必须得到同一个幂等键");
    assert.match(key, /^img-[0-9a-f]{32}$/);
    assert.notEqual(key, imageIdempotencyKey(imageRequestFingerprint("w.json", { p: "狗", seed: 42 }, 1)));
});
