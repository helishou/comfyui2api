import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/**
 * OpenAI 兼容上游模型的转发契约：
 *  - 引擎把 `model` 换上游真实 id，鉴权换成上游 key，其余字段原样带过去；
 *  - chat 非流式 / 流式、images、audio/speech 的返回体都要透传；
 *  - apiKey 永远不出现在任何读接口里。
 */

type Recorded = { path: string; authorization: string; body: unknown };

function startFakeUpstream() {
    const recorded: Recorded[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const raw = Buffer.concat(chunks);
            const url = req.url ?? "/";
            let body: unknown = raw.toString("utf8");
            try {
                body = JSON.parse(body as string);
            } catch {
                /* 非 JSON（audio 的请求也是 JSON，这里只是兜底） */
            }
            recorded.push({ path: url, authorization: String(req.headers.authorization ?? ""), body });

            if (url.endsWith("/chat/completions")) {
                const stream = (body as { stream?: boolean })?.stream === true;
                if (stream) {
                    res.writeHead(200, { "content-type": "text/event-stream" });
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "你" } }] })}\n\n`);
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "好" } }] })}\n\n`);
                    res.end("data: [DONE]\n\n");
                    return;
                }
                const text = JSON.stringify({
                    id: "chatcmpl-test",
                    object: "chat.completion",
                    model: (body as { model?: string })?.model,
                    choices: [{ index: 0, message: { role: "assistant", content: "收到" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
                });
                res.writeHead(200, { "content-type": "application/json" });
                return res.end(text);
            }
            if (url.endsWith("/images/generations")) {
                res.writeHead(200, { "content-type": "application/json" });
                return res.end(JSON.stringify({ created: 1, data: [{ url: "https://upstream/img.png" }] }));
            }
            if (url.endsWith("/audio/speech")) {
                const bytes = Buffer.from("ID3-fake-mp3");
                res.writeHead(200, { "content-type": "audio/mpeg", "content-length": String(bytes.length) });
                return res.end(bytes);
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "nope" } }));
        });
    });
    return { server, recorded };
}

test("OpenAI 兼容上游：chat/图片/音频转发，model 换上游 id，key 不外泄", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-upstream-"));
    const upstream = startFakeUpstream();
    await new Promise<void>((resolve) => upstream.server.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.server.address() as { port: number }).port;

    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const call = async (pathname: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("authorization", "Bearer t");
        if (init.body && !(init.body instanceof FormData)) headers.set("content-type", "application/json");
        return fetch(`${base}${pathname}`, { ...init, headers });
    };

    try {
        // 建三个上游模型（文本 / 图像 / 音频），baseUrl 带 /v1
        for (const [name, capability] of [["gw-chat", "text"], ["gw-image", "image"], ["gw-audio", "audio"]] as const) {
            const created = await call("/api/models", {
                method: "POST",
                body: JSON.stringify({
                    name,
                    capability,
                    workflows: [],
                    driver: "openai",
                    endpoint: { baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: "sk-test-123", apiFormat: "openai", upstreamModel: `${name}-real` },
                }),
            });
            assert.equal(created.status, 201, `创建 ${name} 失败`);
        }

        // 1) 非流式 chat：model 被换成上游 id，鉴权换成上游 key
        const chat = await call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "gw-chat", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(chat.status, 200);
        const chatBody = (await chat.json()) as { choices: Array<{ message: { content: string } }>; model: string };
        assert.equal(chatBody.choices[0].message.content, "收到", "上游响应体要原样透传");
        const chatCall = upstream.recorded.find((entry) => entry.path.endsWith("/chat/completions"))!;
        assert.equal((chatCall.body as { model: string }).model, "gw-chat-real", "要换成上游真实模型 id");
        assert.equal(chatCall.authorization, "Bearer sk-test-123", "鉴权要用上游 key，不是引擎 token");

        // 2) 流式 chat：SSE 逐帧透传
        const stream = await call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "gw-chat", messages: [{ role: "user", content: "hi" }], stream: true }),
        });
        assert.equal(stream.status, 200);
        assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
        const sse = await stream.text();
        assert.match(sse, /data: .*"你"/, "流式首帧要透传");
        assert.match(sse, /data: \[DONE\]/, "结束帧也要透传");

        // 3) 图片：JSON 原样返回
        const image = await call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: "gw-image", prompt: "一只猫" }),
        });
        assert.equal(image.status, 200);
        const imageBody = (await image.json()) as { data: Array<{ url: string }> };
        assert.equal(imageBody.data[0].url, "https://upstream/img.png");

        // 4) 音频：二进制 + content-type 透传
        const audio = await call("/v1/audio/speech", {
            method: "POST",
            body: JSON.stringify({ model: "gw-audio", input: "你好" }),
        });
        assert.equal(audio.status, 200);
        assert.match(audio.headers.get("content-type") ?? "", /audio\/mpeg/);
        assert.equal(await audio.text(), "ID3-fake-mp3");

        // 5) 模型详情：driver + 上游信息，但绝不含 apiKey
        const detail = await call("/v1/models/gw-chat");
        const detailBody = (await detail.json()) as Record<string, unknown>;
        assert.equal(detailBody.driver, "openai");
        assert.equal((detailBody.upstream as { model: string }).model, "gw-chat-real");
        assert.equal(JSON.stringify(detailBody).includes("sk-test-123"), false, "详情不能带密钥");

        const listed = await call("/api/models");
        const listedText = await listed.text();
        assert.equal(listedText.includes("sk-test-123"), false, "模型列表不能带密钥");
        const listedBody = JSON.parse(listedText) as { data: Array<{ name: string; hasApiKey?: boolean; endpoint?: { apiKey?: string } }> };
        const gwChat = listedBody.data.find((model) => model.name === "gw-chat")!;
        assert.equal(gwChat.hasApiKey, true, "要告诉前端'配过密钥'");
        assert.equal(gwChat.endpoint?.apiKey, undefined, "但不能给明文");

        // 6) 不存在的上游模型 → 404
        const missing = await call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "没有这个", messages: [] }),
        });
        assert.equal(missing.status, 404);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
    }
});
