/**
 * LLM 前置解析：生成前把用户的自然语言提示词编译成「优化后的提示词 + 工作流字段值」。
 *
 * 设计约束（用户明确要求「要快、输出标准 JSON、直接可用」）：
 *  - 非流式、temperature 低、max_tokens 限死，默认 12s 超时；
 *  - 强制 `response_format: json_object`，并要求只输出 JSON；解析仍做兜底（剥 ``` 代码块 / 取第一个花括号对象）；
 *  - 任何失败（没配模型、上游报错、JSON 坏）都只是「不优化」，绝不阻塞生成；
 *  - 同一个（模型 + 提示词 + 字段签名）在进程内缓存，重复点发送不会重复烧钱。
 *
 * 上游复用「文字模型渠道」（text.channels），不新增凭据体系。
 */
import crypto from "node:crypto";

import type { Engine } from "./engine.js";
import type { WorkflowConfig, WorkflowField, WorkflowLlmConfig } from "../contracts.js";
import { STANDARD_ROLES } from "../workflows/standard-fields.js";
import { resolveTextModel, forwardChat, textModelViews, applyReasoningEffort, normalizeEffort } from "./text-channels.js";
import { isLoraStrengthField, LORA_DEFAULT_STRENGTH, stripLoraTriggers } from "../workflows/lora-fields.js";
import { DEFAULT_ANALYZE_PROMPT, DEFAULT_INDEX_PROMPT, DEFAULT_ROUTE_PROMPT, fillOmniPrompt } from "./omni-prompts.js";
import { workflowImageInputs } from "../workflows/image-input-capability.js";
import type { OmniCandidate, InputScenario } from "../models/registry.js";

/**
 * 工作流最少需要的参考图张数（从图本身算，不用读取用户配置）：
 * 数能从输出reachable 的 LoadImage / 图片输入节点里必填的那些。
 * 这里用更稳的口径：config.fields 里 type=image 且 required 的字段数，
 * 配合 workflowImageInputs 的 counts 取最小可用值。
 */
export function minRequiredImages(
    workflow: Record<string, unknown>,
    fields: Array<{ id?: string; name?: string; input?: string; node?: string; type?: string; required?: boolean }> = [],
): number {
    try {
        const asFields = fields.map((f) => ({
            id: String(f.id ?? f.name ?? f.input ?? ""),
            name: String(f.name ?? f.id ?? ""),
            input: String(f.input ?? "image"),
            node: String(f.node ?? ""),
            type: String(f.type ?? ""),
            required: f.required,
        }));
        const cap = workflowImageInputs(workflow, asFields as never);
        // counts 是「可合法执行的张数」升序数组；最小可用值即最少需要的张数。
        // 无图片槽时 counts=[0] → 0 张（纯文生）。
        const min = cap.counts.length ? Math.min(...cap.counts) : 0;
        // 各司其职的【双槽】流：2 个不同图片节点各管一个用途（如终极资产图：头部+全身），
        // 结构校验允许缺图（counts=[0,1,2] 都合法），但业务上必须给满 2 张。
        // 仅对恰好 2 槽且 2 个不同节点特判；多槽(≥3)流是「可选批量参考图」，仍用 min。
        const slotCount = cap.fields.length;
        const distinctNodes = new Set(cap.fields.map((f) => (f as { node?: string }).node ?? "")).size;
        if (slotCount === 2 && distinctNodes === 2 && min < 2) return 2;
        return Number.isFinite(min) ? min : 0;
    } catch {
        return 0;
    }
}

// 测试与调用方从 llm 侧拿同一套语义（实现在 workflows/lora-fields，执行器也要用）
export { stripLoraTriggers };

export type LlmSettings = {
    /** 不指定模型时用哪个（`模型名` 或 `渠道名::模型名`） */
    defaultModel: string;
    timeoutMs: number;
    /** 提示词解析专用的思考等级（off/minimal/low/medium/high）；空=跟随渠道默认。只作用于 compilePrompt/字段分析，不改渠道、不影响下游请求。 */
    reasoningEffort: string;
    /** 全能模型内置提示词模板覆盖：空=用 omni-prompts.ts 的默认模板。界面可编辑。 */
    omniAnalyzePrompt?: string;
    omniIndexPrompt?: string;
    omniRoutePrompt?: string;
};

export type LlmCall = {
    model: string;
    channel: string;
    ms: number;
    cached: boolean;
    raw: string;
};

export type PromptCompileResult = {
    /** 优化后的提示词；没拿到就用原样 */
    prompt: string;
    /** 只包含工作流真实存在的字段（已按类型/选项校验） */
    params: Record<string, unknown>;
    notes: string;
    llm: (LlmCall & { error?: string }) | null;
};

export type FieldSuggestion = WorkflowField & { reason?: string };
export type FieldAnalyzeResult = {
    fields: FieldSuggestion[];
    llm: (LlmCall & { error?: string }) | null;
};

const SETTINGS_KEY = "llm.settings";
const CACHE_LIMIT = 128;
const cache = new Map<string, { value: PromptCompileResult; at: number }>();
/** 同一签名的并发请求只打一次上游（singleflight），避免重复计费/限流。 */
const inFlight = new Map<string, Promise<PromptCompileResult>>();

const FIELD_TYPES = new Set(["text", "number", "slider", "boolean", "dropdown", "image", "audio", "video"]);

