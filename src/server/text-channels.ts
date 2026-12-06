/**
 * 文字模型渠道（OpenAI 兼容上游）。
 *
 * 引擎本职仍是「把 ComfyUI 工作流包成 OpenAI 接口」，但文字模型不需要显卡：
 * 这里只登记 OpenAI 格式的上游渠道（baseUrl + apiKey + 模型名），
 * `/v1/chat/completions` 原样转发、`/v1/models` 里按 `capability:"text"` 暴露。
 *
 * 与工作流模型分开存（`text.channels`），避免和「模型 ↔ 工作流」的多对多登记打架。
 */
import crypto from "node:crypto";

import type { Engine } from "./engine.js";

export type TextChannel = {
    id: string;
    name: string;
    /** OpenAI 兼容上游根地址，带不带 /v1 都行（内部会归一） */
    baseUrl: string;
    apiKey?: string;
    /** 对外暴露的模型名（用户从 availableModels 里挑的） */
    models: string[];
    /** 上游 /v1/models 拉到的全部模型名（只是候选，不自动暴露） */
    availableModels: string[];
    /**
     * 这个渠道的默认思考等级（minimal / low / medium / high）。
     * 客户端没带思考等级时由引擎补一个 `reasoning_effort`；空 = 不干预。
     */
    reasoningEffort?: string;
    /** 按模型覆盖思考等级（键是暴露的模型名），优先级高于渠道默认；值可以是 "off"（关闭思考） */
    modelReasoning?: Record<string, string>;
    /**
     * 「关闭思考」在请求体里怎么写。各家字段不一样，渠道级选一个：
     * none（reasoning_effort="none"，默认）/ thinking-disabled / enable-thinking-false / budget-zero
     */
    reasoningOffStyle?: string;
    /**
     * 渠道自定义请求头（例如 OpenCode Go 必须带 `x-opencode-session`，缺了上游回 400 `MissingSessionID`）。
     * 内置的 `content-type` 与 `authorization` 优先，自定义头不得覆盖它们。
     */
    headers?: Record<string, string>;
    enabled: boolean;
    note?: string;
    createdAt: string;
    updatedAt: string;
};

export type TextModelView = {
    id: string;
    channelId: string;
    channelName: string;
    upstreamModel: string;
    /** 同名模型出现在多个渠道时，用 `渠道名::模型名` 指定 */
    qualifiedId: string;
    /** 这个模型配置的默认思考等级（"off" = 关闭思考；空串 = 不干预） */
    reasoningEffort: string;
    /** 关闭思考时用什么写法发出（见 REASONING_OFF_STYLES） */
    reasoningOffStyle: string;
};

const SETTING_KEY = "text.channels";
/** 文字模型是否出现在 /v1/models 对外目录里。默认不暴露：引擎的对面只该看到生图/视频/音频工作流。 */
const EXPOSE_SETTING_KEY = "text.exposeModels";

export function textModelsExposed(engine: Engine): boolean {
    return engine.settings.get(EXPOSE_SETTING_KEY) === true;
}

export function setTextModelsExposed(engine: Engine, exposed: boolean): void {
    engine.settings.set(EXPOSE_SETTING_KEY, exposed);
}

function nowIso(): string {
    return new Date().toISOString();
}

/** 合法的思考等级；"off" = 明确关闭思考模式，"auto"/空 表示「不干预」。 */
export const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high"] as const;

/**
 * 「关闭思考」的写法。上游没有统一的字段，所以渠道自己选一种：
 * - none：`reasoning_effort: "none"`（OpenAI 风格网关常见）
 * - thinking-disabled：`thinking: { type: "disabled" }`（DeepSeek / Anthropic 风格）
 * - enable-thinking-false：`enable_thinking: false`（Qwen / vLLM 风格）
 * - budget-zero：`thinking_budget: 0`
 */
export const REASONING_OFF_STYLES = ["none", "thinking-disabled", "enable-thinking-false", "budget-zero"] as const;

