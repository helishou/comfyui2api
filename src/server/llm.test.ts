import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { clearCompileCache, compilePrompt, extractJson, sanitizeParams, stripLoraTriggers } from "./llm.js";

/**
 * LLM 前置解析：假文字上游按 system 提示词回固定 JSON，
 * 验证「编译提示词 + 填字段」「字段分析」「坏 JSON 降级」三条链路都不需要显卡。
 */
type UpstreamCall = { system: string; user: string; body: Record<string, unknown> };

async function startFakeTextUpstream() {
    const calls: UpstreamCall[] = [];
    let mode: "ok" | "broken" = "ok";
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
            const json = (status: number, payload: unknown) => {
                const text = JSON.stringify(payload);
                res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                res.end(text);
            };
            if (url.pathname === "/v1/models") {
                return json(200, { object: "list", data: [{ id: "mock-llm" }] });
            }
            if (url.pathname !== "/v1/chat/completions") return json(404, { error: { message: "not found" } });

            const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: string }> : [];
            const system = messages.find((item) => item.role === "system")?.content ?? "";
            const user = messages.find((item) => item.role === "user")?.content ?? "";
            calls.push({ system, user, body });

            if (mode === "broken") {
                return json(200, { choices: [{ message: { role: "assistant", content: "抱歉，我不能输出 JSON" } }] });
            }
            if (system.includes("提示词编译器")) {
                return json(200, {
                    choices: [{
                        message: {
                            role: "assistant",
                            content: "```json\n" + JSON.stringify({
                                prompt: "一只橘猫躺在窗台上，午后柔光，浅景深",
                                params: { seed: 42, 步数: 8, 不存在的字段: "x" },
                                notes: "补了光线与景深",
                            }) + "\n```",
                        },
                    }],
                });
            }
            return json(200, {
                choices: [{
                    message: {
                        role: "assistant",
                        content: JSON.stringify({
                            fields: [
                                { node: "311", input: "text", name: "提示词", type: "text", isPrompt: true, role: "prompt", reason: "主提示词" },
                                { node: "5", input: "seed", name: "种子", type: "number", role: "seed", default: 0, reason: "随机种子" },
                                { node: "999", input: "ghost", name: "不存在", type: "text", reason: "编造的节点" },
                            ],
                        }),
                    },
                }],
            });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return {
        url: `http://127.0.0.1:${port}`,
        calls,
        setMode(next: "ok" | "broken") { mode = next; },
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

const WORKFLOW = "pipe.json";
const GRAPH = {
    "311": { class_type: "CLIPTextEncode", inputs: { text: "cinematic image", clip: ["4", 1] } },
    "5": { class_type: "KSampler", inputs: { seed: 1, steps: 20, cfg: 7, sampler_name: "euler" } },
    "9": { class_type: "SaveImage", inputs: { images: ["10", 0], filename_prefix: "out" } },
    "10": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["4", 2] } },
    "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "x.safetensors" } },
};

const CONFIG = {
    title: "管线",
    backend: "comfyui",
    operation: "generate",
    description: "",
    fields: [
        { id: "prompt", node: "311", input: "text", name: "提示词", type: "text", isPrompt: true, role: "prompt" },
        { id: "seed", node: "5", input: "seed", name: "种子", type: "number", role: "seed", min: 0, max: 1_000_000 },
        { id: "步数", node: "5", input: "steps", name: "步数", type: "number", role: "steps", min: 1, max: 60 },
    ],
};

async function boot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-llm-"));
    const upstream = await startFakeTextUpstream();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: upstream.url });
    const server = createEngineServer(engine, { token: "secret", syncTimeoutMs: 3_000 });
    const base = await listen(server);
    const call = api(base, "secret");

    fs.mkdirSync(path.join(root, "workflows"), { recursive: true });
    fs.writeFileSync(path.join(root, "workflows", WORKFLOW), JSON.stringify(GRAPH));

    await call("/api/text-channels", {
        method: "POST",
        body: JSON.stringify({ name: "本地LLM", baseUrl: upstream.url, apiKey: "sk-x", models: ["mock-llm"] }),
    });
    await call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/config`, {
        method: "PUT",
        body: JSON.stringify({ ...CONFIG, outputNodes: ["9"] }),
    });
    return { root, engine, server, upstream, call };
}

test("extractJson：剥 ```json 代码块 / 从解释文字里抠对象", () => {
    assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(extractJson('好的，结果如下：{"a":{"b":2}} 希望有帮助'), { a: { b: 2 } });
    assert.throws(() => extractJson("没有 JSON"));
});

test("sanitizeParams：丢掉不存在的字段，数字/选项按字段约束校验", () => {
    const fields = [
        { id: "seed", node: "5", input: "seed", name: "种子", type: "number" as const, min: 0, max: 100 },
        { id: "mode", node: "5", input: "mode", name: "模式", type: "dropdown" as const, options: ["fast", "slow"] },
    ];
    assert.deepEqual(sanitizeParams(fields, { seed: 42, 不存在: 1, mode: "FAST" }), { seed: 42, mode: "fast" });
    assert.deepEqual(sanitizeParams(fields, { seed: 999 }), {}, "超范围要丢");
});

