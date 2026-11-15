/** 引擎前端的接口层：只管 HTTP，不引任何外部状态库。令牌存 localStorage，随每个请求带上。 */

const TOKEN_KEY = "media-engine-token";

export function getToken(): string {
    return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(value: string): void {
    localStorage.setItem(TOKEN_KEY, value.trim());
}

export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
    }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = getToken();
    const response = await fetch(path, {
        ...init,
        headers: {
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(init.headers ?? {}),
        },
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        /* 非 JSON（二进制/HTML）原样返回 */
    }
    if (!response.ok) {
        const message =
            (parsed as { error?: { message?: string } } | null)?.error?.message ??
            (typeof parsed === "string" && parsed ? parsed : `HTTP ${response.status}`);
        throw new ApiError(String(message), response.status);
    }
    return parsed as T;
}

/** 媒体链接要带令牌，直接用 <img src> 拿不到。 */
export function mediaUrl(url: string): string {
    const token = getToken();
    if (!token) return url;
    return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

export type WorkflowSummary = { name: string; title?: string; builtin?: boolean; fieldCount?: number; config: WorkflowConfig | null };
export type WorkflowConfig = {
    title?: string;
    description?: string;
    backend?: string;
    operation?: string;
    runTarget?: "local" | "cloud" | "hybrid";
    fields: WorkflowFieldCfg[];
    outputNodes?: string[];
    previewNodeId?: string;
    durationTarget?: { nodeId: string; input: string; unit: "seconds" | "frames" } | null;
};
export type WorkflowFieldCfg = {
    id: string;
    name?: string;
    node: string;
    input: string;
    type: "text" | "number" | "boolean" | "image" | "video" | "audio" | "dropdown";
    required?: boolean;
    default?: unknown;
    options?: string[];
    isPrompt?: boolean;
};
export type WorkflowDetail = { name: string; workflow: Record<string, unknown>; config: WorkflowConfig; builtin?: boolean; imageInputCounts?: number[] };
export type FlatNode = { id: string; classType: string; title?: string; outputLike: boolean; inputs: Array<{ name: string; type: "text" | "number" | "boolean" | "link"; value?: string | number | boolean }> };
export type TaskMedia = { url: string; storage_key?: string; mime_type?: string; filename?: string };
export type TaskSummary = {
    id: string;
    kind?: string;
    model?: string | null;
    status: string;
    progress?: number;
    error?: string | null;
    created_at?: number;
    updated_at?: number;
    media?: TaskMedia[];
};

export const api = {
    health: () => call<{ ok: boolean; comfyui: string; data_dir: string; media_dir: string }>("/health"),
    workflows: () => call<{ data: WorkflowSummary[] }>("/api/workflows"),
    workflow: (name: string) => call<WorkflowDetail>(`/api/workflows/${encodeURIComponent(name)}`),
    nodes: (name: string) => call<{ nodes: FlatNode[] }>(`/api/workflows/${encodeURIComponent(name)}/nodes`),
    upload: (name: string, workflow: unknown) => call<{ name: string }>("/api/workflows", { method: "POST", body: JSON.stringify({ name, workflow }) }),
    saveConfig: (name: string, config: WorkflowConfig) => call<{ name: string }>(`/api/workflows/${encodeURIComponent(name)}/config`, { method: "PUT", body: JSON.stringify(config) }),
    rename: (name: string, title: string) => call<{ name: string; title: string }>(`/api/workflows/${encodeURIComponent(name)}/title`, { method: "PUT", body: JSON.stringify({ title }) }),
    remove: (name: string) => call<{ ok: boolean }>(`/api/workflows/${encodeURIComponent(name)}`, { method: "DELETE" }),
    exportPackage: (name: string) => call<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(name)}/export`),
    run: (name: string, fields: Record<string, unknown>) => call<{ taskId: string }>(`/api/workflows/${encodeURIComponent(name)}/run`, { method: "POST", body: JSON.stringify({ fields }) }),
    tasks: (limit = 30) => call<{ data: TaskSummary[] }>(`/api/tasks?limit=${limit}`),
    task: (id: string) => call<TaskSummary & { events?: Array<{ at: number; type: string; data?: unknown }> }>(`/api/tasks/${encodeURIComponent(id)}`),
    cancelTask: (id: string) => call<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
};
