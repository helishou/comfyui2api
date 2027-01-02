import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/**
 * OpenAI 协议符合度（用官方 SDK 跑出来过，这里钉住容易回归的几个点）：
 *  - Model 对象要有 object / created / owned_by；
 *  - images 支持 response_format=b64_json 与 n（n 会真的再跑一次，不是静默少给）；
 *  - 视频状态要报 completed（不是内部词表 succeeded），并有 /content 下载；
 *  - 错误体是 {error:{message,type,code}}。
 */

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

function startFakeComfy() {
    let prompts = 0;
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
            if (url.pathname === "/system_stats") return json({system:{},devices:[]});
            if (url.pathname === "/prompt") {
                prompts += 1;
                return json({ prompt_id: `p${prompts}` });
            }
            if (url.pathname.startsWith("/history")) {
                const id = url.pathname.split("/").pop() ?? "p1";
                return json({
                    [id]: {
                        outputs: { "9": { images: [{ filename: "out.png", subfolder: "", type: "output" }] } },
                        status: { status_str: "success", completed: true },
                    },
                });
            }
            if (url.pathname === "/view") {
                res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
                return res.end(PNG);
            }
            if (url.pathname === "/upload/image") return json({ name: "in.png", subfolder: "", type: "input" });
            if (url.pathname === "/object_info" || url.pathname === "/queue") return json({});
            return json({});
        });
    });
    return { server, promptCount: () => prompts };
}

const WORKFLOW = {
    "1": { class_type: "PrimitiveString", inputs: { value: "一只猫" } },
    "3": { class_type: "KSampler", inputs: { seed: 42, positive: ["1", 0] } },
    "9": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["3", 0] } },
};