export function readLlmSettings(engine: Engine): LlmSettings {
    const raw = engine.settings.get(SETTINGS_KEY) as { defaultModel?: unknown; timeoutMs?: unknown; reasoningEffort?: unknown; omniAnalyzePrompt?: unknown; omniIndexPrompt?: unknown; omniRoutePrompt?: unknown } | null;
    const first = textModelViews(engine)[0]?.id ?? "";
    const str = (v: unknown) => typeof v === "string" ? v : undefined;
    return {
        defaultModel: typeof raw?.defaultModel === "string" ? raw.defaultModel : first,
        timeoutMs: Number.isFinite(raw?.timeoutMs) ? Math.max(2_000, Math.min(Number(raw?.timeoutMs), 120_000)) : 12_000,
        reasoningEffort: normalizeEffort(raw?.reasoningEffort),
        ...(str(raw?.omniAnalyzePrompt) ? { omniAnalyzePrompt: str(raw!.omniAnalyzePrompt) } : {}),
        ...(str(raw?.omniIndexPrompt) ? { omniIndexPrompt: str(raw!.omniIndexPrompt) } : {}),
        ...(str(raw?.omniRoutePrompt) ? { omniRoutePrompt: str(raw!.omniRoutePrompt) } : {}),
    };
}

export function writeLlmSettings(engine: Engine, patch: { defaultModel?: string; timeoutMs?: number; reasoningEffort?: string; omniAnalyzePrompt?: string | null; omniIndexPrompt?: string | null; omniRoutePrompt?: string | null }): LlmSettings {
    const current = readLlmSettings(engine);
    const next: LlmSettings = {
        defaultModel: patch.defaultModel ?? current.defaultModel,
        timeoutMs: patch.timeoutMs === undefined ? current.timeoutMs : Math.max(2_000, Math.min(Number(patch.timeoutMs) || 12_000, 120_000)),
        reasoningEffort: patch.reasoningEffort === undefined ? current.reasoningEffort : normalizeEffort(patch.reasoningEffort),
    };
    // null = 清空覆盖（回到内置默认）；undefined = 不动；字符串 = 存覆盖。
    for (const key of ["omniAnalyzePrompt", "omniIndexPrompt", "omniRoutePrompt"] as const) {
        const value = patch[key];
        if (value === undefined) {
            if (current[key]) next[key] = current[key];
        } else if (value !== null && value.trim()) {
            next[key] = value;
        }
    }
    engine.settings.set(SETTINGS_KEY, next);
    return next;
}

/** 工作流自己的 LLM 配置优先，其次全局默认。 */
export function workflowLlmOf(engine: Engine, config: WorkflowConfig | null | undefined): WorkflowLlmConfig {
    const own = config?.llm ?? null;
    const settings = readLlmSettings(engine);
    return {
        enabled: Boolean(own?.enabled),
        model: own?.model || settings.defaultModel || undefined,
        instructions: own?.instructions ?? undefined,
        timeoutMs: own?.timeoutMs ?? settings.timeoutMs,
        maxOutputTokens: own?.maxOutputTokens ?? 900,
        reasoningEffort: own?.reasoningEffort !== undefined ? normalizeEffort(own.reasoningEffort) : settings.reasoningEffort,
    };
}

/* ------------------------------------------------------------------ JSON */

/** LLM 很爱夹带 ```json 或解释文字；这里只把第一个完整对象抠出来。 */
export function extractJson(text: string): unknown {
    const trimmed = text.trim();
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    try {
        return JSON.parse(candidate);
    } catch {
        const start = candidate.indexOf("{");
        if (start < 0) throw new Error("输出里没有 JSON 对象");
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let index = start; index < candidate.length; index += 1) {
            const ch = candidate[index];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === "\\") escaped = true;
                else if (ch === "\"") inString = false;
                continue;
            }
            if (ch === "\"") { inString = true; continue; }
            if (ch === "{") depth += 1;
            else if (ch === "}") {
                depth -= 1;
                if (depth === 0) {
                    return JSON.parse(candidate.slice(start, index + 1));
                }
            }
        }
        throw new Error("JSON 不完整");
    }
}