test("LoRA：触发词从提示词摘掉，强度收进 0~1（模型爱写 7）", () => {
    const fields = [
        { id: "f_lora", node: "821", input: "strength_model", name: "失眠熊", type: "slider" as const, default: 0 },
        { id: "f_grain", node: "211", input: "strength_model", name: "grainscape（数值越大颗粒越粗）", type: "slider" as const },
        { id: "prompt", node: "817", input: "text", name: "提示词", type: "text" as const, isPrompt: true },
        { id: "步数", node: "235", input: "steps", name: "步数", type: "number" as const, min: 1, max: 60 },
    ];

    // 强度：7/-3 这种跑飞的值一律回到常规 0.8；0~1 内的原样保留
    assert.deepEqual(sanitizeParams(fields, { 失眠熊: 7 }), { f_lora: 0.8 });
    assert.deepEqual(sanitizeParams(fields, { 失眠熊: 0.65 }), { f_lora: 0.65 });
    assert.deepEqual(sanitizeParams(fields, { 失眠熊: 0 }), { f_lora: 0 }, "关掉 LoRA 的 0 要保留");

    // 触发词：出现在提示词里就当开关，摘掉
    const stripped = stripLoraTriggers("失眠熊，一个女孩站在雪地里，侧逆光，胶片颗粒", fields);
    assert.deepEqual(stripped.removed, ["失眠熊"]);
    assert.equal(stripped.prompt.includes("失眠熊"), false);
    assert.match(stripped.prompt, /一个女孩站在雪地里/);

    // 带 .safetensors 的写法也认
    const withExt = stripLoraTriggers("失眠熊.safetensors，一个女孩站在雪地里", fields);
    assert.equal(withExt.prompt.includes("失眠熊"), false);

    // 没提到触发词时不动提示词
    const plain = stripLoraTriggers("一个女孩站在雪地里，侧逆光", fields);
    assert.deepEqual(plain.removed, []);
    assert.equal(plain.prompt, "一个女孩站在雪地里，侧逆光");
});