const OFF_ALIASES = new Set(["off", "none", "disabled", "disable", "false", "no", "0", "关闭"]);

/** 归一成合法等级；把 none/disabled/false 这类写法统一收成 "off"。 */
export function normalizeEffort(value: unknown): string {
    if (value === false) return "off";
    const text = String(value ?? "").trim().toLowerCase();
    if (OFF_ALIASES.has(text)) return "off";
    return (REASONING_EFFORTS as readonly string[]).includes(text) ? text : "";
}

/** 关闭写法归一；非法值回退 "none"（最通用的写法）。 */
export function normalizeOffStyle(value: unknown): string {
    const text = String(value ?? "").trim().toLowerCase();
    return (REASONING_OFF_STYLES as readonly string[]).includes(text) ? text : "none";
}

/** 按渠道选定的写法生成「关闭思考」的请求体片段。 */
export function reasoningOffPayload(style: unknown): Record<string, unknown> {
    switch (normalizeOffStyle(style)) {
        case "thinking-disabled": return { thinking: { type: "disabled" } };
        case "enable-thinking-false": return { enable_thinking: false };
        case "budget-zero": return { thinking_budget: 0 };
        default: return { reasoning_effort: "none" };
    }
}

function normalizeModelReasoning(value: unknown): Record<string, string> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const out: Record<string, string> = {};
    for (const [model, effort] of Object.entries(value as Record<string, unknown>)) {
        const normalized = normalizeEffort(effort);
        if (model && normalized) out[model] = normalized;
    }
    return Object.keys(out).length ? out : null;
}

/** 渠道自定义请求头：丢掉空名/空值，`authorization` 与 `content-type` 由内置头接管，不收自定义覆盖。 */
export function normalizeHeaders(value: unknown): Record<string, string> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const out: Record<string, string> = {};
    for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
        const key = name.trim();
        const text = typeof raw === "string" ? raw.trim() : "";
        if (!key || !text || key.toLowerCase() === "authorization" || key.toLowerCase() === "content-type") continue;
        out[key] = text;
    }
    return Object.keys(out).length ? out : null;
}

function asChannel(value: unknown): TextChannel | null {
    if (!value || typeof value !== "object") return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.baseUrl !== "string" || !record.baseUrl) return null;
    return {
        id: record.id,
        name: typeof record.name === "string" && record.name ? record.name : record.baseUrl,
        baseUrl: record.baseUrl,
        ...(typeof record.apiKey === "string" && record.apiKey ? { apiKey: record.apiKey } : {}),
        models: Array.isArray(record.models) ? record.models.map(String).filter(Boolean) : [],
        availableModels: Array.isArray(record.availableModels) ? record.availableModels.map(String).filter(Boolean) : [],
        ...(normalizeEffort(record.reasoningEffort) ? { reasoningEffort: normalizeEffort(record.reasoningEffort) } : {}),
        ...(normalizeModelReasoning(record.modelReasoning) ? { modelReasoning: normalizeModelReasoning(record.modelReasoning) as Record<string, string> } : {}),
        ...(normalizeOffStyle(record.reasoningOffStyle) !== "none" || record.reasoningOffStyle !== undefined
            ? { reasoningOffStyle: normalizeOffStyle(record.reasoningOffStyle) }
            : {}),
        ...(normalizeHeaders(record.headers) ? { headers: normalizeHeaders(record.headers) as Record<string, string> } : {}),
        enabled: record.enabled !== false,
        ...(typeof record.note === "string" && record.note ? { note: record.note } : {}),
        createdAt: typeof record.createdAt === "string" ? record.createdAt : nowIso(),
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : nowIso(),
    };
}

export function listTextChannels(engine: Engine): TextChannel[] {
    const raw = engine.settings.get(SETTING_KEY) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.map(asChannel).filter((item): item is TextChannel => Boolean(item));
}

function writeChannels(engine: Engine, channels: TextChannel[]): void {
    engine.settings.set(SETTING_KEY, channels);
}

