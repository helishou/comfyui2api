import type { Readable } from "node:stream";
import { Readable as NodeReadable } from "node:stream";

import type { EngineModelEntry } from "../models/registry.js";
import type { Engine } from "../server/engine.js";
import { listModelEntries } from "../models/registry.js";

/**
 * 把请求原样转给上游 OpenAI 兼容服务。
 *
 * 为什么是转发而不是"自己实现一套"：画布这批模型（3 个本地网关、Gemini、voiceStudio、
 * OpenCode、中转站）本身就是 OpenAI 协议，引擎再翻译一遍只会引入第二种差异来源。
 * 引擎在这里只做三件事：按模型名找到上游、把 `model` 换成上游真实 id、把鉴权头换成上游的 key。
 */

export type UpstreamEndpoint = NonNullable<EngineModelEntry["endpoint"]>;

/** 上游不可达/超时：对外报 502，并把上游地址带出来（不要只说 fetch failed）。 */
export class UpstreamError extends Error {
    readonly status = 502;
    readonly code = "upstream_unreachable";
    constructor(readonly baseUrl: string, readonly reason: string) {
        super(`上游不可达（${baseUrl}）：${reason}`);
    }
}

async function callUpstream(endpoint: UpstreamEndpoint, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    try {
        return await fetch(upstreamUrl(endpoint, path), { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
        const reason = error instanceof Error ? (error.name === "TimeoutError" ? `超时 ${Math.round(timeoutMs / 1000)}s` : error.message) : String(error);
        throw new UpstreamError(endpoint.baseUrl, reason);
    }
}

export type OpenAIModel = { model: EngineModelEntry; endpoint: UpstreamEndpoint; upstreamModel: string };

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** 按模型名/别名找 OpenAI 驱动模型；不是这类模型返回 null（交给工作流分支）。 */
export function resolveUpstreamModel(engine: Engine, value: unknown): OpenAIModel | null {
    const raw = String(value ?? "").trim();
    if (!raw) return null;
    const model = listModelEntries(engine).find((entry) => entry.name === raw || entry.alias === raw);
    if (!model || model.driver !== "openai" || !model.endpoint) return null;
    return { model, endpoint: model.endpoint, upstreamModel: model.endpoint.upstreamModel ?? model.name };
}

export function upstreamUrl(endpoint: UpstreamEndpoint, path: string): string {
    const base = endpoint.baseUrl.replace(/\/+$/, "");
    // 画布里 baseUrl 有带 /v1 的（http://…:3050/v1），也有只有域名的（https://api.openai.com）
    const withVersion = /\/v\d+$/.test(base) ? base : `${base}/v1`;
    return `${withVersion}${path.startsWith("/") ? path : `/${path}`}`;
}

function headersFor(endpoint: UpstreamEndpoint, extra: Record<string, string> = {}): Record<string, string> {
    return {
        ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
        ...extra,
    };
}

export type UpstreamJsonResult = { status: number; body: unknown };

/** JSON 转发（chat/completions、images/generations、audio/speech 的请求体都是 JSON）。 */
export async function proxyJson(
    target: OpenAIModel,
    path: string,
    payload: Record<string, unknown>,
    timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<UpstreamJsonResult> {
    const response = await callUpstream(target.endpoint, path, {
        method: "POST",
        headers: headersFor(target.endpoint, { "content-type": "application/json" }),
        body: JSON.stringify({ ...payload, model: target.upstreamModel }),
    }, timeoutMs);
    const text = await response.text();
    let body: unknown = text;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        /* 上游回了非 JSON，原样透出 */
    }
    return { status: response.status, body };
}

export type UpstreamBinaryResult = { status: number; bytes: Buffer; contentType: string };

/** 二进制转发（audio/speech 的返回、images 的 multipart 请求）。 */
export async function proxyBinary(
    target: OpenAIModel,
    path: string,
    init: { body: Buffer | FormData; contentType?: string },
    timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<UpstreamBinaryResult> {
    const headers = headersFor(target.endpoint, init.contentType ? { "content-type": init.contentType } : {});
    const response = await callUpstream(target.endpoint, path, {
        method: "POST",
        headers,
        body: init.body instanceof FormData ? init.body : new Uint8Array(init.body),
    }, timeoutMs);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, bytes, contentType: response.headers.get("content-type") ?? "application/octet-stream" };
}

/**
 * 流式转发（chat/completions 的 `stream:true`）：把上游的 SSE 原样灌给客户端，
 * 不做逐块解析——解析就等于我们自己实现一遍协议，出错只会更难查。
 */
export async function proxyStream(
    target: OpenAIModel,
    path: string,
    payload: Record<string, unknown>,
    write: (chunk: Buffer) => void,
    timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ status: number; contentType: string; errorText?: string }> {
    const response = await callUpstream(target.endpoint, path, {
        method: "POST",
        headers: headersFor(target.endpoint, { "content-type": "application/json", accept: "text/event-stream" }),
        body: JSON.stringify({ ...payload, model: target.upstreamModel }),
    }, timeoutMs);
    const contentType = response.headers.get("content-type") ?? "text/event-stream";
    if (!response.ok || !response.body) {
        return { status: response.status, contentType, errorText: (await response.text()).slice(0, 500) };
    }
    const stream = NodeReadable.fromWeb(response.body as unknown as Parameters<typeof NodeReadable.fromWeb>[0]);
    for await (const chunk of stream as Readable) write(Buffer.from(chunk as Uint8Array));
    return { status: response.status, contentType };
}

/** 上游 multipart 请求（images/edits）：把已解析的字段与文件重新组一份 FormData。 */
export function formDataOf(fields: Record<string, unknown>, files: Array<{ blob: Blob; name: string }>): FormData {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
        if (value === undefined || value === null) continue;
        form.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    for (const file of files) form.append("image", file.blob, file.name);
    return form;
}