test("OpenAI 协议：模型对象、b64_json、n、视频 completed/content、错误体", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openai-contract-"));
    const comfy = startFakeComfy();
    await new Promise<void>((resolve) => comfy.server.listen(0, "127.0.0.1", resolve));
    const comfyUrl = `http://127.0.0.1:${(comfy.server.address() as { port: number }).port}`;
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl });
    const server = createEngineServer(engine, { token: "t", syncTimeoutMs: 30_000 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined; // 假 ComfyUI 没有 WS

    const call = async (pathname: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("authorization", "Bearer t");
        if (init.body && !(init.body instanceof FormData)) headers.set("content-type", "application/json");
        const response = await fetch(`${base}${pathname}`, { ...init, headers });
        return { status: response.status, body: response };
    };

    try {
        const uploaded = (await (await call("/api/workflows", { method: "POST", body: JSON.stringify({ name: "proto.json", workflow: WORKFLOW }) })).body.json()) as { name: string };
        const name = uploaded.name;
        await call(`/api/workflows/${encodeURIComponent(name)}/config`, {
            method: "PUT",
            body: JSON.stringify({
                title: "协议测试",
                fields: [
                    { id: "prompt", node: "1", input: "value", name: "提示词", type: "text", isPrompt: true, required: true },
                    { id: "f_seed", node: "3", input: "seed", name: "Seed", type: "number" },
                ],
                outputNodes: ["9"],
            }),
        });

        createModel(engine, {name,workflows:[name]});
        // 1) Model 对象必备字段
        const detail = (await (await call(`/v1/models/${encodeURIComponent(name)}`)).body.json()) as Record<string, unknown>;
        assert.equal(detail.object, "model");
        assert.equal(detail.owned_by, "comfyui2api");
        assert.equal(typeof detail.created, "number");
        assert.ok(Array.isArray(detail.fields), "业务扩展字段（fields）继续保留给画布用");

        // 2) 自定义参数三条通道（extra_body 形态 + params + overrides），dry_run 只回映射
        const preview = (await (await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({
                model: name,
                prompt: "一只猫",
                dry_run: true,
                params: { Seed: 42 },
                不存在的键: "x",
            }),
        })).body.json()) as { values: Record<string, unknown>; params_used: Array<{ field: string; via: string }>; params_ignored: string[] };
        assert.equal(preview.values.f_seed, 42, "params 里的自定义参数要进字段值");
        assert.equal(preview.values.prompt, "一只猫");
        assert.deepEqual(preview.params_used.map((item) => item.via), ["params"]);
        assert.deepEqual(preview.params_ignored, ["不存在的键"], "落不到字段的键要明说");

        const byOverride = (await (await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: name, prompt: "猫", dry_run: true, overrides: { "3.seed": 7 }, params: { Seed: 42 } }),
        })).body.json()) as { values: Record<string, unknown>; params_used: Array<{ via: string }> };
        assert.equal(byOverride.values.f_seed, 7, "overrides 是节点级、优先级最高");
        assert.equal(byOverride.params_used[0].via, "overrides");

        // 3) 发现面：字段寻址表
        assert.ok(Array.isArray((detail as { parameter_spec?: unknown[] }).parameter_spec), "要能查到每个字段怎么传");
        const spec = (detail as { parameter_spec: Array<{ address: { node_input: string } }> }).parameter_spec;
        assert.ok(spec.some((item) => item.address.node_input === "3.seed"));

        // 2) b64_json
        const b64 = (await (await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: name, prompt: "一只猫", response_format: "b64_json" }),
        })).body.json()) as { data: Array<{ b64_json?: string; url?: string }> };
        assert.ok(b64.data[0].b64_json, "要回 b64_json");
        assert.equal(b64.data[0].url, undefined, "b64 模式下不带 url");
        assert.equal(Buffer.from(b64.data[0].b64_json!, "base64").subarray(0, 4).toString("hex"), "89504e47", "解出来应是 PNG");

        // 3) n=2 真的跑两次
        const before = comfy.promptCount();
        const two = (await (await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: name, prompt: "一只猫", n: 2 }),
        })).body.json()) as { data: Array<{ url: string }> };
        assert.equal(two.data.length, 2, "n=2 要给两张");
        assert.equal(comfy.promptCount() - before, 2, "两张图 = 真的跑了两次");

        // 4) n 超上限明确拒绝，不要偷偷少给
        const tooMany = await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: name, prompt: "x", n: 9 }),
        });
        assert.equal(tooMany.status, 400);
        const tooManyBody = (await tooMany.body.json()) as { error: { code: string } };
        assert.equal(tooManyBody.error.code, "n_too_large");

        // 5) 视频：状态用 OpenAI 词表，并能下载
        const created = (await (await call("/v1/videos", { method: "POST", body: JSON.stringify({ model: name, prompt: "一只猫在跑" }) })).body.json()) as { id: string; status: string };
        assert.equal(created.status, "queued");
        let state: { status: string } = { status: "queued" };
        for (let i = 0; i < 80; i += 1) {
            state = (await (await call(`/v1/videos/${created.id}`)).body.json()) as { status: string };
            if (["completed", "failed"].includes(state.status)) break;
            await new Promise((resolve) => setTimeout(resolve, 120));
        }
        assert.equal(state.status, "completed", "不能把内部 succeeded 直接透给客户端");
        const content = await call(`/v1/videos/${created.id}/content`);
        assert.equal(content.status, 200);
        assert.match(content.body.headers.get("content-type") ?? "", /image\/png|video\//);
        assert.ok((await content.body.arrayBuffer()).byteLength > 0);

        // 6) 错误体形状
        const missing = await call("/v1/images/generations", { method: "POST", body: JSON.stringify({ model: "没有", prompt: "x" }) });
        assert.equal(missing.status, 404);
        const errBody = (await missing.body.json()) as { error: { message: string; type: string; code: string } };
        assert.equal(errBody.error.type, "invalid_request_error");
        assert.equal(errBody.error.code, "model_not_found");
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await new Promise<void>((resolve) => comfy.server.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
    }
});