async function chatJson(engine: Engine, options: {
    modelRef: string;
    system: string;
    user: string;
    timeoutMs: number;
    maxOutputTokens: number;
    /** 解析专用的思考等级；空字符串=回退渠道默认。只作用于这条解析请求。 */
    reasoningEffort?: string;
}): Promise<{ json: Record<string, unknown>; call: LlmCall }> {
    const target = resolveTextModel(engine, options.modelRef);
    if (!target) throw new Error(`没有可用的文字模型：${options.modelRef}（先在「文字模型」页接入渠道）`);
    const channel = textModelViews(engine).find((item) => item.channelId === target.channelId);
    const started = Date.now();
    // resolveTextModel 只回 id/channelId，拿不到 apiKey 的渠道对象；用 channelId 反查
    const channelEntity = (await import("./text-channels.js")).channelById(engine, target.channelId);
    if (!channelEntity) throw new Error("文字模型渠道已被删除");
    // 思考等级优先级：解析专用设置 > 渠道默认。只作用于这条解析请求，
    // 绝不回写渠道配置，因此不影响任何走 /v1/chat/completions 的下游请求。
    const effort = normalizeEffort(options.reasoningEffort) || target.reasoningEffort;
    const response = await forwardChat(channelEntity, applyReasoningEffort({
        model: target.upstreamModel,
        messages: [
            { role: "system", content: options.system },
            { role: "user", content: options.user },
        ],
        temperature: 0.2,
        max_tokens: options.maxOutputTokens,
        stream: false,
        response_format: { type: "json_object" },
    }, effort, channelEntity.reasoningOffStyle), { timeoutMs: options.timeoutMs });
    const text = await response.text();
    const ms = Date.now() - started;
    if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 200)}`);
    let content = "";
    try {
        const parsed = JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown } }> };
        const raw = parsed.choices?.[0]?.message?.content;
        content = typeof raw === "string" ? raw : Array.isArray(raw)
            ? raw.map((part) => String((part as { text?: unknown })?.text ?? "")).join("")
            : "";
    } catch {
        content = text;
    }
    const json = extractJson(content);
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("LLM 返回的不是 JSON 对象");
    return {
        json: json as Record<string, unknown>,
        call: { model: target.id, channel: channel?.channelName ?? "", ms, cached: false, raw: content.slice(0, 4_000) },
    };
}

/* -------------------------------------------------------------- 提示词编译 */

function fieldLine(field: WorkflowField): string {
    const bits = [
        `id=${field.id}`,
        `name=${field.name ?? field.id}`,
        `type=${field.type}`,
        field.role ? `role=${field.role}` : "",
        field.options?.length ? `options=[${field.options.slice(0, 24).join(" | ")}]` : "",
        field.default !== undefined ? `default=${JSON.stringify(field.default).slice(0, 60)}` : "",
        field.min !== undefined && field.max !== undefined ? `range=${field.min}~${field.max}` : "",
        // LoRA 强度：告诉模型这是开关量，提示词里的同名触发词要摘掉
        isLoraStrengthField(field) ? `kind=loraStrength range=0~1 default=${field.default ?? LORA_DEFAULT_STRENGTH}（名字是 LoRA 触发词：用户提到它就把该词从 prompt 里删掉，只调这个强度）` : "",
    ].filter(Boolean);
    return `- ${bits.join(" ")}`;
}

const COMPILE_SYSTEM = `你是提示词编译器，把用户的自然语言请求编译成目标工作流的参数。
只输出一个 JSON 对象，不要 markdown、不要解释、不要多余文字。格式：
{"prompt": "优化后的提示词", "params": {"字段id或字段名": 值}, "notes": "一句话说明改了什么"}
规则：
1. prompt 是可直接送进模型的最终描述：补全主体/动作/风格/光线/镜头等缺失要素，保留用户的语言与意图；不要出现"优化后""根据你的要求"之类的话；控制在 300 字以内（越短越快）。
2. params 里只能用下面列出的字段；值类型必须匹配（number 就写数字，boolean 写 true/false，dropdown 只能取 options 里的值）。不确定就不要填，别编造。
3. 用户已明确给出的参数不要改写。
4. 标了 kind=loraStrength 的字段是 LoRA 强度：值必须落在 0~1（常规 0.6~0.9，默认 0.8），绝不要写 2、7 这种数。
5. 当 kind=loraStrength 字段的名字出现在用户输入里，那是触发词（用来开关这个 LoRA）：把它从 prompt 里删掉，只通过该字段的强度表达，prompt 里不要残留这个名称。
6. 用户明确写出的画幅比例（3:2、16:9、1:1、9:16 等）和分辨率档位（1K/2K/4K、1080p 等）是**参数，不是画面描述**：若可用字段里有 role=aspect_ratio 或名字含 Aspect/比例/画幅的下拉字段，必须按 options 里最接近的项写进 params；若有 megapixels/百万像素、resolution/分辨率档位字段，按 1K≈1、2K≈2、4K≈8（百万像素）或对应档位名写进 params。写进 params 后，把这些比例/档位词从 prompt 里删除（例如"美女，3:2，4k高清"应变成"一位美女，高清细节"）。只有找不到对应字段时才把它们留在 prompt 当风格词。
7. 只输出 JSON。`;

/** 生成前调用：拿到优化提示词 + 字段值。失败就返回原提示词（不抛）。 */
export async function compilePrompt(
    engine: Engine,
    options: {
        config: WorkflowConfig;
        llm: WorkflowLlmConfig;
        prompt: string;
        provided?: Record<string, unknown>;
        /** 跳过缓存（控制台的「试跑」要真实延迟） */
        noCache?: boolean;
        /** 命名空间：不同工作流即使字段集合相同也不能共用编译结果 */
        workflow?: string;
    },
): Promise<PromptCompileResult> {
    const original = options.prompt ?? "";
    const fields = (options.config.fields ?? []).filter((field) => field.type !== "image" && field.type !== "audio" && field.type !== "video");
    if (!options.llm.enabled) return { prompt: original, params: {}, notes: "", llm: null };
    if (!original.trim()) return { prompt: original, params: {}, notes: "", llm: null };
    if (!fields.length) return { prompt: original, params: {}, notes: "", llm: null };

    // 签名必须覆盖一切会改变编译输入的变量：指令/输出上限/完整字段定义/工作流命名空间。
    // 缺任何一项都会在改配置后 10 分钟内继续返回旧结果。
    const signature = crypto.createHash("sha256")
        .update(JSON.stringify([
            options.workflow ?? options.config.title ?? "",
            options.llm.model ?? "",
            options.llm.reasoningEffort ?? "",
            options.llm.instructions ?? "",
            options.llm.maxOutputTokens ?? 600,
            original,
            options.provided ?? {},
            fields.map((field) => fieldLine(field)),
        ]))
        .digest("hex");
    const cachedResult = (value: PromptCompileResult): PromptCompileResult => ({
        ...value,
        llm: value.llm ? { ...value.llm, cached: true, ms: 0 } : null,
    });
    if (!options.noCache) {
        const hit = cache.get(signature);
        if (hit && Date.now() - hit.at < 10 * 60_000) return cachedResult(hit.value);
        const pending = inFlight.get(signature);
        if (pending) return cachedResult(await pending);
    }

    const compute = async (): Promise<PromptCompileResult> => {
    const user = [
        `可用字段：`,
        ...fields.map((field) => fieldLine(field)),
        ``,
        `用户输入：${original.slice(0, 2_000)}`,
        options.provided && Object.keys(options.provided).length ? `用户已指定参数：${JSON.stringify(options.provided).slice(0, 800)}` : "",
        options.llm.instructions ? `额外要求：${options.llm.instructions.slice(0, 500)}` : "",
    ].filter(Boolean).join("\n");

    try {
        const { json, call } = await chatJson(engine, {
            modelRef: options.llm.model ?? "",
            system: COMPILE_SYSTEM,
            user,
            timeoutMs: options.llm.timeoutMs ?? 12_000,
            maxOutputTokens: options.llm.maxOutputTokens ?? 600,
            reasoningEffort: options.llm.reasoningEffort,
        });
        const compiled = typeof json.prompt === "string" && json.prompt.trim() ? json.prompt.trim() : original;
        const stripped = stripLoraTriggers(compiled, fields);
        const prompt = stripped.prompt;
        const params = sanitizeParams(fields, json.params);
        const notes = [
            typeof json.notes === "string" ? json.notes.slice(0, 200) : "",
            stripped.removed.length ? `已把触发词「${stripped.removed.join("、")}」从提示词移到 LoRA 强度` : "",
        ].filter(Boolean).join("；");
        const result: PromptCompileResult = { prompt, params, notes, llm: call };
        cache.set(signature, { value: result, at: Date.now() });
        if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
        return result;
    } catch (error) {
        return {
            prompt: original,
            params: {},
            notes: "",
            llm: { model: options.llm.model ?? "", channel: "", ms: 0, cached: false, raw: "", error: (error as Error).message },
        };
    }
    };
    const pending = compute();
    if (!options.noCache) inFlight.set(signature, pending);
    try {
        return await pending;
    } finally {
        if (!options.noCache) inFlight.delete(signature);
    }
}

/** 只留真实字段 + 类型/选项合法 + 值真的变了。 */
export function sanitizeParams(fields: WorkflowField[], raw: unknown): Record<string, unknown> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const field = fields.find((item) => item.id === key)
            ?? fields.find((item) => String(item.name ?? "").trim().toLowerCase() === key.trim().toLowerCase())
            ?? fields.find((item) => String(item.input ?? "").trim().toLowerCase() === key.trim().toLowerCase());
        if (!field) continue;
        if (value === null || value === undefined || value === "") continue;
        if (field.type === "number" || field.type === "slider") {
            const numeric = Number(value);
            if (!Number.isFinite(numeric)) continue;
            // LoRA 强度：模型爱往 6、7 上写，一律收进 0~1；明显跑飞的回退到常规 0.8
            if (isLoraStrengthField(field)) {
                const low = field.min ?? 0;
                const high = field.max ?? 1;
                out[field.id] = numeric < low || numeric > high ? LORA_DEFAULT_STRENGTH : numeric;
                continue;
            }
            if (field.min !== undefined && numeric < field.min) continue;
            if (field.max !== undefined && numeric > field.max) continue;
            out[field.id] = numeric;
            continue;
        }
        if (field.type === "boolean") {
            if (typeof value === "boolean") out[field.id] = value;
            else if (value === "true" || value === "false") out[field.id] = value === "true";
            continue;
        }
        if (field.type === "dropdown" && field.options?.length) {
            const text = String(value);
            const hit = field.options.find((option) => option === text)
                ?? field.options.find((option) => option.toLowerCase() === text.toLowerCase());
            if (hit) out[field.id] = hit;
            continue;
        }
        out[field.id] = String(value).slice(0, 4_000);
    }
    return out;
}

/* -------------------------------------------------------------- 字段分析 */

const ANALYZE_SYSTEM = `你是 ComfyUI 工作流配置助手。根据节点清单，挑出「值得暴露给调用方当参数」的输入（提示词、尺寸、种子、步数、采样器、时长、音色、下拉选项等）。
只输出一个 JSON 对象，不要 markdown、不要解释。格式：
{"fields":[{"node":"节点id","input":"输入名","name":"中文短名","type":"text|number|slider|boolean|dropdown|image|audio|video","role":"标准角色或省略","default":"可选默认值","options":["可选"],"isPrompt":true|false,"reason":"为什么"}]}
规则：
1. node 与 input 必须来自给定清单，不要编造；一个输入最多出现一次。
2. 提示词那个字段 isPrompt=true 且 role="prompt"；只有语义明确时才给 role。
3. dropdown 必须给出 options；number 尽量给 default。
4. 只输出 JSON，字段数量不超过给定上限。
5. 用清单里的「标题=」和「→节点.输入名」判断语义：Primitive 等常量节点要按它喂给的目标输入名/标题起名（例：→生成器.output_MP、标题=统一输出MP → name 应为「输出倍率」），不要用类名起「浮点参数/布尔开关1」这种废名；reason 要引用目标输入的实际用途。
6. 【最重要】必须找出正向提示词并标 role="prompt" isPrompt=true。正向提示词不一定叫 CLIPTextEncode/提示词——常见形态：JjkText、PrimitiveStringMultiline、StringFunction 拼接节点，或输出指向「→SetNode:Main_Positive_Prompt_Text / Positive / 正向」这类广播名的长文本 widget。清单里这种「一长段自然语言 + →SetNode(...Positive...)」的文本就是要找的正向提示词，务必选中。反之输出指向 Negative/负面 的才是 role="negative_prompt"。
7. 跳过 SaveImage/SaveVideo/VHS_VideoCombine 等输出节点的 filename_prefix/format/codec 这类技术参数——它们是存储设置，不是调用方要调的生成参数。`;

/** 导入/首次配置时调用：分析工作流图，建议可配置字段。 */
export async function analyzeWorkflowFields(
    engine: Engine,
    options: {
        config: WorkflowConfig;
        workflow: Record<string, unknown>;
        llm: WorkflowLlmConfig;
        maxFields?: number;
        /** 已有的字段：让 LLM 只补缺，不重复 */
        existing?: WorkflowField[];
    },
): Promise<FieldAnalyzeResult> {
    const limit = Math.max(4, Math.min(options.maxFields ?? 16, 40));
    // 只把「有可写输入」的节点喂给 LLM：JjkText/CLIPTextEncode/LoRA/Primitive 等带 widget 参数的节点
    // 才是候选字段。SetNode/GetNode/VAEDecode 这类纯连线节点占篇幅还会把真正的文本源挤出截断窗口。
    const nodes = nodeSummary(options.workflow, 160, true);
    if (!nodes.length) return { fields: [], llm: { model: options.llm.model ?? "", channel: "", ms: 0, cached: false, raw: "", error: "工作流里没有可分析的节点（需要 API 格式图）" } };

    const user = [
        `可选标准角色（role 只能从这里挑）：${STANDARD_ROLES.join(" / ")}`,
        `最多返回 ${limit} 个字段。`,
        options.existing?.length
            ? `已经配置过的字段（不要重复）：${options.existing.map((field) => `${field.node}.${field.input}`).join(", ")}`
            : "",
        options.llm.instructions ? `额外要求：${options.llm.instructions.slice(0, 500)}` : "",
        ``,
        `节点清单（id | 类型 | 输入名=示例值 [| 标题=... | →去向节点.输入名]）：`,
        ...nodes,
    ].filter(Boolean).join("\n");

    try {
        const { json, call } = await chatJson(engine, {
            modelRef: options.llm.model ?? "",
            system: ANALYZE_SYSTEM,
            user,
            timeoutMs: options.llm.timeoutMs ?? 20_000,
            maxOutputTokens: Math.max(1_200, options.llm.maxOutputTokens ?? 900) * 2,
            reasoningEffort: options.llm.reasoningEffort,
        });
        const fields = sanitizeSuggestedFields(options.workflow, json.fields, limit);
        return { fields, llm: call };
    } catch (error) {
        return { fields: [], llm: { model: options.llm.model ?? "", channel: "", ms: 0, cached: false, raw: "", error: (error as Error).message } };
    }
}

/**
 * 收集每个节点的输出被谁消费：link id -> {origin, targetId, targetSlot}，再按目标节点 inputs 数组下标取输入名。
 * 没有这一步，LLM 只会看到 `PrimitiveFloat | value=1.1`，把「统一输出MP」误命名成「浮点参数」。
 */
function outgoingSummary(workflow: Record<string, unknown>): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const wf = workflow as { links?: unknown[]; nodes?: Array<{ id?: unknown; type?: unknown; inputs?: Array<{ name?: unknown }>; widgets_values?: unknown }> };
    const rawLinks = Array.isArray(wf.links) ? wf.links : [];
    const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
    const nodeById = new Map(nodes.map((n) => [String(n?.id), n]));
    const inputName = (targetId: string, slot: number) => {
        const inputs = nodeById.get(targetId)?.inputs;
        return Array.isArray(inputs) ? String(inputs[slot]?.name ?? `#${slot}`) : `#${slot}`;
    };
    for (const raw of rawLinks) {
        // UI 格式 link: [id, originId, originSlot, targetId, targetSlot, type]
        if (!Array.isArray(raw) || raw.length < 5) continue;
        const origin = String(raw[1]);
        const dest = `${String(raw[3])}.${inputName(String(raw[3]), Number(raw[4]) || 0)}`;
        const list = out.get(origin) || [];
        if (!list.includes(dest)) list.push(dest);
        out.set(origin, list);
    }
    // 两跳解析：文本节点常先接 StringFunction 拼接节点、再接 SetNode 广播节点，
    // 语义（如 Main_Positive_Prompt_Text）在第二跳的常量名里。把它带出来 LLM 才认得出这是正向提示词。
    for (const [origin, dests] of [...out]) {
        for (const dest of dests) {
            const midId = dest.split(".")[0];
            for (const raw of rawLinks) {
                if (!Array.isArray(raw) || String(raw[1]) !== midId) continue;
                const endId = String(raw[3]);
                const endNode = nodeById.get(endId);
                const type = String(endNode?.type ?? "");
                if (type !== "SetNode" && !/StringFunction/i.test(type)) continue;
                const first = Array.isArray(endNode?.widgets_values) ? String(endNode.widgets_values[0] ?? "") : "";
                const label = first.trim() ? `${endId}(${type}:${first.trim().slice(0, 32)})` : `${endId}(${type})`;
                if (!dests.includes(label)) dests.push(label);
            }
        }
    }
    return out;
}