test("开启 LLM：生成请求带优化提示词与字段值，dry_run 能预览", async () => {
    const ctx = await boot();
    try {
        const on = await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm`, {
            method: "PUT",
            body: JSON.stringify({ enabled: true, model: "mock-llm" }),
        });
        assert.equal(on.status, 200);
        const onBody = (await on.json()) as { llm: { enabled: boolean; model: string } };
        assert.equal(onBody.llm.enabled, true);
        assert.equal(onBody.llm.model, "mock-llm");

        const response = await ctx.call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: WORKFLOW, prompt: "一只猫在晒太阳", dry_run: true }),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as {
            values: Record<string, unknown>;
            llm: { model: string; prompt: string; params: Record<string, unknown>; ms: number };
        };
        assert.equal(body.values.prompt, "一只橘猫躺在窗台上，午后柔光，浅景深", "提示词要用优化版");
        assert.equal(body.values.seed, 42, "LLM 给的种子要落到字段");
        assert.equal(body.values["步数"], 8);
        assert.equal("不存在的字段" in body.values, false, "不存在的字段必须丢掉");
        assert.equal(body.llm.model, "mock-llm");
        assert.match(body.llm.prompt, /橘猫/);

        const upstreamCall = ctx.upstream.calls.at(-1);
        assert.match(upstreamCall?.system ?? "", /只输出一个 JSON 对象/, "system 要约束输出 JSON");
        assert.match(upstreamCall?.system ?? "", /画幅比例|aspect_ratio/, "内置规则必须让用户写的 3:2 / 4K 走字段而不是留在提示词里");
        assert.match(upstreamCall?.user ?? "", /可用字段/, "要把字段清单喂给模型");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("用户显式参数压过 LLM；关闭开关后不再调上游", async () => {
    const ctx = await boot();
    try {
        await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm`, {
            method: "PUT",
            body: JSON.stringify({ enabled: true, model: "mock-llm" }),
        });
        const withUser = await ctx.call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: WORKFLOW, prompt: "一只白猫在窗台", seed: 777, dry_run: true }),
        });
        const withUserBody = (await withUser.json()) as { values: Record<string, unknown> };
        assert.equal(withUserBody.values.seed, 777, "用户写的 seed 不能被 LLM 改掉");

        const before = ctx.upstream.calls.length;
        await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm`, {
            method: "PUT",
            body: JSON.stringify({ enabled: false }),
        });
        const off = await ctx.call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: WORKFLOW, prompt: "一只猫", dry_run: true }),
        });
        const offBody = (await off.json()) as { values: Record<string, unknown>; llm?: unknown };
        assert.equal(offBody.values.prompt, "一只猫", "关闭后提示词原样");
        assert.equal(offBody.llm, undefined);
        assert.equal(ctx.upstream.calls.length, before, "关闭后不能再打上游");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("上游回坏 JSON：降级为不优化，但把错误报出来", async () => {
    const ctx = await boot();
    try {
        await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm`, {
            method: "PUT",
            body: JSON.stringify({ enabled: true, model: "mock-llm" }),
        });
        ctx.upstream.setMode("broken");
        const response = await ctx.call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: WORKFLOW, prompt: "一个坏 JSON 的请求", dry_run: true }),
        });
        assert.equal(response.status, 200, "LLM 坏掉不能把生成请求也弄挂");
        const body = (await response.json()) as { values: Record<string, unknown>; llm: { error?: string } };
        assert.equal(body.values.prompt, "一个坏 JSON 的请求");
        assert.ok(body.llm.error, "要能看到降级原因");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("LLM 分析字段：先预览再应用，编造的节点会被丢掉", async () => {
    const ctx = await boot();
    try {
        const preview = await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm/fields`, {
            method: "POST",
            body: JSON.stringify({ model: "mock-llm" }),
        });
        assert.equal(preview.status, 200);
        const previewBody = (await preview.json()) as { fields: Array<{ node: string; input: string }>; applied: boolean };
        assert.equal(previewBody.applied, false);
        assert.deepEqual(previewBody.fields.map((field) => `${field.node}.${field.input}`), ["311.text", "5.seed"]);

        const applied = await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm/fields`, {
            method: "POST",
            body: JSON.stringify({ model: "mock-llm", apply: true }),
        });
        const appliedBody = (await applied.json()) as { applied: boolean; added: number; fieldCount: number };
        assert.equal(appliedBody.applied, true);
        assert.equal(appliedBody.added, 0, "311.text / 5.seed 已经配过，不该重复加");
        assert.equal(appliedBody.fieldCount, 3);
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("前置解析缓存：指令变化要重编译，命中缓存的 ms 归零", async () => {
    const ctx = await boot();
    try {
        clearCompileCache();
        const config = ctx.engine.workflows.getConfig(WORKFLOW);
        assert.ok(config, "测试夹具工作流配置必须存在");
        const llm = { enabled: true, model: "mock-llm", instructions: "第一版指令" };
        const first = await compilePrompt(ctx.engine, { config, llm, prompt: "一只猫", workflow: WORKFLOW });
        assert.equal(first.llm?.cached, false);
        const same = await compilePrompt(ctx.engine, { config, llm, prompt: "一只猫", workflow: WORKFLOW });
        assert.equal(same.llm?.cached, true, "相同输入应命中缓存");
        assert.equal(same.llm?.ms, 0, "命中缓存不能虚报上次的上游耗时");
        const calls = ctx.upstream.calls.length;
        await compilePrompt(ctx.engine, { config, llm: { ...llm, instructions: "第二版指令" }, prompt: "一只猫", workflow: WORKFLOW });
        assert.equal(ctx.upstream.calls.length, calls + 1, "指令变了必须重新打上游");
    } finally {
        clearCompileCache();
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("调试 mock 打开时前置解析不再打真实文字上游", async () => {
    const ctx = await boot();
    try {
        const on = await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm`, {
            method: "PUT",
            body: JSON.stringify({ enabled: true, model: "mock-llm" }),
        });
        assert.equal(on.status, 200);
        const debug = await ctx.call("/api/debug", { method: "PUT", body: JSON.stringify({ enabled: true }) });
        assert.equal(debug.status, 200);
        const before = ctx.upstream.calls.length;
        const response = await ctx.call("/v1/images/generations", {
            method: "POST",
            body: JSON.stringify({ model: WORKFLOW, prompt: "一只猫在晒太阳", size: "512x512" }),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as { mock?: boolean };
        assert.equal(body.mock, true, "mock 模式下产物必须是假的");
        assert.equal(ctx.upstream.calls.length, before, "mock 模式下前置解析不得打真实文字渠道");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("试跑解析回参按字段显示名给出 params，compiled 里仍保留 id", async () => {
    const ctx = await boot();
    try {
        const response = await ctx.call(`/api/workflows/${encodeURIComponent(WORKFLOW)}/llm/preview`, {
            method: "POST",
            body: JSON.stringify({ prompt: "一只猫", model: "mock-llm" }),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()) as {
            compiled: { params: Record<string, unknown> };
            paramsByDisplayName: Record<string, unknown>;
        };
        assert.equal(body.compiled.params.seed, 42, "执行链路用的 compiled.params 不能改 key");
        assert.equal(body.paramsByDisplayName["种子"], 42);
        assert.equal(body.paramsByDisplayName["步数"], 8);
        assert.equal("seed" in body.paramsByDisplayName, false, "展示层不应出现字段 id");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});
