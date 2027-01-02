import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { buildOmniIndexPrompt, clearCompileCache, clipCompileInput, compilePrompt, compileSystemOf, diagnoseOmniIndex, extractJson, fallbackOmniTriggers, literalTriggerHits, matchOmniWorkflow, nodeSummary, normalizeRefHeadings, normalizeRouteConfidence, resolveMaxInputChars, sanitizeParams, softTriggerHits, stripLoraTriggers } from "./llm.js";
import { DEFAULT_ANALYZE_PROMPT, DEFAULT_INDEX_PROMPT, DEFAULT_ROUTE_PROMPT, fillOmniPrompt } from "./omni-prompts.js";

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
    createModel(engine, {name:WORKFLOW,workflows:[WORKFLOW]});
    return { root, engine, server, upstream, call };
}

test("compileSystemOf：ref2va 走官方六段 system，普通解析不受影响", () => {
    const plain = compileSystemOf({ enabled: true });
    const ref = compileSystemOf({ enabled: true, promptFormat: "ref2va" });
    assert.notEqual(plain, ref);
    const headings = ["subject_definitions:", "summary:", "retention_analysis:", "detailed_description:", "overall_soundscape:", "non_diegetic_music:"];
    for (const h of headings) {
        assert.ok(ref.includes(h), `缺少 Ref2VA 段：${h}`);
        assert.ok(!plain.includes(h), `普通 system 不应含 Ref2VA 段：${h}`);
    }
    assert.ok(ref.includes("fully_preserved") && ref.includes("attribute_transfer") && ref.includes("fully_copy"));
    assert.ok(ref.includes("<d>[Language]") && ref.includes("350-500"));
    assert.ok(ref.indexOf("subject_definitions:") < ref.indexOf("summary:") && ref.indexOf("summary:") < ref.indexOf("retention_analysis:"));
});

test("compileSystemOf：默认编译器不再压 300 字，保留用户全部显式要求", () => {
    const sys = compileSystemOf({ enabled: true });
    assert.ok(!sys.includes("300 字"), "默认 system 不应再写死 300 字上限");
    assert.ok(sys.includes("不要为了速度压缩、概括或删减"), "默认 system 必须明确保留细节");
    assert.ok(sys.includes("全部显式要求"));
});

test("compileSystemOf：t2va/i2va/fl2va/l2va 各走官方三段式与自己的对齐指令", () => {
    const modes = ["t2va", "i2va", "fl2va", "l2va"] as const;
    for (const mode of modes) {
        const sys = compileSystemOf({ enabled: true, promptFormat: mode });
        assert.ok(sys.includes("integrated_multimodal_description:"), `${mode} 缺主字段`);
        assert.ok(sys.includes("overall_soundscape:") && sys.includes("non_diegetic_music:"), `${mode} 缺音频字段`);
        assert.ok(!sys.includes("subject_definitions:"), `${mode} 不应套 Ref2VA 六段`);
        assert.ok(sys.includes(mode.toUpperCase()), `${mode} system 未标明模式`);
    }
    const t2va = compileSystemOf({ enabled: true, promptFormat: "t2va" });
    assert.ok(!t2va.includes("For the target video, at 0.00 seconds"), "T2VA 没有对齐指令行");
    assert.ok(t2va.includes("直接从 integrated_multimodal_description: 开始"));
    assert.ok(compileSystemOf({ enabled: true, promptFormat: "i2va" }).includes("严禁把规则文字"));
    assert.ok(compileSystemOf({ enabled: true, promptFormat: "i2va" }).includes("For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced."));
    assert.ok(compileSystemOf({ enabled: true, promptFormat: "fl2va" }).includes("Picture 2 (from Shot N) aligns with the S.SS-second mark"));
    assert.ok(compileSystemOf({ enabled: true, promptFormat: "l2va" }).includes("<Picture 1> (from [Shot N]) aligns with the S.SS-second mark"));
});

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


