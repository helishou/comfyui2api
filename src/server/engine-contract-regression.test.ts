import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { formatComfyNodeErrors, submitComfyPrompt } from "../comfyui/bridge.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

const WORKFLOW = {
    "1": { class_type: "PrimitiveString", inputs: { value: "一只猫" } },
    "3": { class_type: "KSampler", inputs: { seed: 42, positive: ["1", 0] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["3", 0] } },
};

async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function api(base: string, token?: string) {
    return (pathname: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        if (init.body && !(init.body instanceof FormData)) headers.set("content-type", "application/json");
        if (token) headers.set("authorization", `Bearer ${token}`);
        return fetch(`${base}${pathname}`, { ...init, headers });
    };
}

async function seedModel(base: string) {
    const call = api(base, "t");
    const uploaded = await call("/api/workflows", { method: "POST", body: JSON.stringify({ name: "seed-pipe.json", workflow: WORKFLOW }) });
    const uploadText = await uploaded.text();
    assert.equal(uploaded.status, 201, uploadText);
    const name = (JSON.parse(uploadText) as { name: string }).name;
    const configured = await call(`/api/workflows/${encodeURIComponent(name)}/config`, {
        method: "PUT",
        body: JSON.stringify({
            title: "seed 回执测试",
            fields: [
                { id: "prompt", node: "1", input: "value", name: "提示词", type: "text", isPrompt: true, required: true },
                { id: "seed", node: "3", input: "seed", name: "Seed", type: "number" },
            ],
            outputNodes: ["9"],
        }),
    });
    assert.equal(configured.status, 200, await configured.text());
    const registered = await call("/api/models", {method:"POST",body:JSON.stringify({name,workflows:[name]})});
    assert.equal(registered.status,201,await registered.text());
    return name;
}

/** 记录 /prompt 正文的假 ComfyUI，用于核对 seed 真的落进了执行图。 */
async function startRecordingComfy() {
    const prompts: Array<Record<string, any>> = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const json = (body: unknown) => {
                const text = JSON.stringify(body);
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                res.end(text);
            };
            // 按需启动用 /system_stats 判定引擎是否在线；缺了它 mock 会被判离线并触发一次启动尝试。
            if (url.pathname === "/system_stats") {
                return json({ system: { ram_total: 8192, ram_free: 1024 }, devices: [{ type: "cuda", index: 0, vram_total: 8192, vram_free: 1024, torch_vram_total: 4096, torch_vram_free: 256 }] });
            }
            if (url.pathname === "/prompt") {
                try { prompts.push(JSON.parse(Buffer.concat(chunks).toString())); } catch { /* 忽略坏包 */ }
                return json({ prompt_id: `p${prompts.length}` });
            }
            if (url.pathname.startsWith("/history")) {
                const id = url.pathname.split("/").pop() ?? "p1";
                return json({
                    [id]: {
                        outputs: { "9": { images: [{ filename: "o.png", subfolder: "", type: "output" }] } },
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
    const url = await listen(server);
    return { url, prompts, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("A1：node_errors 排版保留校验头、容错缺字段、原始 JSON 兜底", () => {
    const text = formatComfyNodeErrors({
        "3": { class_type: "KSampler", errors: [{ message: "value not in list" }, { details: "bad seed" }, { type: "invalid_input" }] },
        "9": {},
    });
    assert.match(text, /^Prompt outputs failed validation:/);
    assert.match(text, /3\(KSampler\): value not in list; bad seed; invalid_input/);
    assert.match(text, /9\(\?\):/);
    assert.match(text, /validation|invalid/, "上层 classification 依赖的关键字必须保留");

    assert.doesNotThrow(() => formatComfyNodeErrors(null));
    assert.match(formatComfyNodeErrors(null), /Prompt outputs failed validation/);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.doesNotThrow(() => formatComfyNodeErrors(circular));
});

test("A1：/prompt HTTP 400 details 走 node_errors 排版（真实主路径）", async () => {
    const body = JSON.stringify({
        error: { message: "Prompt outputs failed validation", type: "invalid_prompt" },
        node_errors: {
            "3": { class_type: "KSampler", errors: [{ message: "value not in list" }, { type: "invalid_input" }] },
            "9": {},
        },
    });
    const server = http.createServer((req, res) => {
        req.resume();
        res.writeHead(400, { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) });
        res.end(body);
    });
    const url = await listen(server);
    try {
        await assert.rejects(
            () => submitComfyPrompt({ comfyUrl: url, workflow: {}, clientId: "c1", signal: AbortSignal.timeout(5000) }),
            (error: unknown) => {
                const message = String((error as Error).message);
                assert.match(message, /HTTP 400/);
                assert.match(message, /Prompt outputs failed validation/);
                assert.match(message, /3\(KSampler\): value not in list; invalid_input/);
                assert.match(message, /9\(\?\):/);
                assert.ok(!message.includes('"node_errors"'), "不能再把原始 JSON 直接塞进错误文案");
                return true;
            },
        );
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("B1：生图 seed 回传——随机解哨兵与提交值一致，固定值原样回传，n>1 取首个", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-seed-"));
    const comfy = await startRecordingComfy();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { token: "t", syncTimeoutMs: 30_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
        const model = await seedModel(base);
        const call = api(base, "t");

        const random = await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model, prompt: "猫", seed: -1 }),
        });
        const randomText = await random.text();
        assert.equal(random.status, 200, randomText);
        const randomBody = JSON.parse(randomText) as { seed?: number };
        const firstSubmitted = comfy.prompts[0]?.prompt as Record<string, any> | undefined;
        const firstSeed = firstSubmitted?.["3"]?.inputs?.seed;
        assert.ok(typeof randomBody.seed === "number" && Number.isInteger(randomBody.seed), "随机 seed 必须是整数");
        assert.ok(randomBody.seed! >= 0 && randomBody.seed! < 2 ** 50, "随机 seed 落在 50bit 范围");
        assert.notEqual(randomBody.seed, -1, "-1 是随机哨兵，绝不能回传");
        assert.equal(randomBody.seed, firstSeed, "回执 seed 必须与真正提交到 ComfyUI 的 seed 一致");

        const fixed = await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model, prompt: "猫", seed: 12345 }),
        });
        const fixedText = await fixed.text();
        assert.equal(fixed.status, 200, fixedText);
        const fixedBody = JSON.parse(fixedText) as { seed?: number };
        assert.equal(fixedBody.seed, 12345, "固定 seed 原样回传");
        assert.equal(comfy.prompts[1]?.prompt?.["3"]?.inputs?.seed, 12345);

        const two = await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model, prompt: "猫", seed: 777, n: 2 }),
        });
        const twoText = await two.text();
        assert.equal(two.status, 200, twoText);
        assert.equal((JSON.parse(twoText) as { seed?: number }).seed, 777, "n>1 取首个 seed");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

