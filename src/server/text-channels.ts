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
};

const SETTING_KEY = "text.channels";

function nowIso(): string {
    return new Date().toISOString();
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
    const headers: Record<string, string> = { "content-type": "application/json" };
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
            });
        }
    }
    return views;
}

/**
 * 解析请求里的 model：
 *  - `模型名`            → 第一个暴露该模型的启用渠道
 *  - `渠道名::模型名`    → 指定渠道（渠道名或渠道 id 都行）
 */
export function resolveTextModel(engine: Engine, requested: string): TextModelView | null {
    const requestedName = requested.trim();
    if (!requestedName) return null;
    const channels = listTextChannels(engine).filter((channel) => channel.enabled);

    if (requestedName.includes("::")) {
        const index = requestedName.indexOf("::");
        const channelKey = requestedName.slice(0, index);
        const model = requestedName.slice(index + 2);
        const channel = channels.find((item) => item.name === channelKey || item.id === channelKey);
        if (!channel || !model) return null;
        return { id: model, channelId: channel.id, channelName: channel.name, upstreamModel: model, qualifiedId: `${channel.name}::${model}` };
    }

    for (const channel of channels) {
        if (channel.models.includes(requestedName)) {
            return { id: requestedName, channelId: channel.id, channelName: channel.name, upstreamModel: requestedName, qualifiedId: `${channel.name}::${requestedName}` };
        }
    }
    return null;
}

export function channelById(engine: Engine, id: string): TextChannel | null {
    return listTextChannels(engine).find((channel) => channel.id === id) ?? null;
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
    const response = await forwardChat(channel, {
        model,
        messages: [{ role: "user", content: message }],
        stream: false,
        max_tokens: 128,
    });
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
