import type { ComfyExecutionClock } from "./execution-clock.js";
import type { Outputs, PromptEvidence } from "./prompt-result.js";

type SocketMessage = Record<string, unknown> & { type?: string; data?: Record<string, unknown> };

/** 工作流图里一个节点的可读信息：类型、标题和它会加载的模型文件。 */
export type PromptNodeInfo = { type?: string; title?: string; models?: string[] };

export type PromptCallbacks = {
    onExecuting?: (promptId: string) => void;
    onPreview?: (message: unknown, promptId: string) => void;
    onNode?: (node: string, output: unknown, promptId: string) => void;
    onProgress?: (progress: number, value: number, total: number, promptId: string, node?: string) => void;
    /** 节点生命周期：只用于执行记录与引擎日志，不改变产物归属。 */
    onExecutionStart?: (promptId: string) => void;
    onNodeStart?: (node: string, promptId: string) => void;
    onNodesCached?: (nodes: string[], promptId: string) => void;
};

const MODEL_FILE = /\.(?:safetensors|ckpt|pt|pth|bin|gguf|onnx)$/i;

/** 从 ComfyUI API 格式的工作流推导节点信息，供执行记录显示「第几步、加载了什么」。 */
export function describeWorkflowNodes(workflow: unknown): Record<string, PromptNodeInfo> {
    const nodes: Record<string, PromptNodeInfo> = {};
    if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) return nodes;
    for (const [id, raw] of Object.entries(workflow as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object") continue;
        const node = raw as { class_type?: unknown; _meta?: { title?: unknown }; inputs?: unknown };
        const info: PromptNodeInfo = {};
        if (typeof node.class_type === "string" && node.class_type) info.type = node.class_type;
        const title = node._meta?.title;
        if (typeof title === "string" && title && title !== info.type) info.title = title.slice(0, 200);
        const models = new Set<string>();
        if (node.inputs && typeof node.inputs === "object") {
            for (const value of Object.values(node.inputs as Record<string, unknown>)) {
                if (typeof value === "string" && MODEL_FILE.test(value)) models.add(value.slice(0, 200));
            }
        }
        if (models.size) info.models = [...models].slice(0, 8);
        if (info.type || info.title || info.models) nodes[id] = info;
    }
    return nodes;
}

/** 一个观察者一份证据。WS 不下载正式产物，也不写终态；连接断开后由同一观察者读 history。 */
export class PromptEvents {
    private socket?: WebSocket;
    private promptId?: string;
    private seenExecution = false;
    private lastSample?: { node: string; value: number; total: number };
    private clock?: ComfyExecutionClock;
    private earlyPreview?: SocketMessage;
    private wake?: () => void;
    private readonly outputs: Outputs = Object.create(null);
    private wholeGraph?: Outputs;
    private failure?: Error;
    private lastNode?: string;
    private cachedReported = false;
    completedAt?: number;
    lastActivityAt = Date.now();
    progress = 0.05;

    constructor(
        private readonly signal: AbortSignal,
        private readonly preset: boolean,
        private readonly callbacks: PromptCallbacks,
    ) {}

    connect(comfyUrl: string, taskId: string) {
        if (typeof globalThis.WebSocket !== "function") return;
        try {
            const socket = new WebSocket(`${comfyUrl.replace(/^http/, "ws")}/ws?clientId=${encodeURIComponent(taskId)}`);
            this.socket = socket;
            socket.onmessage = event => {
                if (!this.socket || this.signal.aborted || typeof event.data !== "string") return;
                try { this.receive(JSON.parse(event.data)); } catch { /* 忽略非 JSON 或畸形预览帧 */ }
            };
            socket.onerror = () => this.close();
            socket.onclose = () => { this.socket = undefined; };
        } catch { /* 无 WS 时仍可全程走 history */ }
    }

    bind(promptId: string, clock: ComfyExecutionClock) {
        this.promptId = promptId;
        this.clock = clock;
        this.lastActivityAt = clock.submittedAt;
        if (this.earlyPreview) this.receive(this.earlyPreview);
        this.earlyPreview = undefined;
    }

    close() {
        const socket = this.socket;
        this.socket = undefined;
        try { socket?.close(); } catch { /* 已断开 */ }
    }