/** OOM 场景假 Comfy：WS 报 execution_error（CUDA out of memory），并记录 /free 与提交次数。 */
async function startOomComfy(mode: "recover" | "persist") {
    let submissions = 0;
    const frees: number[] = [];
    const sockets: any[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            const json = (body: unknown) => {
                const text = JSON.stringify(body);
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                res.end(text);
            };
            if (url.pathname === "/free") {
                frees.push(submissions);
                return json({});
            }
            // 按需启动探活端点：mock 必须像真实 ComfyUI 一样在线应答，否则会被判离线触发启动。
            if (url.pathname === "/system_stats") {
                return json({ system: { ram_total: 8192, ram_free: 1024 }, devices: [{ type: "cuda", index: 0, vram_total: 8192, vram_free: 1024, torch_vram_total: 4096, torch_vram_free: 256 }] });
            }
            if (url.pathname === "/prompt") {
                submissions += 1;
                const id = `p${submissions}`;
                const oom = mode === "persist" || submissions === 1;
                setTimeout(() => {
                    for (const ws of sockets) {
                        ws.onmessage?.({
                            data: JSON.stringify(oom
                                ? { type: "execution_error", data: { prompt_id: id, node_id: "3", node_type: "KSampler", exception_message: "CUDA out of memory" } }
                                : { type: "execution_success", data: { prompt_id: id, output: { "9": { images: [{ filename: "o.png", subfolder: "", type: "output" }] } } } }),
                        });
                    }
                }, 50);
                return json({ prompt_id: id });
            }
            if (url.pathname.startsWith("/history")) {
                const id = url.pathname.split("/").pop() ?? "p1";
                const oom = mode === "persist" || id === "p1";
                return json(oom
                    ? { [id]: { outputs: {}, status: {
                        status_str: "error",
                        completed: true,
                        messages: [["execution_error", { node_id: "3", node_type: "KSampler", exception_message: "CUDA out of memory" }]],
                    } } }
                    : { [id]: { outputs: { "9": { images: [{ filename: "o.png", subfolder: "", type: "output" }] } }, status: { status_str: "success", completed: true } } });
            }
            if (url.pathname === "/view") {
                res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
                return res.end(PNG);
            }
            return json({});
        });
    });
    const url = await listen(server);
    return { url, sockets, frees, count: () => submissions, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function runOomScenario(mode: "recover" | "persist") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `engine-oom-${mode}-`));
    const comfy = await startOomComfy(mode);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { token: "t", syncTimeoutMs: 30_000 });
    const base = await listen(server);
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    class FakeWebSocket {
        onmessage: ((event: unknown) => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        onclose: (() => void) | null = null;
        constructor(_url: string) { comfy.sockets.push(this); }
        close() { /* noop */ }
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    try {
        const model = await seedModel(base);
        const response = await api(base, "t")("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model, prompt: "猫" }),
        });
        const text = await response.text();
        return { status: response.status, text, count: comfy.count(), frees: [...comfy.frees] };
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test("B3b：OOM 先 /free 再重跑一次，成功后正常返回", async () => {
    const result = await runOomScenario("recover");
    assert.equal(result.status, 200, result.text);
    assert.equal(result.count, 2, "只在 OOM 后重跑一次");
    assert.ok(result.frees.length >= 1, "重试前必须 POST /free");
});

test("B3b：两次都 OOM 用中文 fix 覆盖 error 写回执，且不会无限重试", async () => {
    const result = await runOomScenario("persist");
    assert.equal(result.status, 502);
    const body = JSON.parse(result.text) as { error: { message?: string } };
    assert.match(String(body.error?.message), /降低分辨率\/帧数或释放显存后作为新意图提交/);
    assert.match(String(body.error?.message), /原样重提必定再次 OOM/);
    assert.equal(result.count, 2, "只重试一次，不能死循环");
    assert.equal(result.frees.length, 1, "只释放一次");
});