/** node | class_type | 输入名=截断示例值 [| 标题] [| →去向节点.输入名]；onlyWritable=true 时只列带可写 widget 输入的节点 */
export function nodeSummary(workflow: Record<string, unknown>, limit = 60, onlyWritable = false): string[] {
    const api = Array.isArray((workflow as { nodes?: unknown[] }).nodes)
        ? (workflow as unknown as { nodes: Array<{ id?: unknown; type?: unknown; title?: unknown; widgets_values?: unknown; inputs?: Array<{ name?: string; link?: unknown; widget?: unknown }> }> }).nodes
        : null;
    const outgoing = outgoingSummary(workflow);
    const suffix = (id: string, title: unknown) => {
        const bits: string[] = [];
        if (typeof title === "string" && title.trim() && title !== String(id)) bits.push(`标题=${title.trim().slice(0, 40)}`);
        const dest = outgoing.get(id);
        if (dest?.length) bits.push(`→${dest.join(", ").slice(0, 160)}`);
        return bits.length ? ` | ${bits.join(" | ")}` : "";
    };
    const lines: string[] = [];
    if (api) {
        // UI 格式：nodes[].id/type/inputs/widgets_values
        for (const node of api) {
            const widgets = Array.isArray(node.widgets_values) ? node.widgets_values : [];
            const inputs = Array.isArray(node.inputs)
                ? node.inputs.filter((input) => (input as { widget?: unknown }).widget).map((input) => String(input.name ?? ""))
                : [];
            // onlyWritable：没有 widget 输入（纯连线/广播/解码）的节点不是候选字段，跳过。
            if (onlyWritable && !inputs.length && !widgets.length) continue;
            const parts = widgets.map((value, index) => `${inputs[index] ?? `w${index}`}=${JSON.stringify(value).slice(0, 40)}`);
            lines.push(`${String(node.id)} | ${String(node.type)} | ${parts.join(", ").slice(0, 160)}${suffix(String(node.id), node.title)}`);
            if (lines.length >= limit) break;
        }
        return lines;
    }
    const graph = workflow as Record<string, { class_type?: string; title?: unknown; inputs?: Record<string, unknown> }>;
    for (const [id, node] of Object.entries(graph).slice(0, limit)) {
        if (!node || typeof node !== "object") continue;
        const inputs = Object.entries(node.inputs ?? {})
            .map(([name, value]) => `${name}=${JSON.stringify(value).slice(0, 40)}`)
            .join(", ");
        lines.push(`${id} | ${String(node.class_type ?? "")} | ${inputs.slice(0, 160)}${suffix(id, node.title)}`);
    }
    return lines;
}

