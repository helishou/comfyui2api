import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/**
 * 文字模型渠道：假 OpenAI 上游，验证转发、流式直通、模型列表、掩码与错误映射。
 * 不碰 ComfyUI，也不联网。
 */
async function startFakeUpstream() {
    const seen: Array<{ path: string; auth: string | undefined; session: string | string[] | undefined; body: unknown }> = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = raw ? JSON.parse(raw) : {};
            seen.push({ path: url.pathname, auth: req.headers.authorization, session: req.headers["x-session"], body });

            if (url.pathname === "/v1/models") {
                const text = JSON.stringify({ object: "list", data: [{ id: "mock-text-1" }, { id: "mock-vision-1" }] });
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                return res.end(text);
            }

            if (url.pathname === "/v1/chat/completions") {
                if (req.headers.authorization === "Bearer bad-key") {
                    const text = JSON.stringify({ error: { message: "invalid api key" } });
                    res.writeHead(401, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                    return res.end(text);
                }
                const prompt = Array.isArray(body.messages) ? String(body.messages.at(-1)?.content ?? "") : "";
                if (body.stream === true) {
                    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive" });
                    const model = String(body.model ?? "");
                    const head = { id: "chatcmpl-stream", object: "chat.completion.chunk", created: 1, model };
                    for (const piece of ["上", "游", "流", "式"]) {
                        res.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
                    }
                    res.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
                    res.write("data: [DONE]\n\n");
                    return res.end();
                }
                const text = JSON.stringify({
                    id: "chatcmpl-1",
                    object: "chat.completion",
                    created: 1,
                    model: body.model,
                    choices: [{ index: 0, message: { role: "assistant", content: `回声：${prompt}` }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
                });
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                return res.end(text);
            }

            const text = JSON.stringify({ error: { message: "not found" } });
            res.writeHead(404, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
            res.end(text);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return {
        url: `http://127.0.0.1:${port}`,
        seen,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function api(base: string, token: string) {
    return (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, {
            ...init,
            headers: {
                ...(init.body ? { "content-type": "application/json" } : {}),
                authorization: `Bearer ${token}`,
                ...(init.headers ?? {}),
            },
        });
}

async function boot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-text-"));
    const upstream = await startFakeUpstream();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: upstream.url });
    // 这些用例验的是「暴露时的行为」；默认不暴露，测试夹具显式打开。
    engine.settings.set("text.exposeModels", true);
    const server = createEngineServer(engine, { token: "secret", syncTimeoutMs: 5_000 });
    const base = await listen(server);
    return { root, upstream, engine, server, base, call: api(base, "secret") };
}

test("文字模型默认不对外暴露；显式打开才进 /v1/models，内部转发不受影响", async () => {
    const ctx = await boot();
    try {
        ctx.engine.settings.set("text.exposeModels", false);
        const created = await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "内部上游", baseUrl: ctx.upstream.url, apiKey: "sk-test-1234", models: ["mock-text-1"] }),
        });
        assert.equal(created.status, 201);

        const models = (await (await ctx.call("/v1/models")).json()) as { data: Array<{ id: string }> };
        assert.equal(models.data.some((item) => item.id === "mock-text-1"), false, "默认不该在 /v1/models 里出现文字模型");
        const detail = await ctx.call("/v1/models/mock-text-1");
        assert.equal(detail.status, 404, "默认也不该能查到文字模型详情");

        const channels = (await (await ctx.call("/api/text-channels")).json()) as { data: Array<{ name: string; models: string[] }> };
        assert.equal(channels.data[0]?.name, "内部上游", "配置仍在，只是不对外暴露");
        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(response.status, 200, "显式调用仍可用（引擎内部提示词编译依赖它）");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型：接入渠道、拉模型、/v1/models 只暴露固定别名 default-text", async () => {
    const ctx = await boot();
    try {
        const created = await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "本地上游", baseUrl: ctx.upstream.url, apiKey: "sk-test-1234" }),
        });
        assert.equal(created.status, 201);
        const body = (await created.json()) as { channel: { id: string; models: string[]; apiKeyMasked: string } };
        assert.deepEqual(body.channel.models, ["mock-text-1", "mock-vision-1"], "没手填模型时自动拉上游 /models");
        assert.equal(body.channel.apiKeyMasked, "sk-…1234", "apiKey 对外只回掩码");

        const models = (await (await ctx.call("/v1/models")).json()) as { data: Array<{ id: string; capability?: string; driver?: string; upstream_model?: string }> };
        const textIds = models.data.filter((item) => item.capability === "text").map((item) => item.id);
        assert.deepEqual(textIds, ["default-text"], "对外只放一个固定别名的文本模型");
        const text = models.data.find((item) => item.id === "default-text");
        assert.ok(text, "/v1/models 里要出现固定别名的文字模型");
        assert.equal(text.driver, "openai-chat");
        assert.equal(text.upstream_model, "mock-text-1", "别名指向当前默认模型");

        const alias = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "default-text", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(alias.status, 200, "别名的 id 可以直接调");

        // 换默认模型：对外 id 不变，只换 upstream_model —— 调用方无需改配置
        ctx.engine.settings.set("llm.settings", { ...(ctx.engine.settings.get("llm.settings") as object), defaultModel: "mock-vision-1" });
        const after = (await (await ctx.call("/v1/models")).json()) as { data: Array<{ id: string; capability?: string; upstream_model?: string }> };
        const swapped = after.data.find((item) => item.id === "default-text");
        assert.equal(swapped?.upstream_model, "mock-vision-1", "切默认模型后别名跟着换");
        assert.deepEqual(after.data.filter((item) => item.capability === "text").map((item) => item.id), ["default-text"], "对外 id 不变");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型渠道：自定义请求头透传给上游，内置鉴权头不被覆盖", async () => {
    const ctx = await boot();
    try {
        const created = (await (await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({
                name: "带头上游",
                baseUrl: ctx.upstream.url,
                apiKey: "sk-head-1",
                models: ["mock-text-1"],
                headers: { "x-session": "probe", authorization: "spoofed", "x-empty": "  " },
            }),
        })).json()) as { channel: { id: string; headers: Record<string, string> } };
        assert.deepEqual(created.channel.headers, { "x-session": "probe" }, "空值与 authorization/content-type 不进自定义头");

        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(response.status, 200);

        const hit = ctx.upstream.seen.find((item) => item.path === "/v1/chat/completions");
        assert.equal(String(hit?.session), "probe", "自定义头要发到上游");
        assert.equal(hit?.auth, "Bearer sk-head-1", "渠道 key 的 authorization 优先于自定义同名头");

        const cleared = (await (await ctx.call(`/api/text-channels/${created.channel.id}`, {
            method: "PUT",
            body: JSON.stringify({ headers: null }),
        })).json()) as { channel: { headers: Record<string, string> } };
        assert.deepEqual(cleared.channel.headers, {}, "headers: null 清空自定义头");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型：非流式转发，上游收到的 model 已换成上游名，任务落库", async () => {
    const ctx = await boot();
    try {
        await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "上游A", baseUrl: `${ctx.upstream.url}/v1`, apiKey: "sk-abc", models: ["mock-text-1"] }),
        });

        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "你好" }] }),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as { choices: Array<{ message: { content: string } }>; usage?: { total_tokens: number } };
        assert.equal(body.choices[0]?.message.content, "回声：你好");
        assert.equal(body.usage?.total_tokens, 8, "上游的 usage 要原样透传");
        assert.equal(decodeURIComponent(response.headers.get("x-channel") ?? ""), "上游A");

        const upstreamCall = ctx.upstream.seen.find((item) => item.path === "/v1/chat/completions");
        assert.equal(upstreamCall?.auth, "Bearer sk-abc", "上游要收到引擎存的 key");
        assert.equal((upstreamCall?.body as { model?: string }).model, "mock-text-1", "model 名原样转发");

        const tasks = ctx.engine.tasks.list({ kind: "chat" });
        assert.equal(tasks.length, 1, "文字请求要落一条任务");
        assert.equal(tasks[0]?.status, "succeeded");
        const result = tasks[0]?.result as { usage?: { total_tokens?: number }; preview?: string };
        assert.equal(result?.usage?.total_tokens, 8);
        assert.match(String(result?.preview), /回声/);
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型：流式直通（SSE 原样回给客户端）", async () => {
    const ctx = await boot();
    try {
        await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "上游B", baseUrl: ctx.upstream.url, apiKey: "sk-abc", models: ["mock-text-1"] }),
        });

        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "流一把" }], stream: true }),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /event-stream/);
        const text = await response.text();
        assert.match(text, /data: \[DONE\]/, "必须把 [DONE] 透传出去，否则客户端不收尾");
        assert.match(text, /"object":"chat\.completion\.chunk"/);
        assert.match(text, /上游流式|上|游/);

        const tasks = ctx.engine.tasks.list({ kind: "chat" });
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0]?.status, "succeeded");
        assert.ok(Number((tasks[0]?.result as { bytes?: number })?.bytes ?? 0) > 0);
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型：调试模式回 mock，且不打上游", async () => {
    const ctx = await boot();
    try {
        await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "上游C", baseUrl: ctx.upstream.url, apiKey: "sk-abc", models: ["mock-text-1"] }),
        });
        await ctx.call("/api/debug", { method: "PUT", body: JSON.stringify({ enabled: true }) });
        const before = ctx.upstream.seen.length;

        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "在吗" }] }),
        });
        const body = (await response.json()) as { mock?: boolean; choices: Array<{ message: { content: string } }> };
        assert.equal(response.status, 200);
        assert.equal(body.mock, true);
        assert.match(body.choices[0]?.message.content ?? "", /调试模式/);
        assert.equal(ctx.upstream.seen.length, before, "调试模式下不能请求上游");

        const logs = (await (await ctx.call("/api/debug/logs?limit=5")).json()) as { data: Array<{ kind: string; path: string }> };
        assert.ok(logs.data.some((row) => row.kind === "text" && row.path === "/v1/chat/completions"), "mock 命中要记日志");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型：未知模型 404，上游 401 折成 502", async () => {
    const ctx = await boot();
    try {
        const missing = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "没有这个模型", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(missing.status, 404);
        const missingBody = (await missing.json()) as { error: { code?: string } };
        assert.equal(missingBody.error.code, "model_not_found");

        const created = await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "坏Key", baseUrl: ctx.upstream.url, apiKey: "bad-key", models: ["mock-text-1"] }),
        });
        assert.equal(created.status, 201);

        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(response.status, 502, "上游鉴权失败要折成 502，别让客户端以为自己 key 错了");
        const tasks = ctx.engine.tasks.list({ kind: "chat" });
        assert.equal(tasks.at(0)?.status, "failed");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("文字模型：渠道禁用后模型从 /v1/models 消失；删除后请求报 404", async () => {
    const ctx = await boot();
    try {
        const created = (await (await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "上游D", baseUrl: ctx.upstream.url, apiKey: "sk-abc", models: ["mock-text-1"] }),
        })).json()) as { channel: { id: string } };

        await ctx.call(`/api/text-channels/${created.channel.id}`, { method: "PUT", body: JSON.stringify({ enabled: false }) });
        const models = (await (await ctx.call("/v1/models")).json()) as { data: Array<{ id: string }> };
        assert.equal(models.data.some((item) => item.id === "mock-text-1"), false, "禁用渠道的模型不该出现在列表里");

        await ctx.call(`/api/text-channels/${created.channel.id}`, { method: "DELETE" });
        const response = await ctx.call("/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "mock-text-1", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(response.status, 404);
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

type UpstreamBody = Record<string, unknown>;

async function chat(ctx: Awaited<ReturnType<typeof boot>>, payload: Record<string, unknown>): Promise<UpstreamBody> {
    const response = await ctx.call("/v1/chat/completions", { method: "POST", body: JSON.stringify(payload) });
    if (!response.ok) throw new Error(`chat 返回 ${response.status}：${await response.text()}`);
    await response.text();
    const seen = ctx.upstream.seen.filter((item) => item.path === "/v1/chat/completions");
    return seen[seen.length - 1]!.body as UpstreamBody;
}

test("关闭思考：渠道默认 off 按渠道写法发出，模型级可覆盖回等级", async () => {
    const ctx = await boot();
    try {
        const created = (await (await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({
                name: "关思考上游",
                baseUrl: ctx.upstream.url,
                apiKey: "***",
                models: ["mock-text-1", "mock-vision-1"],
                reasoningEffort: "off",
                reasoningOffStyle: "enable-thinking-false",
                modelReasoning: { "mock-vision-1": "low" },
            }),
        })).json()) as { channel: { reasoningEffort: string | null; reasoningOffStyle: string } };
        assert.equal(created.channel.reasoningEffort, "off");
        assert.equal(created.channel.reasoningOffStyle, "enable-thinking-false");

        const off = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }] });
        assert.deepEqual(off.enable_thinking, false, "off 要按渠道写法发 enable_thinking:false");
        assert.equal(off.reasoning_effort, undefined, "关闭时不该再发 reasoning_effort");

        const low = await chat(ctx, { model: "mock-vision-1", messages: [{ role: "user", content: "hi" }] });
        assert.equal(low.reasoning_effort, "low", "模型级覆盖回等级");
        assert.equal(low.enable_thinking, undefined);

        const models = (await (await ctx.call("/v1/models")).json()) as { data: Array<{ id: string; upstream_model?: string; reasoning_effort?: string | null; reasoning_off_style?: string }> };
        const text = models.data.find((item) => item.id === "default-text")!;
        assert.equal(text.upstream_model, "mock-text-1", "别名指向当前默认模型");
        assert.equal(text.reasoning_effort, "off", "/v1/models 要报告这个模型默认是关闭思考");
        assert.equal(text.reasoning_off_style, "enable-thinking-false");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("关闭思考：客户端自己写 off 也按渠道写法改写，写了别的等级就完全听客户端", async () => {
    const ctx = await boot();
    try {
        await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({
                name: "深上游",
                baseUrl: ctx.upstream.url,
                apiKey: "***",
                models: ["mock-text-1"],
                reasoningEffort: "high",
                reasoningOffStyle: "thinking-disabled",
            }),
        });

        const clientOff = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" });
        assert.deepEqual(clientOff.thinking, { type: "disabled" }, "客户端的 none/off 要换成渠道写法（这里是 thinking:{type:disabled}）");
        assert.equal(clientOff.reasoning_effort, undefined);

        const clientLow = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" });
        assert.equal(clientLow.reasoning_effort, "low", "客户端带了等级就不被渠道默认顶掉");

        const canvasStyle = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }], reasoning: { effort: "minimal" } });
        assert.deepEqual(canvasStyle.reasoning, { effort: "minimal" });
        assert.equal(canvasStyle.reasoning_effort, undefined, "画布走 reasoning:{effort}，引擎不该再补 reasoning_effort");
        assert.equal(canvasStyle.thinking, undefined);

        const defaulted = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }] });
        assert.equal(defaulted.reasoning_effort, "high", "什么都没带才用渠道默认");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("关闭思考：off 的别名（disabled / false）都归一成 off，清空回不干预", async () => {
    const ctx = await boot();
    try {
        const created = (await (await ctx.call("/api/text-channels", {
            method: "POST",
            body: JSON.stringify({ name: "别名上游", baseUrl: ctx.upstream.url, apiKey: "***", models: ["mock-text-1"], reasoningEffort: "disabled" }),
        })).json()) as { channel: { id: string; reasoningEffort: string | null } };
        assert.equal(created.channel.reasoningEffort, "off", "disabled 归一成 off");

        const offDefault = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }] });
        assert.equal(offDefault.reasoning_effort, "none", "没选写法时用默认写法 reasoning_effort:none");

        await ctx.call(`/api/text-channels/${created.channel.id}`, { method: "PUT", body: JSON.stringify({ reasoningEffort: null }) });
        const cleared = await chat(ctx, { model: "mock-text-1", messages: [{ role: "user", content: "hi" }] });
        assert.equal(cleared.reasoning_effort, undefined, "清空 = 不干预，什么也不发");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});