/** 对外形状：apiKey 一律掩码，只回「有没有设」和尾号。 */
export function publicTextChannel(channel: TextChannel) {
    return {
        id: channel.id,
        name: channel.name,
        baseUrl: channel.baseUrl,
        models: channel.models,
        availableModels: channel.availableModels,
        reasoningEffort: channel.reasoningEffort ?? null,
        /** 关闭思考时的发出写法 */
        reasoningOffStyle: normalizeOffStyle(channel.reasoningOffStyle),
        modelReasoning: channel.modelReasoning ?? {},
        headers: channel.headers ?? {},
        enabled: channel.enabled,
        note: channel.note ?? null,
        apiKeyMasked: channel.apiKey ? `${channel.apiKey.slice(0, 3)}…${channel.apiKey.slice(-4)}` : null,
        createdAt: channel.createdAt,
        updatedAt: channel.updatedAt,
    };
}

export function saveTextChannel(
    engine: Engine,
    patch: {
        id?: string;
        name?: string;
        baseUrl?: string;
        apiKey?: string | null;
        models?: string[];
        availableModels?: string[];
        reasoningEffort?: string | null;
        reasoningOffStyle?: string | null;
        modelReasoning?: Record<string, string> | null;
        headers?: Record<string, string> | null;
        enabled?: boolean;
        note?: string | null;
    },
): TextChannel {
    const channels = listTextChannels(engine);
    const at = nowIso();
    const existing = patch.id ? channels.find((item) => item.id === patch.id) : undefined;
    if (patch.id && !existing) throw new Error("渠道不存在");

    const baseUrl = (patch.baseUrl ?? existing?.baseUrl ?? "").trim();
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error("baseUrl 需要以 http:// 或 https:// 开头");

    const next: TextChannel = {
        id: existing?.id ?? crypto.randomUUID(),
        name: (patch.name ?? existing?.name ?? baseUrl).trim() || baseUrl,
        baseUrl,
        // apiKey: undefined = 保持原值；null/"" = 清空
        ...(patch.apiKey === null || patch.apiKey === "" ? {} : { apiKey: patch.apiKey ?? existing?.apiKey }),
        models: patch.models ?? existing?.models ?? [],
        availableModels: patch.availableModels ?? existing?.availableModels ?? [],
        reasoningEffort: patch.reasoningEffort === null
            ? undefined
            : normalizeEffort(patch.reasoningEffort) || existing?.reasoningEffort,
        // 关闭写法：字符串 = 设定，null = 回到默认写法（none），不传 = 保持
        ...(patch.reasoningOffStyle === null
            ? {}
            : patch.reasoningOffStyle === undefined
                ? (existing?.reasoningOffStyle ? { reasoningOffStyle: existing.reasoningOffStyle } : {})
                : { reasoningOffStyle: normalizeOffStyle(patch.reasoningOffStyle) }),
        modelReasoning: patch.modelReasoning === null
            ? undefined
            : (normalizeModelReasoning(patch.modelReasoning) ?? existing?.modelReasoning) ?? undefined,
        headers: patch.headers === null
            ? undefined
            : (normalizeHeaders(patch.headers) ?? existing?.headers) ?? undefined,
        enabled: patch.enabled ?? existing?.enabled ?? true,
        ...(patch.note === null ? {} : { note: patch.note ?? existing?.note }),
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
    };

    const kept = channels.filter((item) => item.id !== next.id);
    writeChannels(engine, [...kept, next]);
    return next;
}

export function deleteTextChannel(engine: Engine, id: string): void {
    writeChannels(engine, listTextChannels(engine).filter((item) => item.id !== id));
}