    private receive(message: SocketMessage) {
        const { promptId, callbacks } = this;
        const data = message?.data || message;
        if (message?.type === "kj_preview_override") {
            // KJ 一般不带 prompt_id。只有预设保留提交窗口里的最后一帧，且回执确认后才发布。
            if (!promptId) { if (this.preset) this.earlyPreview = message; return; }
            if (data?.prompt_id != null && data.prompt_id !== promptId) return;
            if (typeof data?.image === "string" && data.image) {
                this.lastActivityAt = Date.now();
                callbacks.onPreview?.(message, promptId);
            }
            return;
        }
        if (!message?.type || !promptId || data?.prompt_id !== promptId) return;
        if (!["progress", "executed", "executing", "execution_start", "execution_cached", "execution_success", "execution_error"].includes(message.type)) return;
        this.markExecuting(promptId);
        const now = Date.now();
        switch (message.type) {
            case "execution_start":
                callbacks.onExecutionStart?.(promptId);
                break;
            case "execution_cached": {
                // ComfyUI 一次列出全部命中缓存的节点；重复消息不重复记账。
                const nodes = Array.isArray(data.nodes) ? data.nodes.map(String) : [];
                if (nodes.length && !this.cachedReported) {
                    this.cachedReported = true;
                    callbacks.onNodesCached?.(nodes, promptId);
                }
                break;
            }
            case "progress": {
                const value = Number(data.value);
                const total = Number(data.max);
                const node = data.node != null ? String(data.node) : undefined;
                if (Number.isFinite(value) && Number.isFinite(total) && total > 0) {
                    this.lastSample = { node: String(data.node ?? ""), value, total };
                    this.progress = Math.min(0.95, Math.max(0.05, 0.05 + 0.9 * (value / total)));
                    callbacks.onProgress?.(this.progress, value, total, promptId, node);
                }
                break;
            }
            case "executed":
                // 单节点输出不能触发成功。按节点就地累积，避免每来一帧复制整张表。
                if (data.output && typeof data.output === "object") {
                    if (data.node != null || this.preset) this.outputs[String(data.node)] = data.output;
                    if (data.node != null) callbacks.onNode?.(String(data.node), data.output, promptId);
                }
                break;
            case "executing":
<<<<<<< HEAD
                if (data.node === null) {
                    if (this.preset) this.complete(now);
                } else if (data.node != null && String(data.node) !== this.lastNode) {
                    // 每个节点开始执行时只记一次，重连后的重复帧不重复记账。
                    this.lastNode = String(data.node);
                    callbacks.onNodeStart?.(this.lastNode, promptId);
                }
=======
                if (String(data.node ?? "") !== this.lastSample?.node) this.lastSample = undefined;
                if (this.preset && data.node === null) this.complete(now);
>>>>>>> 09a166e2f89d1d1ae927294bef96ff9f0a8fbf8c
                break;
            case "execution_success":
                if (data.output && typeof data.output === "object" && Object.keys(data.output).length) {
                    this.wholeGraph = data.output as Outputs;
                }
                this.complete(now);
                break;
            case "execution_error": {
                const step = this.lastSample?.node && this.lastSample.node === String(data.node_id ?? data.node ?? "")
                    ? `，采样 ${this.lastSample.value}/${this.lastSample.total}` : "";
                this.failure = new Error(`ComfyUI 节点 ${data.node_id ?? "?"} (${data.node_type ?? "?"}${step}) 报错：${data.exception_message || data.exception_type || "未知错误"}`);
                this.wake?.();
                break;
            }
            default: return;
        }
        this.lastActivityAt = now;
    }

    markExecuting(promptId: string) {
        this.clock?.markRunning();
        if (!this.seenExecution) { this.seenExecution = true; this.callbacks.onExecuting?.(promptId); }
    }

    private complete(now: number) {
        if (this.completedAt !== undefined) return;
        this.completedAt = now;
        this.wake?.();
    }

    get terminal() { return !!this.failure || this.completedAt !== undefined; }

    evidence(): PromptEvidence | undefined {
        if (!this.terminal) return;
        const outputs = this.preset
            ? this.wholeGraph ?? this.presetOutputs()
            : { ...this.outputs, ...this.wholeGraph };
        return { source: "socket", outputs, failure: this.failure, status: this.failure ? undefined : { status_str: "success", completed: true } };
    }

    // 预设继续返回平铺 UI 输出；多个节点同名 images/gifs 数组不能互相覆盖。
    private presetOutputs() {
        const flat: Outputs = Object.create(null);
        for (const output of Object.values(this.outputs)) {
            for (const [key, value] of Object.entries(output as Outputs)) {
                const previous = flat[key];
                if (Array.isArray(previous) && Array.isArray(value)) {
                    for (const item of value) previous.push(item);
                } else flat[key] = Array.isArray(value) ? [...value] : value;
            }
        }
        return { ...flat };
    }

    /** 用户取消或本 prompt 的首个完成/失败事件立即唤醒；普通帧不增加轮询频率。 */
    wait(ms: number) {
        this.signal.throwIfAborted();
        return new Promise<void>(resolve => {
            const wake = () => {
                clearTimeout(timer);
                this.wake = undefined;
                this.signal.removeEventListener("abort", wake);
                resolve();
            };
            const timer = setTimeout(wake, ms);
            this.wake = wake;
            this.signal.addEventListener("abort", wake, { once: true });
        });
    }
}