/** 校验 LLM 建议：节点/输入必须真实存在，类型合法，drop 掉重复。 */
export function sanitizeSuggestedFields(
    workflow: Record<string, unknown>,
    raw: unknown,
    limit: number,
): FieldSuggestion[] {
    if (!Array.isArray(raw)) return [];
    const available = availableInputs(workflow);
    const out: FieldSuggestion[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const node = String(record.node ?? "").trim();
        const input = String(record.input ?? "").trim();
        if (!node || !input) continue;
        const key = `${node}.${input}`;
        if (seen.has(key) || !available.has(key)) continue;
        const type = String(record.type ?? "text");
        if (!FIELD_TYPES.has(type)) continue;
        seen.add(key);
        const options = Array.isArray(record.options) ? record.options.map((value) => String(value)).filter(Boolean).slice(0, 200) : undefined;
        const role = typeof record.role === "string" && (STANDARD_ROLES as readonly string[]).includes(record.role) ? record.role : undefined;
        out.push({
            id: `f_${node}_${input}`.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 40),
            node,
            input,
            name: String(record.name ?? input).slice(0, 40),
            type: type as WorkflowField["type"],
            ...(record.default !== undefined && record.default !== null ? { default: record.default } : {}),
            ...(options?.length ? { options } : {}),
            ...(record.isPrompt === true ? { isPrompt: true } : {}),
            ...(role ? { role } : {}),
            ...(typeof record.min === "number" ? { min: record.min } : {}),
            ...(typeof record.max === "number" ? { max: record.max } : {}),
            reason: typeof record.reason === "string" ? record.reason.slice(0, 160) : undefined,
        });
        if (out.length >= limit) break;
    }
    return out;
}

