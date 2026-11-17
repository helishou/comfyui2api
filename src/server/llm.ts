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
import { resolveTextModel, forwardChat, textModelViews, applyReasoningEffort } from "./text-channels.js";
import { isLoraStrengthField, LORA_DEFAULT_STRENGTH, stripLoraTriggers } from "../workflows/lora-fields.js";

// 测试与调用方从 llm 侧拿同一套语义（实现在 workflows/lora-fields，执行器也要用）
export { stripLoraTriggers };

export type LlmSettings = {
    /** 不指定模型时用哪个（`模型名` 或 `渠道名::模型名`） */
    defaultModel: string;
    timeoutMs: number;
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

const FIELD_TYPES = new Set(["text", "number", "slider", "boolean", "dropdown", "image", "audio", "video"]);

export function readLlmSettings(engine: Engine): LlmSettings {
    const raw = engine.settings.get(SETTINGS_KEY) as { defaultModel?: unknown; timeoutMs?: unknown } | null;
    const first = textModelViews(engine)[0]?.id ?? "";
    return {
        defaultModel: typeof raw?.defaultModel === "string" ? raw.defaultModel : first,
        timeoutMs: Number.isFinite(raw?.timeoutMs) ? Math.max(2_000, Math.min(Number(raw?.timeoutMs), 120_000)) : 12_000,
    };
}

export function writeLlmSettings(engine: Engine, patch: { defaultModel?: string; timeoutMs?: number }): LlmSettings {
    const current = readLlmSettings(engine);
    const next: LlmSettings = {
        defaultModel: patch.defaultModel ?? current.defaultModel,
        timeoutMs: patch.timeoutMs === undefined ? current.timeoutMs : Math.max(2_000, Math.min(Number(patch.timeoutMs) || 12_000, 120_000)),
    };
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
}): Promise<{ json: Record<string, unknown>; call: LlmCall }> {
    const target = resolveTextModel(engine, options.modelRef);
    if (!target) throw new Error(`没有可用的文字模型：${options.modelRef}（先在「文字模型」页接入渠道）`);
    const channel = textModelViews(engine).find((item) => item.channelId === target.channelId);
    const started = Date.now();
    // resolveTextModel 只回 id/channelId，拿不到 apiKey 的渠道对象；用 channelId 反查
    const channelEntity = (await import("./text-channels.js")).channelById(engine, target.channelId);
    if (!channelEntity) throw new Error("文字模型渠道已被删除");
    // 前置解析要快：这个模型在「文字模型」页配的默认思考等级照样生效，
    // 配成 "off"（关闭思考）时按渠道写法发出，省掉思考 token 与耗时。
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
    }, target.reasoningEffort, channelEntity.reasoningOffStyle), { timeoutMs: options.timeoutMs });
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
6. 只输出 JSON。`;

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
    },
): Promise<PromptCompileResult> {
    const original = options.prompt ?? "";
    const fields = (options.config.fields ?? []).filter((field) => field.type !== "image" && field.type !== "audio" && field.type !== "video");
    if (!options.llm.enabled) return { prompt: original, params: {}, notes: "", llm: null };
    if (!original.trim()) return { prompt: original, params: {}, notes: "", llm: null };
    if (!fields.length) return { prompt: original, params: {}, notes: "", llm: null };

    const signature = crypto.createHash("sha256")
        .update(JSON.stringify([options.llm.model ?? "", original, options.provided ?? {}, fields.map((field) => `${field.id}:${field.type}`)]))
        .digest("hex");
    if (!options.noCache) {
        const hit = cache.get(signature);
        if (hit && Date.now() - hit.at < 10 * 60_000) {
            return { ...hit.value, llm: hit.value.llm ? { ...hit.value.llm, cached: true } : null };
        }
    }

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
4. 只输出 JSON，字段数量不超过给定上限。`;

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
    const nodes = nodeSummary(options.workflow, 45);
    if (!nodes.length) return { fields: [], llm: { model: options.llm.model ?? "", channel: "", ms: 0, cached: false, raw: "", error: "工作流里没有可分析的节点（需要 API 格式图）" } };

    const user = [
        `可选标准角色（role 只能从这里挑）：${STANDARD_ROLES.join(" / ")}`,
        `最多返回 ${limit} 个字段。`,
        options.existing?.length
            ? `已经配置过的字段（不要重复）：${options.existing.map((field) => `${field.node}.${field.input}`).join(", ")}`
            : "",
        options.llm.instructions ? `额外要求：${options.llm.instructions.slice(0, 500)}` : "",
        ``,
        `节点清单（id | 类型 | 输入名=示例值）：`,
        ...nodes,
    ].filter(Boolean).join("\n");

    try {
        const { json, call } = await chatJson(engine, {
            modelRef: options.llm.model ?? "",
            system: ANALYZE_SYSTEM,
            user,
            timeoutMs: options.llm.timeoutMs ?? 20_000,
            maxOutputTokens: Math.max(1_200, options.llm.maxOutputTokens ?? 900) * 2,
        });
        const fields = sanitizeSuggestedFields(options.workflow, json.fields, limit);
        return { fields, llm: call };
    } catch (error) {
        return { fields: [], llm: { model: options.llm.model ?? "", channel: "", ms: 0, cached: false, raw: "", error: (error as Error).message } };
    }
}

/** node | class_type | 输入名=截断示例值 */
export function nodeSummary(workflow: Record<string, unknown>, limit = 60): string[] {
    const api = Array.isArray((workflow as { nodes?: unknown[] }).nodes)
        ? (workflow as unknown as { nodes: Array<{ id?: unknown; type?: unknown; widgets_values?: unknown; inputs?: Array<{ name?: string; link?: unknown }> }> }).nodes
        : null;
    const lines: string[] = [];
    if (api) {
        // UI 格式：nodes[].id/type/inputs/widgets_values
        for (const node of api.slice(0, limit)) {
            const widgets = Array.isArray(node.widgets_values) ? node.widgets_values : [];
            const inputs = Array.isArray(node.inputs)
                ? node.inputs.filter((input) => (input as { widget?: unknown }).widget).map((input) => String(input.name ?? ""))
                : [];
            const parts = widgets.map((value, index) => `${inputs[index] ?? `w${index}`}=${JSON.stringify(value).slice(0, 40)}`);
            lines.push(`${String(node.id)} | ${String(node.type)} | ${parts.join(", ").slice(0, 160)}`);
        }
        return lines;
    }
    const graph = workflow as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
    for (const [id, node] of Object.entries(graph).slice(0, limit)) {
        if (!node || typeof node !== "object") continue;
        const inputs = Object.entries(node.inputs ?? {})
            .map(([name, value]) => `${name}=${JSON.stringify(value).slice(0, 40)}`)
            .join(", ");
        lines.push(`${id} | ${String(node.class_type ?? "")} | ${inputs.slice(0, 160)}`);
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
}