/** `http://h:port` / `http://h:port/v1` / `http://h:port/v1/` → `http://h:port/v1` */
export function normalizeBaseUrl(baseUrl: string): string {
    const trimmed = baseUrl.trim().replace(/\/+$/, "");
    return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function authHeaders(channel: TextChannel): Record<string, string> {
    // 自定义头先落，内置 content-type / authorization 覆盖它们
    const headers: Record<string, string> = { ...(channel.headers ?? {}), "content-type": "application/json" };
    if (channel.apiKey) headers.authorization = `Bearer ${channel.apiKey}`;
    return headers;
}

/** 拉上游模型列表（`GET {baseUrl}/models`）。上游不认 /models 时报错，让用户在控制台手填。 */
export async function fetchChannelModels(channel: TextChannel): Promise<string[]> {
    const response = await fetch(`${normalizeBaseUrl(channel.baseUrl)}/models`, {
        headers: authHeaders(channel),
        signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`上游 /models 返回 ${response.status}：${text.slice(0, 180)}`);
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("上游 /models 不是 JSON");
    }
    const data = (parsed as { data?: Array<{ id?: unknown }> }).data;
    if (!Array.isArray(data)) throw new Error("上游 /models 缺少 data[]");
    return data.map((item) => String(item?.id ?? "")).filter(Boolean);
}

/** 引擎对外暴露的文字模型（模型名去重，同名的先登记渠道优先）。 */
export function textModelViews(engine: Engine): TextModelView[] {
    const views: TextModelView[] = [];
    const seen = new Set<string>();
    for (const channel of listTextChannels(engine)) {
        if (!channel.enabled) continue;
        for (const model of channel.models) {
            if (!model || seen.has(model)) continue;
            seen.add(model);
            views.push({
                id: model,
                channelId: channel.id,
                channelName: channel.name,
                upstreamModel: model,
                qualifiedId: `${channel.name}::${model}`,
                reasoningEffort: reasoningEffortFor(channel, model),
                reasoningOffStyle: normalizeOffStyle(channel.reasoningOffStyle),
            });
        }
    }
    return views;
}

/**
 * 对外唯一文本模型的固定别名。
 *
 * 客户端（画布、外部 OpenAI 客户端）只认这个 id；它实际指向 `llm.settings.defaultModel`。
 * 换模型时只改引擎的默认模型，对外的 id 不用动，调用方也不必跟着改。
 */
export const DEFAULT_TEXT_MODEL_ID = "default-text";

/** 别名背后真正的模型名：优先 llm.settings.defaultModel，没配就用第一个可用文本模型。 */
function defaultTextModelName(engine: Engine): string {
    const raw = engine.settings.get("llm.settings") as { defaultModel?: unknown } | null;
    const configured = typeof raw?.defaultModel === "string" ? raw.defaultModel.trim() : "";
    if (configured) return configured;
    return textModelViews(engine)[0]?.id ?? "";
}

/**
 * 解析请求里的 model：
 *  - `default-text`      → 引擎当前默认文本模型（固定别名）
 *  - `模型名`            → 第一个暴露该模型的启用渠道
 *  - `渠道名::模型名`    → 指定渠道（渠道名或渠道 id 都行）
 */
export function resolveTextModel(engine: Engine, requested: string): TextModelView | null {
    const requestedName = requested.trim();
    if (!requestedName) return null;
    if (requestedName === DEFAULT_TEXT_MODEL_ID) {
        const target = defaultTextModelName(engine);
        // 默认模型自己就是这个别名时不再递归，避免死循环
        if (!target || target === DEFAULT_TEXT_MODEL_ID) return null;
        // 默认模型必须能在某个启用渠道里解析到：宁可报未知模型，也不猜渠道——
        // 猜错渠道会把模型名发给不认识它的上游（401/400），比缺配置更难查。
        return resolveTextModel(engine, target);
    }
    const channels = listTextChannels(engine).filter((channel) => channel.enabled);

    if (requestedName.includes("::")) {
        const index = requestedName.indexOf("::");
        const channelKey = requestedName.slice(0, index);
        const model = requestedName.slice(index + 2);
        const channel = channels.find((item) => item.name === channelKey || item.id === channelKey);
        if (!channel || !model) return null;
        return { id: model, channelId: channel.id, channelName: channel.name, upstreamModel: model, qualifiedId: `${channel.name}::${model}`, reasoningEffort: reasoningEffortFor(channel, model), reasoningOffStyle: normalizeOffStyle(channel.reasoningOffStyle) };
    }

    for (const channel of channels) {
        if (channel.models.includes(requestedName)) {
            return { id: requestedName, channelId: channel.id, channelName: channel.name, upstreamModel: requestedName, qualifiedId: `${channel.name}::${requestedName}`, reasoningEffort: reasoningEffortFor(channel, requestedName), reasoningOffStyle: normalizeOffStyle(channel.reasoningOffStyle) };
        }
    }
    return null;
}

export function channelById(engine: Engine, id: string): TextChannel | null {
    return listTextChannels(engine).find((channel) => channel.id === id) ?? null;
}

/**
 * 这个模型最终用哪个思考等级：模型级覆盖 > 渠道默认 > 不干预。
 * 返回空串表示不发 `reasoning_effort`。
 */
export function reasoningEffortFor(channel: TextChannel, model: string): string {
    return normalizeEffort(channel.modelReasoning?.[model]) || normalizeEffort(channel.reasoningEffort);
}

/**
 * 把思考等级写进请求体。`effort` 可以是 "off"（关闭思考模式）。
 *
 * 三条规则：
 * 1. 客户端自己写了「关闭」（`reasoning_effort: "off"|"none"|"disabled"` 或 `false`）
 *    → 换成这个渠道选定的写法，客户端不需要知道上游是 Qwen 还是 DeepSeek
 * 2. 客户端带了 `reasoning_effort` / `reasoning` / `thinking` → 完全听客户端
 *    （画布走的是 `reasoning: { effort }`，不能被渠道默认值覆盖）
 * 3. 客户端没带 → 用渠道/模型级默认；"off" 按渠道写法发出，其它等级发 `reasoning_effort`
 */
export function applyReasoningEffort(
    body: Record<string, unknown>,
    effort: string,
    offStyle: unknown = "none",
): Record<string, unknown> {
    const clientWantsOff = body.reasoning_effort === false || normalizeEffort(body.reasoning_effort) === "off";
    if (clientWantsOff) {
        const { reasoning_effort: dropped, ...rest } = body;
        void dropped;
        return { ...rest, ...reasoningOffPayload(offStyle) };
    }
    const normalized = normalizeEffort(effort);
    if (!normalized) return body;
    if (body.reasoning_effort !== undefined || body.reasoning !== undefined || body.thinking !== undefined) return body;
    if (normalized === "off") return { ...body, ...reasoningOffPayload(offStyle) };
    return { ...body, reasoning_effort: normalized };
}

/** 转发 chat 请求给上游；调用方负责把 body/headers 写回客户端。 */
export async function forwardChat(
    channel: TextChannel,
    body: Record<string, unknown>,
    options: { timeoutMs?: number } = {},
): Promise<Response> {
    return fetch(`${normalizeBaseUrl(channel.baseUrl)}/chat/completions`, {
        method: "POST",
        headers: authHeaders(channel),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 300_000),
    });
}

/** 控制台「测试」按钮：发一句最小 prompt，返回回复与耗时。 */
export async function testChannel(channel: TextChannel, model: string, message = "用一句话打个招呼"): Promise<{ ok: boolean; reply: string; ms: number; model: string }> {
    const started = Date.now();
    const response = await forwardChat(channel, applyReasoningEffort({
        model,
        messages: [{ role: "user", content: message }],
        stream: false,
        max_tokens: 128,
    }, reasoningEffortFor(channel, model), channel.reasoningOffStyle));
    const text = await response.text();
    const ms = Date.now() - started;
    if (!response.ok) throw new Error(`上游 ${response.status}：${text.slice(0, 200)}`);
    let reply = "";
    try {
        const parsed = JSON.parse(text) as { choices?: Array<{ message?: { content?: unknown } }> };
        reply = String(parsed.choices?.[0]?.message?.content ?? "");
    } catch {
        reply = text.slice(0, 200);
    }
    return { ok: true, reply, ms, model };
}