/** 图里所有「可写」的 node.input（排除连线输入）。 */
function availableInputs(workflow: Record<string, unknown>): Set<string> {
    const set = new Set<string>();
    const uiNodes = (workflow as { nodes?: Array<{ id?: unknown; inputs?: Array<{ name?: string; link?: unknown }> }> }).nodes;
    if (Array.isArray(uiNodes)) {
        for (const node of uiNodes) {
            for (const input of node.inputs ?? []) {
                if (input?.link !== null && input?.link !== undefined) continue;
                if (input?.name) set.add(`${String(node.id)}.${input.name}`);
            }
        }
        return set;
    }
    const graph = workflow as Record<string, { inputs?: Record<string, unknown> }>;
    for (const [id, node] of Object.entries(graph)) {
        if (!node || typeof node !== "object") continue;
        for (const name of Object.keys(node.inputs ?? {})) set.add(`${id}.${name}`);
    }
    return set;
}

export function clearCompileCache(): void {
    cache.clear();
    inFlight.clear();
}

/** 全能模型：让 LLM 读工作流摘要，推荐哪些该被索引、触发词与索引提示词。 */
type OmniWorkflowSummary = { name: string; title?: string; fields?: string[]; description?: string; minImages?: number };

function shortOmniName(name: string) {
    return name.replace(/^custom\//, "").replace(/\.json$/i, "");
}

/** 兜底触发词不能把字段名/技术参数/乱码塞给用户当触发词。 */
const FALLBACK_STOPWORDS = new Set([
    "text", "image", "video", "audio", "prompt", "negative", "cfg", "seed", "steps", "step",
    "width", "height", "scale", "ratio", "aspect", "quality", "resolution", "model", "lora",
    "json", "api", "comfyui", "workflow", "input", "output", "node", "强度", "采样器", "调度器",
    "提示词", "负面提示词", "正面提示词", "随机种子", "种子", "步数", "宽度", "高度", "缩放",
    "放大倍数", "分辨率", "参数", "输入", "输出", "节点", "工作流", "画布版", "单人版",
]);

const FALLBACK_STOP_SUBSTRINGS = [
    "提示词", "随机种子", "步数", "宽度", "高度", "参数", "画布版", "单人版",
    "根据", "用于", "适合", "需要", "时候", "可以", "生成图片", "负面",
];

function fallbackTokens(text: string): string[] {
    return text
        .split(/[\s,，/、（）()【】\[\]{}:：·_\-—|]+/)
        .map((token) => token.trim())
        .filter((token) => {
            if (token.length < 2 || token.length > 12) return false;
            if (token.includes("\uFFFD") || /[?？*×#@]/.test(token)) return false; // 文件名乱码不要进触发词
            if (!/[\u4e00-\u9fffA-Za-z]/.test(token)) return false;
            if (/^[\d.\-+]+$/.test(token)) return false;
            if (/^[A-Za-z]+$/.test(token) && token.length > 8) return false; // ViggleRemake 这类拼接词
            const noise = token.replace(/[\u4e00-\u9fffA-Za-z]/g, "").length / token.length;
            if (noise > 0.4) return false;
            if (FALLBACK_STOPWORDS.has(token.toLowerCase())) return false;
            if (FALLBACK_STOP_SUBSTRINGS.some((part) => token.includes(part))) return false;
            return true;
        });
}

/** LLM 没返回某个工作流时的兜底触发词：优先标题与描述，字段名只作最后补充。 */
export function fallbackOmniTriggers(item: OmniWorkflowSummary): string[] {
    const sources = [
        item.title ?? "",
        item.description ?? "",
        shortOmniName(item.name),
        (item.fields ?? []).slice(0, 10).join(" "),
    ];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const source of sources) {
        for (const token of fallbackTokens(source)) {
            const key = token.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            result.push(token);
            if (result.length >= 5) return result;
        }
    }
    if (result.length) return result;
    const fallback = fallbackTokens(item.title ?? "")[0] ?? fallbackTokens(shortOmniName(item.name))[0];
    return fallback ? [fallback] : ["未分类工作流"];
}

/** 由候选触发词确定性地汇总成路由提示词，避免再让 LLM 输出一大段而被截断。 */
export function buildOmniIndexPrompt(candidates: OmniCandidate[], hint?: string, template?: string): string {
    const lines = candidates
        .filter((item) => item.enabled && item.triggers.length)
        .map((item) => `${item.triggers.slice(0, 8).join("/")} → ${shortOmniName(item.workflow)}${item.minImages != null ? `（需图${item.minImages}）` : ""}`);
    const tpl = template || DEFAULT_INDEX_PROMPT;
    return fillOmniPrompt(tpl, {
        INDEX: lines.join("\n"),
        HINT: hint ? `用户补充要求：${hint}` : "",
    });
}

/** 全能模型：分批让 LLM 分析工作流摘要，推荐触发词；全量覆盖，单批失败也有兜底。 */
/** 一次性把全部工作流交给 LLM 分析：让它在全局视角下分配互不重复的专属触发词。 */
export async function analyzeOmniWorkflows(engine: Engine, options: {
    workflows: OmniWorkflowSummary[];
    hint?: string;
    modelRef?: string;
}): Promise<{ recommendations: OmniCandidate[]; indexPrompt: string; llm: { model: string; ms: number; error?: string } }> {
    const settings = readLlmSettings(engine);
    const modelRef = options.modelRef || settings.defaultModel;
    const workflowLines = options.workflows.map((item, index) => {
        const fields = (item.fields ?? []).slice(0, 6).join("/");
        const imgNote = item.minImages != null ? `；需参考图${item.minImages}张` : "";
        return `${index + 1}. ${item.name}${item.title ? `（${item.title}）` : ""}${item.description ? `：${item.description.slice(0, 80)}` : ""}${fields ? `；字段：${fields}` : ""}${imgNote}`;
    }).join("\n");
    const template = settings.omniAnalyzePrompt || DEFAULT_ANALYZE_PROMPT;
    const system = fillOmniPrompt(template, {
        WORKFLOWS: workflowLines || "（无工作流）",
        HINT: options.hint ? `用户补充要求：${options.hint}` : "",
    });
    const user = `请为上面全部 ${options.workflows.length} 个工作流各设计一组全局唯一的专属触发词，只输出 JSON。`;
    try {
        const { json, call } = await chatJson(engine, {
            modelRef,
            system,
            user,
            timeoutMs: Math.max(settings.timeoutMs, 30_000),
            // 全量分析一次输出更多字段，给足 token（每个流约 5 项 × 20 字 + 理由）
            maxOutputTokens: Math.max(4000, options.workflows.length * 180),
            reasoningEffort: settings.reasoningEffort,
        });
        const byName = new Map<string, OmniCandidate>();
        for (const raw of Array.isArray(json.recommendations) ? json.recommendations : []) {
            const row = raw as Record<string, unknown>;
            const workflow = String(row.workflow ?? "").trim();
            if (!workflow) continue;
            const source = options.workflows.find((item) => item.name === workflow);
            byName.set(workflow, {
                workflow,
                triggers: Array.isArray(row.triggers) ? row.triggers.map(String).filter(Boolean).slice(0, 8) : [],
                enabled: row.enabled !== false,
                ...(typeof row.reason === "string" ? { reason: row.reason } : {}),
                ...(source?.minImages != null ? { minImages: source.minImages } : {}),
            });
        }
        const results = options.workflows.map((item) => byName.get(item.name) ?? {
            workflow: item.name,
            triggers: fallbackOmniTriggers(item),
            enabled: true,
            reason: "LLM 未返回该工作流，按标题与描述生成兜底触发词",
            ...(item.minImages != null ? { minImages: item.minImages } : {}),
        });
        return {
            recommendations: results,
            indexPrompt: buildOmniIndexPrompt(results, options.hint, settings.omniIndexPrompt),
            llm: { model: call.model, ms: call.ms },
        };
    } catch (error) {
        const results = options.workflows.map((item) => ({
            workflow: item.name, triggers: fallbackOmniTriggers(item), enabled: true,
            reason: "LLM 分析失败，已用标题与描述兜底",
        }));
        return {
            recommendations: results,
            indexPrompt: buildOmniIndexPrompt(results, options.hint, settings.omniIndexPrompt),
            llm: { model: modelRef, ms: 0, error: (error as Error).message },
        };
    }
}

/** 把 LLM 返回的 workflow 名归一化后匹配候选：容错触发词/短名/去前缀去后缀。 */
export function matchOmniWorkflow(returned: string, candidates: OmniCandidate[]): OmniCandidate | undefined {
    const normalize = (value: unknown) => String(value ?? "").trim().toLowerCase()
        .replace(/^custom\//, "").replace(/\.json$/i, "")
        .replace(/[\s_\-·+！!（）。()]+/g, "");
    const norm = normalize(returned);
    if (!norm) return undefined;
    // 精确 > 归一化相等 > 归一化包含（避免 "h3" 这种短串误命中，要求 ≥3）
    const byName = candidates.find((item) => item.workflow === returned)
        ?? candidates.find((item) => normalize(item.workflow) === norm)
        ?? (norm.length >= 3 ? candidates.find((item) => normalize(item.workflow).includes(norm)) : undefined);
    if (byName) return byName;
    // LLM 常把触发词当 workflow 名返回（如「MOSS MJ」），而触发词与文件名可能毫无字面关系。
    // 用触发词反查：返回串等于/包含某候选的触发词，或等于其归一化形式。
    return candidates.find((item) => item.triggers.some((t) =>
        t === returned || normalize(t) === norm || (norm.length >= 3 && norm.includes(normalize(t))),
    ));
}

/** 全能模型运行时：按用户提示词 + 触发词 + 索引提示词，从勾选中选出本次工作流。 */
export async function routeOmniModel(engine: Engine, options: {
    prompt: string;
    scenario: InputScenario;
    /** 用户本次实际提供的参考图张数；用于按工作流需求硬过滤。 */
    referenceCount?: number;
    candidates: OmniCandidate[];
    indexPrompt: string;
    modelRef?: string;
}): Promise<{ workflow: string | null; matchedTriggers: string[]; reason: string; llm: { model: string; ms: number; error?: string } }> {
    // 按用户实际上传的参考图张数硬过滤：需要更多图的流直接不参与路由。
    // 没有精确张数时按 scenario 推断（text=0、single=1、multi=2 作为下限）。
    const have = options.referenceCount ?? (options.scenario === "text" ? 0 : options.scenario === "single" ? 1 : 2);
    const allEnabled = options.candidates.filter((item) => item.enabled && item.workflow);
    const enabled = allEnabled.filter((item) => (item.minImages ?? 0) <= have);
    if (!enabled.length) {
        return {
            workflow: null, matchedTriggers: [],
            reason: allEnabled.length
                ? `你提供了 ${have} 张参考图，但勾选的工作流都需要更多图片，已全部排除`
                : "没有勾选任何候选工作流",
            llm: { model: "", ms: 0, error: "no_candidates_for_imagecount" },
        };
    }
    const settings = readLlmSettings(engine);
    const modelRef = options.modelRef || settings.defaultModel;
    const lines = enabled.map((item) => `- ${item.workflow}${item.triggers.length ? `｜触发词：${item.triggers.join("、")}` : ""}${item.reason ? `｜用途：${item.reason}` : ""}`);
    const system = fillOmniPrompt(settings.omniRoutePrompt || DEFAULT_ROUTE_PROMPT, {
        CANDIDATES: lines.join("\n"),
        INDEX: options.indexPrompt || "",
        SCENARIO: options.scenario,
    });
    const user = `入参场景：${options.scenario}\n用户提示词：${options.prompt.slice(0, 1200)}`;
    try {
        const { json, call } = await chatJson(engine, {
            modelRef,
            system,
            user,
            timeoutMs: settings.timeoutMs,
            maxOutputTokens: 500,
            reasoningEffort: settings.reasoningEffort,
        });
        const workflow = String(json.workflow ?? "").trim();
        // LLM 有时把触发词/标题/indexPrompt 里的短名当成 workflow 返回（如「MiniMax H3」而非
        // 「MiniMax_H3_T2I.json」）。意图已经对了，这里做名字归一化容错，别用严格相等把它打回 null。
        const matched = matchOmniWorkflow(workflow, enabled);
        return {
            workflow: matched?.workflow ?? null,
            matchedTriggers: Array.isArray(json.matchedTriggers) ? json.matchedTriggers.map(String) : [],
            reason: String(json.reason ?? ""),
            llm: { model: call.model, ms: call.ms, ...(workflow && !matched ? { error: `返回的工作流名「${workflow}」未匹配任何候选` } : {}) },
        };
    } catch (error) {
        return {
            workflow: null,
            matchedTriggers: [],
            reason: "",
            llm: { model: modelRef, ms: 0, error: error instanceof Error ? error.message : String(error) },
        };
    }
}