test("全能模型：兜底触发词与全量索引提示词不含未勾选工作流", () => {
    const triggers = fallbackOmniTriggers({
        name: "custom/2.1 扩图.json",
        title: "扩图",
        description: "给图片补边扩画幅",
        fields: ["prompt", "aspect_ratio"],
    });
    assert.ok(triggers.includes("扩图"), `触发词应含标题词：${triggers}`);
    assert.ok(triggers.some((item) => item.includes("补边")), `应从描述补用途词：${triggers}`);
    assert.ok(triggers.length <= 5, "兜底触发词最多 5 个");

    const prompt = buildOmniIndexPrompt([
        { workflow: "custom/2.1 扩图.json", triggers: ["扩图", "补边"], enabled: true },
        { workflow: "custom/四视图.json", triggers: ["四视图"], enabled: false },
        { workflow: "custom/姿态.json", triggers: [], enabled: true },
    ], "全能模型");
    assert.ok(prompt.includes("扩图/补边 → 2.1 扩图"), prompt);
    assert.equal(prompt.includes("四视图"), false, "未勾选工作流不应进索引提示词");
    assert.ok(prompt.includes("全能模型"), "用户补充要求要带进索引提示词");
});


test("全能模型路由：system 提示词不再注入「按触发词匹配」的索引表", async () => {
    const ctx = await boot();
    try {
        const SENTINEL = "索引表注入哨兵_按触发词匹配工作流";
        // 候选必须能通过媒体能力校验（工作流真实存在），否则会在打路由模型前被过滤掉。
        const second = "pipe2.json";
        fs.writeFileSync(path.join(ctx.root, "workflows", second), JSON.stringify(GRAPH));
        await ctx.call(`/api/workflows/${encodeURIComponent(second)}/config`, {
            method: "PUT",
            body: JSON.stringify({ ...CONFIG, title: "图生四视图", outputNodes: ["9"] }),
        });
        const resp = await ctx.call("/api/models/omni/route-preview", {
            method: "POST",
            body: JSON.stringify({
                prompt: "生成资产图",
                scenario: "text",
                indexPrompt: `${SENTINEL}\n画一张图 → 2.1文生图`,
                candidates: [
                    { workflow: WORKFLOW, triggers: ["画一张图"], enabled: true },
                    { workflow: second, triggers: ["生成角色四视图"], enabled: true },
                ],
            }),
        });
        assert.equal(resp.status, 200, await resp.text());
        const routeCall = ctx.upstream.calls.find((c) => c.system.includes("候选工作流") || c.system.includes("路由器"));
        assert.ok(routeCall, "应发出一次路由 LLM 请求");
        assert.equal(routeCall!.system.includes(SENTINEL), false, "索引表不得注入路由 system 提示词");
        assert.ok(routeCall!.system.includes("不要只做字符串匹配"), "核心的意图匹配规则必须保留");
        assert.ok(routeCall!.system.includes("confidence"), "路由必须索取置信度，低置信度不换流");
        assert.ok(routeCall!.system.includes(WORKFLOW), "候选清单仍要注入");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("全能模型思考等级：逐模型覆盖全局，路由与解析请求都按所设等级发出", async () => {
    const ctx = await boot();
    try {
        const candidates = [{ workflow: WORKFLOW, triggers: ["画一张图"], enabled: true }];
        const routeWith = async (reasoningEffort?: string) => {
            const resp = await ctx.call("/api/models/omni/route-preview", {
                method: "POST",
                body: JSON.stringify({
                    prompt: "画一张图", scenario: "text", candidates,
                    ...(reasoningEffort ? { reasoningEffort } : {}),
                }),
            });
            const text = await resp.text();
            assert.equal(resp.status, 200, text);
            return ctx.upstream.calls.at(-1)!.body;
        };

        // 不传：路由请求默认关闭思考。旧行为是跟随全局（实测全局 high + 500 token 会把预算烧在
        // reasoning 上、正文被截断成半截 JSON，报「JSON 不完整」），路由只需要三个字段的 JSON。
        assert.equal((await routeWith()).reasoning_effort, "none");

        // 逐模型指定 low / off：分别发等级值和关闭写法
        assert.equal((await routeWith("low")).reasoning_effort, "low");
        assert.equal((await routeWith("off")).reasoning_effort, "none");

        // 一键分析同样吃这个逐模型思考等级
        const resp = await ctx.call("/api/models/omni/analyze", {
            method: "POST",
            body: JSON.stringify({ workflows: [], reasoningEffort: "high" }),
        });
        const text = await resp.text();
        assert.equal(resp.status, 200, text);
        assert.equal(ctx.upstream.calls.at(-1)!.body.reasoning_effort, "high");
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("选路置信度归一化：缺省/认不出按 low（不允许换流）", () => {
    assert.equal(normalizeRouteConfidence("high"), "high");
    assert.equal(normalizeRouteConfidence(" HIGH "), "high");
    assert.equal(normalizeRouteConfidence("medium"), "medium");
    assert.equal(normalizeRouteConfidence("low"), "low");
    assert.equal(normalizeRouteConfidence(0.9), "high");
    assert.equal(normalizeRouteConfidence(0.6), "medium");
    assert.equal(normalizeRouteConfidence(0.2), "low");
    assert.equal(normalizeRouteConfidence(undefined), "low");
    assert.equal(normalizeRouteConfidence(""), "low");
    assert.equal(normalizeRouteConfidence("拿不准"), "low");
});

test("全能模型路由：LLM 返回触发词/短名时归一化匹配到候选", () => {
    const cands = [
        { workflow: "MiniMax_H3_T2I.json", triggers: ["MiniMax H3"], enabled: true },
        { workflow: "custom/强强联合！MJ风格3.0版本！(1).json", triggers: ["MOSS MJ"], enabled: true },
        { workflow: "custom/p-h3-image_edit_INT8.json", triggers: ["p-h3编辑"], enabled: true },
    ];
    assert.equal(matchOmniWorkflow("MiniMax H3", cands)?.workflow, "MiniMax_H3_T2I.json");
    assert.equal(matchOmniWorkflow("MiniMax_H3_T2I", cands)?.workflow, "MiniMax_H3_T2I.json");
    assert.equal(matchOmniWorkflow("MOSS MJ", cands)?.workflow, "custom/强强联合！MJ风格3.0版本！(1).json");
    assert.equal(matchOmniWorkflow("p-h3编辑", cands)?.workflow, "custom/p-h3-image_edit_INT8.json");
    assert.equal(matchOmniWorkflow("完全不存在的流", cands), undefined);
});

test("全能模型索引提示词带生活化触发词与需图张数", () => {
    const out = buildOmniIndexPrompt([
        { workflow: "custom/姿态图生成.json", triggers: ["提取人物姿势", "姿态提取"], enabled: true, minImages: 1 },
        { workflow: "custom/redzimage文生图.json", triggers: ["画一张写实照片", "redzimage"], enabled: true, minImages: 0 },
        { workflow: "custom/禁用流.json", triggers: ["不该出现"], enabled: false },
    ]);
    assert.ok(out.includes("提取人物姿势"), "含生活化说法");
    assert.ok(out.includes("需图1"), "含需图张数标注");
    assert.ok(out.includes("需图0"), "纯文生也标注 0 张");
    assert.ok(!out.includes("不该出现"), "禁用的流不进索引");
});

test("全能模型兜底触发词：不把字段名/乱码/技术词当用户触发词", () => {
    const first = fallbackOmniTriggers({
        name: "custom/Z-Image ���c.json",
        title: "Z-Image 文生图",
        description: "根据 Text 提示词生成图片，含 随机种子、步数、CFG、宽度 等参数",
        fields: ["prompt", "seed", "steps", "cfg", "width"],
    });
    const banned = new Set(["text", "image", "prompt", "随机种子", "步数", "cfg", "宽度", "根据", "等参数", "提示词生成图片", "???c"]);
    assert.ok(first.length > 0);
    assert.equal(first.some((item) => banned.has(item.toLowerCase())), false, `不应出现技术字段名：${first}`);
    assert.equal(first.some((item) => item.includes("�")), false, `不应出现乱码：${first}`);
    assert.ok(first.some((item) => item.includes("文生图")), `应保留标题里的用途词：${first}`);

    const second = fallbackOmniTriggers({
        name: "custom/ViggleRemake-画布版.json",
        title: "Viggle Remake 人物替换（画布版）",
        description: "单人版人物替换",
        fields: ["Aiden", "Image"],
    });
    assert.ok(second.includes("人物替换"), `应保留用户会说的话：${second}`);
    assert.equal(second.includes("画布版"), false, `版本后缀不该是触发词：${second}`);
    assert.equal(second.some((item) => item.toLowerCase() === "image"), false);
    assert.equal(second.includes("单人版人物替换"), false, `版本前缀不该是触发词：${second}`);
});

test("字段分析节点清单带标题和输出去向，Primitive 常量不再只剩类名", () => {
    // 复刻 BUNNY_DanceFlow 的关键结构：Primitive 常量节点 → H3 生成器具名输入。
    const workflow = {
        nodes: [
            { id: 10020, type: "PrimitiveFloat", title: "03 | Shared output MP / 统一输出MP", widgets_values: [1.1], inputs: [{ name: "value", widget: {} }], outputs: [{ links: [456] }] },
            { id: 70100, type: "PrimitiveBoolean", widgets_values: [true], inputs: [{ name: "value", widget: {} }], outputs: [{ links: [459] }] },
            { id: 74042, type: "H3Generator", widgets_values: [], inputs: [
                { name: "prompt" }, { name: "output_MP" }, { name: "original_audio" },
            ] },
        ],
        // link: [id, origin, originSlot, target, targetSlot, type]
        links: [[456, 10020, 0, 74042, 1, "FLOAT"], [459, 70100, 0, 74042, 2, "BOOLEAN"]],
    };
    const lines = nodeSummary(workflow);
    const floatLine = lines.find((line) => line.startsWith("10020"))!;
    const boolLine = lines.find((line) => line.startsWith("70100"))!;
    assert.ok(floatLine.includes("标题=03 | Shared output MP / 统一输出MP"), floatLine);
    assert.ok(floatLine.includes("→74042.output_MP"), floatLine);
    assert.ok(boolLine.includes("→74042.original_audio"), boolLine);
    // 目标节点本身不该被误标去向
    const genLine = lines.find((line) => line.startsWith("74042"))!;
    assert.equal(genLine.includes("→"), false, genLine);
});

test("字段分析节点清单：文本节点经 SetNode 广播正向提示词时带出两跳语义", () => {
    const workflow = {
        nodes: [
            { id: 817, type: "JjkText", widgets_values: ["1. Style and mood, cinematic portrait..."], inputs: [{ name: "text", widget: {} }], outputs: [{ links: [1] }] },
            { id: 818, type: "StringFunction|pysssss", widgets_values: ["append"], inputs: [], outputs: [{ links: [2] }] },
            { id: 715, type: "SetNode", widgets_values: ["Main_Positive_Prompt_Text"], inputs: [], outputs: [] },
        ],
        links: [[1, 817, 0, 818, 0, "STRING"], [2, 818, 0, 715, 0, "*"]],
    };
    const lines = nodeSummary(workflow);
    const textLine = lines.find((line) => line.startsWith("817"))!;
    assert.ok(textLine.includes("→818."), textLine);
    assert.ok(textLine.includes("Main_Positive_Prompt_Text"), `应带出两跳 SetNode 语义：${textLine}`);
});

test("literalTriggerHits 字面命中：大小写不敏感、多命中返回多个、空触发词不计", () => {
    const cands = [
    { workflow: "Z-Image.json", triggers: ["Z-Image文生图", "文字生成一张图"], enabled: true },
    { workflow: "seevr图像放大.json", triggers: ["seevr放大", "图像超分放大"], enabled: true },
    { workflow: "空词.json", triggers: ["", "   "], enabled: true },
    { workflow: "未勾选.json", triggers: ["Z-Image文生图"], enabled: false },
    ] as any[];
    const hits = literalTriggerHits("用 Z-IMAGE文生图 出一张", cands);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].candidate.workflow, "Z-Image.json");
    assert.deepEqual(hits[0].triggers, ["Z-Image文生图"]);
    const multi = literalTriggerHits("先把 seevr放大 做完再 Z-Image文生图", cands);
    assert.equal(multi.length, 2);
    assert.deepEqual(literalTriggerHits("随便聊聊", cands), []);
    assert.deepEqual(literalTriggerHits("Z-Image文生图", []), []);
});

test("literalTriggerHits 归一化命中：空格/括号/全半角不再漏命中，并按命中强度排序", () => {
    const cands = [
        { workflow: "四视图.json", triggers: ["四视图", "角色四视图设定"], enabled: true },
        { workflow: "扩图.json", triggers: ["扩图"], enabled: true },
    ] as any[];
    const spaced = literalTriggerHits("帮我做一张 四 视图（设定）", cands);
    assert.equal(spaced.length, 1, "多一个空格和括号也算命中");
    assert.equal(spaced[0].candidate.workflow, "四视图.json");
    const both = literalTriggerHits("先扩图，再出角色四视图设定", cands);
    assert.equal(both.length, 2);
    assert.equal(both[0].candidate.workflow, "四视图.json", "命中词更长、更具体的排前面");
    assert.ok(both[0].score > both[1].score);
    assert.deepEqual(literalTriggerHits("　", cands), [], "纯空白不算命中");
});

test("diagnoseOmniIndex：报出无触发词候选、默认不在候选、重复触发词、失效工作流与残留索引", () => {
    const candidates = [
        { workflow: "A.json", triggers: ["四视图", "角色设定图"], enabled: true },
        { workflow: "B.json", triggers: ["四视图"], enabled: true },
        { workflow: "C.json", triggers: [], enabled: true },
        { workflow: "D.json", triggers: ["改图"], enabled: true },
    ] as any[];
    const diagnosis = diagnoseOmniIndex({
        candidates,
        defaultByScenario: { text: "A.json", single: "Z.json" },
        indexPrompt: "触发词 → A\n触发词 → 已删除的流",
        existingWorkflows: ["A.json", "B.json", "D.json"],
        summaries: [{ name: "C.json", title: "角色资产图", description: "生成角色三视图设定板" }],
    });
    const codes = diagnosis.issues.map((item) => item.code);
    assert.ok(codes.includes("untrigged_candidate"), "无触发词候选要报出来");
    assert.ok(codes.includes("duplicate_trigger"), "重复触发词要报出来");
    assert.ok(codes.includes("default_not_enabled"), "默认不在候选要报错");
    assert.ok(codes.includes("generic_trigger"), "过泛触发词要提示");
    assert.ok(codes.includes("stale_index_prompt"), "索引提示词残留要提示");
    assert.ok(codes.includes("missing_workflow"), "候选工作流已不存在要报错");
    assert.equal(diagnosis.stats.untrigged, 1);
    assert.deepEqual(diagnosis.stats.duplicateTriggers, 1);
    assert.ok((diagnosis.suggestedTriggers["C.json"] ?? []).length, "无触发词候选要按标题描述给出补齐建议");
    assert.ok(diagnosis.score < 100);
    // 健康配置不报 error：全部有触发词、默认都在已勾选的候选里
    const clean = diagnoseOmniIndex({
        candidates: [
            { workflow: "A.json", triggers: ["四视图"], enabled: true },
            { workflow: "B.json", triggers: ["扩图"], enabled: true },
        ] as any[],
        defaultByScenario: { text: "A.json", single: "B.json", multi: "B.json" },
        existingWorkflows: ["A.json", "B.json"],
    });
    assert.equal(clean.issues.filter((item) => item.level === "error").length, 0);
    assert.equal(clean.stats.untrigged, 0);
});

test("softTriggerHits 弱命中：中间插语气词也能命中，短词与无关描述不误命中", () => {
    const cands = [
        { workflow: "2.1 扩图.json", triggers: ["照片补边扩图", "画面不够宽帮我补"], enabled: true },
        { workflow: "放大.json", triggers: ["把这张图放大"], enabled: true },
        { workflow: "四视图.json", triggers: ["生成角色四视图"], enabled: true },
    ] as any[];
    const hits = softTriggerHits("这张照片帮我补边扩图（左右）", cands);
    assert.equal(hits.length, 1, "插入「帮我」后整串包含失败，但字符覆盖能救回来");
    assert.equal(hits[0].candidate.workflow, "2.1 扩图.json");
    // 无关描述：字符不全，不许乱命中（弱命中放宽了顺序，但不能放宽到什么都算）
    assert.deepEqual(softTriggerHits("古装青年男子猎人肖像，深褐粗布短打，写实电影感", cands), []);
    // 只带了触发词的一半字符：不命中（覆盖率不是 100%）
    assert.deepEqual(softTriggerHits("把这张图放大一点", cands.filter((c) => c.workflow === "四视图.json")), []);
});

test("路由模板：{{RULE}} 注入模型专属判定规则，未配置时不留占位符", () => {
    const withRule = fillOmniPrompt(DEFAULT_ROUTE_PROMPT, {
        CANDIDATES: "- A｜触发词：x",
        SCENARIO: "text",
        RULE: "【本模型专属判定规则（优先级最高，先按它判）】\n有明显武打动作→武戏",
    });
    assert.ok(withRule.includes("有明显武打动作→武戏"), "规则文本要进 system");
    assert.ok(!withRule.includes("{{RULE}}"), "占位符必须被替换");
    const without = fillOmniPrompt(DEFAULT_ROUTE_PROMPT, { CANDIDATES: "- A", SCENARIO: "text" });
    assert.ok(!without.includes("{{"), "没配规则时不许残留任何 {{...}}");
});

test("解析输入上限：默认 60000 字符，越界钳到 2000~200000", () => {
    assert.equal(resolveMaxInputChars(undefined), 60_000);
    assert.equal(resolveMaxInputChars(""), 60_000);
    assert.equal(resolveMaxInputChars("80000"), 80_000);
    assert.equal(resolveMaxInputChars(1_000), 2_000, "低于下界按 2000");
    assert.equal(resolveMaxInputChars(999_999), 200_000, "高于上界按 200000");
    assert.equal(resolveMaxInputChars("abc"), 60_000, "非数字回默认");
    const clipped = clipCompileInput("甲".repeat(70_000));
    assert.equal(clipped.truncated, true);
    assert.equal(clipped.text.length, 60_000);
    assert.equal(clipped.chars, 70_000);
    const exact = clipCompileInput("乙".repeat(60_000));
    assert.equal(exact.truncated, false, "恰好等于上限不算截断");
});

test("段落标题归位：模型输出的前导空格/加粗标题还原成裸标题", () => {
    const raw = " subject_definitions:\n正文\n\n**detailed_description:**\n镜头正文";
    const fixed = normalizeRefHeadings(raw);
    assert.equal(fixed.split("\n")[0], "subject_definitions:");
    assert.ok(fixed.includes("\ndetailed_description:"), fixed);
    assert.equal(normalizeRefHeadings("Summary: this stays"), "Summary: this stays", "非官方标题不动");
});

test("长提示词整段进上游：2000 字符之后的正文不能被丢掉", async () => {
    const ctx = await boot();
    try {
        clearCompileCache();
        const config = ctx.engine.workflows.getConfig(WORKFLOW);
        assert.ok(config, "测试夹具工作流配置必须存在");
        const llm = { enabled: true, model: "mock-llm" };
        // 模拟一条已成稿的六段式正文：开头 9000 字符都是引用定义，真正的分镜在很后面
        const body = `subject_definitions:\n${"引用定义。".repeat(1_800)}`;
        const tail = "\n[Shot 6] 00:14.500 TAIL_SENTINEL 末镜动作";
        const long = body + tail;
        assert.ok(long.length > 9_000, `夹具要够长，实际 ${long.length}`);
        const result = await compilePrompt(ctx.engine, { config, llm, prompt: long, workflow: WORKFLOW });
        assert.ok(!result.notes.includes("超过解析上限"), `默认上限内不该报截断：${result.notes}`);
        const user = ctx.upstream.calls.at(-1)?.user ?? "";
        assert.ok(user.includes("TAIL_SENTINEL"), `第 9000 字符之后的正文必须送到上游，实际 user 长度 ${user.length}`);
    } finally {
        clearCompileCache();
        ctx.server.close();
        await ctx.upstream.close();
    }
});





test("LLM dropdowns accept legacy strings and preserve numeric and literal-comma choices", async () => {
    const ctx = await boot();
    try {
        const config = ctx.engine.workflows.getConfig(WORKFLOW);
        assert.ok(config);
        const dropdown = (id: string, options: unknown) => ({
            id, node: "5", input: id, type: "dropdown" as const,
            options: options as NonNullable<typeof config>["fields"][number]["options"],
        });
        const fields = [
            dropdown("legacy", "fast, slow"),
            dropdown("numeric", [0, 2]),
            dropdown("filename", [0, "a,b.safetensors"]),
            dropdown("broken", { length: 1 }),
            dropdown("distinct", [0, "0"]),
        ];
        assert.deepEqual(sanitizeParams(fields, {
            legacy: "FAST", numeric: "0", filename: "A,B.SAFETENSORS", broken: "manual", distinct: "0",
        }), { legacy: "fast", numeric: 0, filename: "a,b.safetensors", broken: "manual", distinct: "0" });
        assert.deepEqual(sanitizeParams(fields, { filename: "a", numeric: "bad" }), {});
        const result = await compilePrompt(ctx.engine, {
            config: { ...config, fields }, llm: { enabled: true, model: "mock-llm" }, prompt: "一只猫", noCache: true,
        });
        assert.ok(result.llm);
        assert.equal(result.llm.error, undefined);
        const prompt = ctx.upstream.calls.at(-1)?.user;
        assert.ok(prompt?.includes('options=["fast","slow"]'));
        assert.ok(prompt?.includes('options=[0,2]'));
        assert.ok(prompt?.includes('options=[0,"a,b.safetensors"]'));
    } finally {
        ctx.server.close();
        await ctx.upstream.close();
    }
});

test("工作流显式清除文字模型后，后续解析跟随当前全局默认而非固定旧模型", async t => {
    const ctx = await boot();
    t.after(async () => {
        ctx.engine.close();
        ctx.server.closeAllConnections();
        await new Promise<void>(resolve => ctx.server.close(() => resolve()));
        await ctx.upstream.close();
        fs.rmSync(ctx.root, { recursive: true, force: true });
    });
    const put = async (url: string, payload: unknown) => {
        const res = await ctx.call(url, { method: "PUT", body: JSON.stringify(payload) });
        assert.equal(res.status, 200, await res.clone().text());
        return res.json();
    };
    const channel = await ctx.call("/api/text-channels", {
        method: "POST", body: JSON.stringify({ name: "第二渠道", baseUrl: ctx.upstream.url, apiKey: "fake", models: ["other-llm"] }),
    });
    assert.equal(channel.status, 201);
    const url = `/api/workflows/${encodeURIComponent(WORKFLOW)}/llm`;
    await put(url, { enabled: true, model: "mock-llm", instructions: "保留" });
    await put("/api/llm", { defaultModel: "第二渠道::other-llm" });
    const preview = async (model: string) => {
        const res = await ctx.call(url + "/preview", { method: "POST", body: JSON.stringify({ prompt: "默认模型回归" }) });
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(ctx.upstream.calls.at(-1)?.body.model, model);
    };
    await preview("mock-llm");
    const cleared = await put(url, { model: "" });
    assert.equal(cleared.llm.model, undefined);
    assert.equal(cleared.llm.instructions, "保留");
    assert.equal(cleared.llm.enabled, true);
    await preview("other-llm");
    await put("/api/llm", { defaultModel: "mock-llm" });
    await preview("mock-llm");
    assert.equal((await ctx.engine.workflows.get(WORKFLOW)).config.llm?.model, undefined);
});
