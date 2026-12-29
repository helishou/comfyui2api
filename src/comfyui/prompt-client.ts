/** ComfyUI 提交、按身份回查与媒体归档。预设和导入工作流共用，不负责调度或写任务状态。 */
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { Readable } from "node:stream";
import type { ObjectInfoMap } from "../workflows/api-to-ui.js";
import { readRunnerCatalog } from "./runner-catalog.js";
import { comfyWorkflowSwitch } from "./workflow-switch.js";
import { MissingRequiredNodeError } from "./required-node.js";
import type { MediaStore } from "../contracts.js";
import { notSentCode, notSentDiagnostic } from "../runtime/submission-outcome.js";

/** 从 ComfyUI 任务历史的状态对象中抽取可读的错误信息。
 * ComfyUI 节点执行失败时，status.messages 里含 ["execution_error", { node_id, node_type, exception_message, ... }]。 */
export function extractComfyErrorMessage(status: any): string {
    if (!status) return "ComfyUI 执行失败（无状态信息）";
    const messages: unknown[] = Array.isArray(status.messages) ? status.messages : [];
    for (const entry of messages) {
        if (Array.isArray(entry) && entry.length >= 2 && entry[0] === "execution_error") {
            const data = entry[1] as Record<string, unknown>;
            const where = data.node_type ? `节点 ${data.node_id ?? "?"} (${data.node_type})` : `节点 ${data.node_id ?? "?"}`;
            const msg = data.exception_message || data.exception_type || "未知错误";
            return `ComfyUI ${where} 报错：${msg}`;
        }
    }
    if (typeof status.status_str === "string") return `ComfyUI 执行失败（${status.status_str}）`;
    try { return `ComfyUI 执行失败：${JSON.stringify(status).slice(0, 1500)}`; } catch { return "ComfyUI 执行失败"; }
}

/**
 * 把 ComfyUI /prompt 回执里的 node_errors 排成可读的多行文本。
 * 保留 "Prompt outputs failed validation" 头部（上层 failureLayer 分类依赖 validation 关键字）；
 * 缺 class_type / errors、非对象、循环引用一律容错，最后回落成截断的原始 JSON。
 */
export function formatComfyNodeErrors(nodeErrors: unknown): string {
    const header = "Prompt outputs failed validation";
    const fallback = () => {
        try { return `${header}: ${JSON.stringify(nodeErrors).slice(0, 1500)}`; }
        catch { return `${header}: [node_errors 无法序列化]`; }
    };
    if (!nodeErrors || typeof nodeErrors !== "object" || Array.isArray(nodeErrors)) return fallback();
    try {
        const lines = Object.entries(nodeErrors as Record<string, unknown>).map(([id, raw]) => {
            const node = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
            const classType = node.class_type == null || node.class_type === "" ? "?" : String(node.class_type);
            const errors = Array.isArray(node.errors) ? node.errors : [];
            const detail = errors.map((entry) => {
                if (entry && typeof entry === "object") {
                    const item = entry as Record<string, unknown>;
                    return [item.message || item.type, item.details].filter(Boolean).map(String).join("：");
                }
                return String(entry ?? "");
            }).filter(Boolean).join("; ");
            let extra = detail;
            if (!extra) {
                try { extra = JSON.stringify(raw).slice(0, 300); } catch { extra = "无错误详情"; }
            }
            return `${id}(${classType}): ${extra}`;
        });
        return lines.length ? `${header}:\n${lines.join("\n")}` : fallback();
    } catch {
        return fallback();
    }
}

/**
 * HTTP 非 200 的 details 文本：先试着按 JSON 解析，命中 node_errors 走排版；
 * 只有 error.message 时保留其校验头；解析失败回落原文。
 */
export function formatComfyPromptErrorDetails(details: string): string {
    if (!details) return "";
    try {
        const parsed = JSON.parse(details) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (parsed.node_errors && Object.keys(parsed.node_errors).length) return formatComfyNodeErrors(parsed.node_errors);
            const error = parsed.error;
            if (error && typeof error === "object") {
                const failure = error as { type?: string; extra_info?: { class_type?: string; node_id?: string } };
                if (failure.type === "missing_node_type" && failure.extra_info?.class_type)
                    return `Prompt outputs failed validation: 缺少 ComfyUI 节点 ${failure.extra_info.class_type} (${failure.extra_info.node_id || "unknown"})`;
                const message = String((error as Record<string, unknown>).message ?? "");
                if (message) return message;
            }
            if (parsed.node_errors !== undefined) return formatComfyNodeErrors(parsed.node_errors);
        }
    } catch { /* 非 JSON 原文，照原样回传 */ }
    return details;
}

/** 只接受目标 promptId 的历史记录；绝不按时间猜测其他任务的输出。 */
export function exactHistoryEntry(history: Record<string, any>, promptId: string): Record<string, any> | undefined {
    return history && Object.hasOwn(history, promptId) ? history[promptId] : undefined;
}

const RETRYABLE_COMFY_HTTP_STATUSES = new Set([404, 408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_COMFY_NETWORK_CODES = new Set([
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);
const UNAVAILABLE_COMFY_NETWORK_CODES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);

export class ComfyUnavailableError extends Error {
    constructor(promptId: string, code: string) {
        super(comfyUnavailableMessage(promptId, code));
        this.name = "ComfyUnavailableError";
    }
}

function isRetryableComfyHttpStatus(status: number) {
    return RETRYABLE_COMFY_HTTP_STATUSES.has(status);
}

/** ComfyUI/Undici 网络错误可能把具体 socket 错误放在 cause 链中。 */
export function isTransientComfyNetworkError(error: unknown) {
    if (error instanceof ComfyUnavailableError) return false;
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
        const item = current as { code?: unknown; message?: unknown; cause?: unknown };
        if (typeof item.code === "string" && TRANSIENT_COMFY_NETWORK_CODES.has(item.code)) return true;
        if (typeof item.message === "string" && /fetch failed|socket hang up|network error|connection reset|connection refused|ECONN|ETIMEDOUT|timed? out|terminated|EAI_AGAIN|UND_ERR_/i.test(item.message)) return true;
        current = item.cause;
    }
    return false;
}

function unavailableComfyNetworkCode(error: unknown) {
    const pending = [error];
    const visited = new Set<unknown>();
    while (pending.length) {
        const current = pending.pop();
        if (!current || typeof current !== "object" || visited.has(current)) continue;
        visited.add(current);
        const item = current as { code?: unknown; cause?: unknown; errors?: unknown };
        if (typeof item.code === "string" && UNAVAILABLE_COMFY_NETWORK_CODES.has(item.code)) return item.code;
        if (item.cause && typeof item.cause === "object") pending.push(item.cause);
        if (Array.isArray(item.errors)) pending.push(...item.errors);
    }
    return null;
}

function comfyUnavailableMessage(promptId: string, code: string) {
    return `ComfyUI 已停止或当前不可达（${code}）；目标 promptId ${promptId} 未收到终态回执，画布任务已停止等待。请检查 ComfyUI 输出目录，确认是否已有可恢复的部分结果。`;
}

export type ComfyHistoryRead = { kind: "history"; history: Record<string, any> } | { kind: "missing" } | { kind: "retry" } | { kind: "unavailable"; code: string };

export type ComfyPromptSubmission = { prompt_id: string; node_errors?: unknown };
export function rejectedOutputDiagnostic(nodeErrors: unknown, outputNodes: string[] = []): string | undefined {
    if (!isRecord(nodeErrors) || !Object.keys(nodeErrors).length) return;
    const errors = Object.values(nodeErrors);
    // ComfyUI's HTTP 200 may still omit output branches. Only ignore errors
    // proven to affect exclusively unrelated outputs.
    if (outputNodes.length && errors.every(error => isRecord(error) && Array.isArray(error.dependent_outputs) &&
        error.dependent_outputs.length && !error.dependent_outputs.some(id=>outputNodes.includes(String(id))))) return;
    return formatComfyNodeErrors(nodeErrors);
}

/** 工作流和预设复用相同的回执判定；各自保留原有的提交策略与网络错误处理。 */
export async function readPromptSubmission(response: Response): Promise<ComfyPromptSubmission> {
    if (!response.ok) {
        const raw = (await response.text()).trim().replace(/\s+/g, " ").slice(0, 4000);
        if (response.status === 400) {
            let problem;
            try { problem = JSON.parse(raw)?.error; } catch { /* preserve original diagnostics */ }
            const detail = problem?.extra_info;
            if (problem?.type === "missing_node_type" && typeof detail?.class_type === "string" && detail.class_type)
                throw new MissingRequiredNodeError(detail.class_type, String(detail.node_id ?? "?"), true);
        }
        const details = formatComfyPromptErrorDetails(raw);
        throw new Error(`ComfyUI /prompt failed: HTTP ${response.status}${details ? `: ${details}` : ""}`);
    }
    const body = await response.json() as { prompt_id?: string; node_errors?: unknown };
    if (!body.prompt_id) throw new Error(body.node_errors ? formatComfyNodeErrors(body.node_errors) : "ComfyUI did not return prompt_id");
    return { prompt_id: body.prompt_id, ...(body.node_errors === undefined ? {} : { node_errors: body.node_errors }) };
}

type SubmitOptions = {
    comfyUrl: string;
    workflow: unknown;
    clientId: string;
    signal: AbortSignal;
    switchKey?: string;
    outputNodes?: string[];
    receiptTimeoutMs?: number;
    attempts?: number;
    delayMs?: number;
    /** Synchronous ledger transition immediately before each POST, including retries. */
    beforeSend?: () => void;
    /** Called with the final graph after all compatibility transformations. */
    validatePrepared?: (workflow: unknown) => void;
    /** 每次出现「确定没发出」的失败时回调，调用方借此把提交记录退回 not_submitted。 */
    onNotSent?: (error: unknown, attempt: number) => void;
};

/**
 * 持有本地任务时，取消立即停止排队、重试与观察。但已经发出的 /prompt 可能已被接受：
 * 额外保留最多 5 秒读回 prompt_id，交由同一执行上下文定向移除，绝不补发。
 */
export async function submitTrackedPrompt(options: SubmitOptions & { requestError?: (error: unknown) => Error }) {
    const receipt = new AbortController();
    let limit: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => { limit = setTimeout(() => receipt.abort(), 5000); };
    options.signal.addEventListener("abort", cancel, { once: true });
    try { return await submit(options, receipt.signal, options.requestError); }
    finally {
        clearTimeout(limit);
        options.signal.removeEventListener("abort", cancel);
    }
}

/**
 * POST /prompt：只在「可证明请求没有到达 ComfyUI」时重试。
 *
 * 旧实现把首发失败一律冻结成 unknown 等人工核对。ComfyUI 重启窗口里提交必然连接失败，
 * 于是任务永远停在 5%，既没有远端任务可核对，也不会自己恢复。连接级失败（端口未监听、
 * 主机不可达、DNS 失败）证明请求从未发出，重试不会产生重复任务，也不需要人工核对；
 * 一旦请求可能已经发出（超时、连接被重置、读响应失败），仍然冻结为 unknown 交给回查。
 */
export async function submitComfyPrompt(options: SubmitOptions): Promise<ComfyPromptSubmission> {
    return submit(options, options.signal);
}

// Both saved workflows and dynamically expanded H3 graphs reach this boundary.
// Keep the authored graph intact for contract checks and V15 installations.
export async function resolveExpandedH3Nodes({ workflow, comfyUrl, signal }: Pick<SubmitOptions, "workflow" | "comfyUrl" | "signal">, catalog?: ObjectInfoMap) {
    const graph = workflow as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    const expanded = graph?.nf_start?.class_type === "NanFengH3ReleaseAtStartV15";
    // 单段工作流可只使用限边节点，节点 ID 由工作流作者决定。
    const limiter = "NanFengH3LimitImageLongEdgeV15";
    if (!expanded && !Object.values(graph ?? {}).some(n => n?.class_type === limiter)) return workflow;
    const schema = async (name: string) => {
        if (catalog) return Object.hasOwn(catalog, name) ? catalog[name] : undefined;
        const response = await fetch(`${comfyUrl}/object_info/${encodeURIComponent(name)}`, { signal, redirect: "error" });
        if (!response.ok) throw new Error(`ComfyUI object_info/${name}: HTTP ${response.status}`);
        return (await response.json() as Record<string, { input: { required?: Record<string, unknown> } }>)[name];
    };
    if (await schema(expanded ? graph.nf_start.class_type : limiter)) return workflow;
    const updated = { ...graph };
    const names = expanded ? new Set(Object.values(graph).map(n => n.class_type).filter(name => /^(NanFeng|MiniMaxH3).*V15/.test(name))) : new Set([limiter]);
    await Promise.all([...names].map(async old => {
        const name = old.replace("V15", "V17");
        const info = await schema(name);
        if (!info) {
            if (catalog) throw new MissingRequiredNodeError(name, Object.keys(graph).find(id => graph[id].class_type === old)!);
            throw new Error(`ComfyUI 未提供展开流所需节点 ${name}（原节点 ${old}）`);
        }
        for (const [id, node] of Object.entries(graph)) {
            if (node.class_type !== old) continue;
            const inputs = { ...node.inputs };
            if (/^NanFengH3Release/.test(name)) delete inputs.keep_loader_cache;
            for (const key of Object.keys(info.input?.required ?? {})) {
                if (!(key in inputs)) throw new Error(`ComfyUI ${name} (${id}) 缺少参数 ${key}`);
            }
            updated[id] = { ...node, class_type: name, inputs };
        }
    }));
    return updated;
}

const isRecord = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** Read-only. Inspect exactly the graph going to /prompt, after optional branches and the H3 version have been resolved. */
export async function prepareComfyPrompt(options: Pick<SubmitOptions, "workflow" | "comfyUrl" | "signal" | "outputNodes">) {
    options.signal.throwIfAborted();
    const info = await readRunnerCatalog(options.comfyUrl, options.signal);
    options.signal.throwIfAborted();
    // An empty response, proxy error or incomplete/malformed schema is not evidence that a class is absent.
    const entries = info && isRecord(info) ? Object.values(info) : [];
    const catalog = info && entries.length && entries.every(node => isRecord(node) && isRecord(node.input) && Array.isArray(node.output)) ? info : undefined;
    // 目录已经到手时这里不联网；没拿到目录要逐个 name 探时，慢机器/大节点包下 2.5 秒会误杀。
    const workflow = await resolveExpandedH3Nodes({ ...options, signal: AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]) }, catalog);
    if (!catalog || !isRecord(workflow)) return { workflow, compatibility: "unknown" as const };
    const nodes = Object.entries(workflow);
    if (!nodes.length || nodes.some(([, n]) => !isRecord(n) || typeof n.class_type !== "string" || !n.class_type))
        return { workflow, compatibility: "unknown" as const };
    for (const [id, node] of nodes) {
        const name = (node as { class_type: string }).class_type;
        if (!Object.hasOwn(catalog, name)) throw new MissingRequiredNodeError(name, id);
    }
    const requested=options.outputNodes || [];
    const reachable=new Set<string>();
    const visit=(id:string)=>{
        if (reachable.has(id)) return;
        if (!Object.hasOwn(workflow,id)) throw new Error(`Prompt outputs failed validation: 指定输出节点 ${id} 不存在或已被裁剪`);
        reachable.add(id);
        const node=workflow[id] as {inputs?:Record<string,unknown>};
        for(const value of Object.values(node.inputs || {}))
            if(Array.isArray(value)&&value.length===2&&typeof value[0]==="string"&&typeof value[1]==="number"&&Object.hasOwn(workflow,value[0])) visit(value[0]);
    };
    const declared=requested.length?requested:nodes.filter(([,node])=>(catalog[(node as {class_type:string}).class_type] as {output_node?:boolean})?.output_node===true).map(([id])=>id);
    for(const id of declared) visit(id);
    // Scope to the requested output's dependency closure. Ancillary text
    // branches may be invalid without making the requested media invalid.
    const missing:string[]=[];
    for(const id of reachable) {
        const node=workflow[id] as {class_type:string;inputs:Record<string,unknown>};
        const nodeInputs = node.inputs || {};
        const requiredSpecs = (catalog[node.class_type]?.input?.required || {}) as Record<string, unknown>;
        for(const name of Object.keys(requiredSpecs)) {
            const spec = requiredSpecs[name];
            let satisfied = Object.hasOwn(nodeInputs, name) && nodeInputs[name] != null;
            // COMFY_AUTOGROW_V3 dynamic groups (e.g. TextEncodeQwenImage21 images) submit as
            // expanded child keys "<group>.<child>" (images.image_1), a nested group object, or
            // flat template child names — never a bare [node,slot] link; min:0 groups are optional.
            if (!satisfied && Array.isArray(spec) && typeof spec[0] === "string" && spec[0].includes("AUTOGROW")) {
                const cfg = spec[1] as { template?: { names?: unknown; min?: unknown } } | undefined;
                const namesRaw = cfg?.template?.names;
                const names = Array.isArray(namesRaw)
                    ? namesRaw.filter((n): n is string => typeof n === "string")
                    : [];
                const bare = nodeInputs[name];
                if (bare != null && (Array.isArray(bare) || (typeof bare === "object" && Object.keys(bare as object).length > 0)))
                    satisfied = true;
                for (const child of names) {
                    if (nodeInputs[`${name}.${child}`] != null || nodeInputs[child] != null)
                        satisfied = true;
                }
                const prefix = name + ".";
                for (const inputName of Object.keys(nodeInputs)) {
                    if (inputName.startsWith(prefix) && nodeInputs[inputName] != null)
                        satisfied = true;
                }
                if (cfg?.template?.min === 0)
                    satisfied = true;
            }
            if(!satisfied) missing.push(`节点 ${id} (${node.class_type}) 缺少必填输入 ${name}`);
        }
    }
    if(missing.length) throw new Error("Prompt outputs failed validation: "+missing.join("；"));
    return { workflow, compatibility: "compatible" as const };
}

async function submit(options: SubmitOptions, receiptSignal: AbortSignal, requestError?: (error: unknown) => Error) {
    const prepare = async () => {
        const { workflow } = await prepareComfyPrompt(options);
        options.validatePrepared?.(workflow);
        return JSON.stringify({ prompt: workflow, client_id: options.clientId });
    };
    const send = (body: string) => sendPreparedPrompt(options, body, receiptSignal, requestError);
    // Adjacent jobs may share an in-flight metadata read without serializing a large catalog fetch.
    // Re-check in the runner's turn if another dispatch or retry kept us waiting.
    const body = await prepare();
    const sampledAt = performance.now();
    return options.switchKey
        ? comfyWorkflowSwitch.submitPrepared(options.comfyUrl, options.switchKey, () =>
            performance.now() - sampledAt > 500 ? prepare() : body, send, options.signal)
        : send(body);
}

async function sendPreparedPrompt(options: SubmitOptions, body: string, receiptSignal: AbortSignal, requestError?: (error: unknown) => Error) {
    const attempts = Math.max(1, options.attempts ?? 12);
    const delayMs = Math.max(0, options.delayMs ?? 2500);
    for (let attempt = 1; ; attempt += 1) {
        options.signal.throwIfAborted();
        options.beforeSend?.();
        try {
            const signal = options.receiptTimeoutMs ? AbortSignal.any([receiptSignal, AbortSignal.timeout(options.receiptTimeoutMs)]) : receiptSignal;
            const response = await fetch(`${options.comfyUrl}/prompt`, {
                method: "POST", headers: { "content-type": "application/json" },
                body, signal,
            }).catch(error => { throw requestError ? requestError(error) : error; });
            return await readPromptSubmission(response);
        } catch (error) {
            options.signal.throwIfAborted();
            const code = notSentCode(error);
            if (!code) throw error;
            options.onNotSent?.(error, attempt);
            if (attempt >= attempts) throw Object.assign(new Error(notSentDiagnostic(code)), { code, cause: error });
            await sleep(delayMs, undefined, { signal: options.signal });
        }
    }
}

type ComfyPromptIdentity = { clientId?: string; promptId?: string };

/** ComfyUI /queue 的条目是数组、/history 的条目是带 prompt 数组的对象，统一取 client_id。 */
function comfyPromptIdentity(entry: unknown): ComfyPromptIdentity {
    if (Array.isArray(entry)) {
        const promptId = typeof entry[1] === "string" ? entry[1] as string : undefined;
        const extra = entry[3] && typeof entry[3] === "object" ? entry[3] as Record<string, unknown> : undefined;
        const nested = extra?.extra_data && typeof extra.extra_data === "object" ? extra.extra_data as Record<string, unknown> : undefined;
        const clientId = [extra?.client_id, nested?.client_id].find((value): value is string => typeof value === "string" && !!value);
        return { clientId, promptId };
    }
    if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        const inner = record.prompt;
        const found = comfyPromptIdentity(inner);
        return { ...found, promptId: found.promptId || (typeof record.prompt_id === "string" ? record.prompt_id : undefined) };
    }
    return {};
}

/** A stop must target a live queue entry; an archive is never a reason to interrupt. */
export async function hasQueuedComfyReceipt(url: string, clientId: string, promptId: string, signal: AbortSignal) {
    const response = await fetch(url.replace(/\/+$/, "") + "/queue", {signal, redirect:"error"});
    if (!response.ok) { await response.body?.cancel(); throw new Error("Cannot verify original queue"); }
    const queue = await response.json() as {queue_pending?:unknown[];queue_running?:unknown[]};
    if (!Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)) throw new Error("Incomplete original queue");
    const matches = [...queue.queue_running, ...queue.queue_pending].map(comfyPromptIdentity).filter(x=>x.promptId===promptId);
    return !!promptId && matches.length===1 && matches[0].clientId===clientId;
}

/**
 * 按 client_id（提交时用 taskId）在 /queue 与 /history 里找回 promptId。
 * 这是 unknown 的正解：ComfyUI 侧既接受过就能查到，查不到就是这次提交从未落地。
 */
export async function findComfyPromptByClientId(comfyUrl: string, clientId: string, signal: AbortSignal): Promise<string | undefined> {
    return findMatchingPrompt(comfyUrl, clientId, signal);
}

/** 同一 clientId 可能包含多次提交。已有回执时只认同一 prompt，不能被旧段抢占。 */
export async function findMatchingPrompt(comfyUrl: string, clientId: string, signal: AbortSignal, expected?: string): Promise<string | undefined> {
    return (await lookupComfyPrompt(comfyUrl, clientId, signal, expected ? { promptId: expected } : undefined))?.promptId;
}

export type ComfyPromptMatch = { promptId: string; item?: Record<string, any> };

/** 恢复轮询可以直接消费核对到的那一条历史，不能只返回 ID 再等一个永远 404 的详情端点。 */
export async function lookupComfyPrompt(
    comfyUrl: string, clientId: string, signal: AbortSignal,
    target?: { promptId: string; detailMissing?: boolean; requireExactHistoryForMiss?: boolean },
): Promise<ComfyPromptMatch | undefined> {
    const expected = target?.promptId;
    const base = comfyUrl.replace(/\/+$/, "");
    const queueResponse = await fetch(`${base}/queue`, { signal });
    if (!queueResponse.ok) {
        await queueResponse.body?.cancel().catch(() => {});
        throw new Error(`ComfyUI /queue failed: HTTP ${queueResponse.status}`);
    }
    const queue = await queueResponse.json() as { queue_running?: unknown[]; queue_pending?: unknown[] };
    const candidates: ComfyPromptMatch[] = [];
    for (const entry of [...(queue.queue_running || []), ...(queue.queue_pending || [])]) {
        const identity = comfyPromptIdentity(entry);
        if (identity.clientId === clientId && identity.promptId && (!expected || identity.promptId === expected)) {
            if (expected) return { promptId: identity.promptId };
            candidates.push({ promptId: identity.promptId });
        }
    }
    if (candidates.length) {
        if (new Set(candidates.map(c => c.promptId)).size !== 1) throw new Error("原任务对应多个排队回执");
        return candidates[0];
    }
    signal.throwIfAborted();
    // 已有回执的重启/离线恢复必须直查该次提交。最近 200 条不含它，不能证明没有结果。
    const recent = `${base}/history?max_items=200`;
    const detail = expected && !target?.detailMissing;
    let readExactHistory = !!detail;
    let historyResponse = await fetch(detail ? `${base}/history/${encodeURIComponent(expected)}` : recent, { signal });
    if (detail && historyResponse.status === 404) {
        // 兼容只实现列表端点的实例，仍然必须同时匹配任务和该段回执。
        await historyResponse.body?.cancel().catch(() => {});
        readExactHistory = false;
        historyResponse = await fetch(recent, { signal });
    }
    if (!historyResponse.ok) {
        await historyResponse.body?.cancel().catch(() => {});
        throw new Error(`ComfyUI /history failed: HTTP ${historyResponse.status}`);
    }
    const history = await historyResponse.json() as Record<string, Record<string, any>>;
    const entries = expected ? [[expected, exactHistoryEntry(history, expected)]] as const : Object.entries(history || {});
    for (const [promptId, item] of entries) {
        if (!item) continue;
        const identity = comfyPromptIdentity(item);
        if (identity.clientId !== clientId) continue;
        if (expected && (identity.promptId !== expected || (item.prompt_id != null && item.prompt_id !== expected))) continue;
        // 不让整个工作流、输入和历史列表驻留在长期观察器中。
        if (identity.promptId !== promptId || (item.prompt_id != null && item.prompt_id !== promptId)) continue;
        const match = { promptId, item: { status: item.status, outputs: item.outputs } };
        if (expected) return match;
        candidates.push(match);
    }
    if (candidates.length > 1) throw new Error("原任务对应多个历史回执，不能确定唯一执行");
    if (candidates.length === 1) return candidates[0];
    if (target?.requireExactHistoryForMiss && !readExactHistory) {
        throw new Error("ComfyUI recent history cannot establish the result of this exact submission");
    }
    // 不完整的队列或异常响应不能证明已提交任务不存在。
    if (expected && (!Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)
        || !history || typeof history !== "object" || Array.isArray(history) || Object.hasOwn(history, "error"))) {
        throw new SyntaxError("ComfyUI 任务核对响应不完整");
    }
    return undefined;
}

/** Read the exact submitted prompt's history without turning transport failures into task failures. */
export async function readComfyHistory(comfyUrl: string, promptId: string, signal: AbortSignal): Promise<ComfyHistoryRead> {
    if (signal.aborted) throw new Error("任务已取消");
    let response: Response;
    const request = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    try {
        response = await fetch(`${comfyUrl}/history/${encodeURIComponent(promptId)}`, { signal: request });
    } catch (error) {
        if (signal.aborted) throw error;
        const unavailableCode = unavailableComfyNetworkCode(error);
        if (unavailableCode) return { kind: "unavailable", code: unavailableCode };
        if (request.aborted || isTransientComfyNetworkError(error)) return { kind: "retry" };
        throw error;
    }
    if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: "missing" };
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (isRetryableComfyHttpStatus(response.status)) return { kind: "retry" };
        throw new Error(`ComfyUI /history failed: HTTP ${response.status}`);
    }
    try {
        return { kind: "history", history: await response.json() as Record<string, any> };
    } catch (error) {
        if (signal.aborted) throw error;
        if (request.aborted || error instanceof SyntaxError || isTransientComfyNetworkError(error)) return { kind: "retry" };
        throw error;
    }
}

/** 有界重试：输出可能尚未落盘；临时服务错误也不能伪装成成功媒体。 */
async function fetchWithRetry(url: string, signal: AbortSignal, attempts = 4, delayMs = 400): Promise<Response> {
    let lastError: unknown;
    for (let i = 0; i < attempts; i += 1) {
        if (signal.aborted) throw new Error("任务已取消");
        try {
            const res = await fetch(url, { signal });
            if (res.ok) return res;
            if (isRetryableComfyHttpStatus(res.status) && i < attempts - 1) {
                await res.body?.cancel().catch(() => undefined);
                await sleep(delayMs, undefined, { signal });
                continue;
            }
            return res;
        } catch (error) {
            if (signal.aborted) throw new Error("任务已取消");
            lastError = error;
            if (i < attempts - 1) await sleep(delayMs, undefined, { signal });
        }
    }
    if (lastError) throw lastError;
    throw new Error(`fetch ${url} 失败`);
}

export type CollectedMedia = { url: string; storageKey?: string; mimeType: string; filename: string; sourceUrl?: string };

export function outputFiles(outputs: Record<string, any>): Record<string, any>[] {
    // 对齐旧版 Python 项目的做法：递归遍历 outputs 的所有键，收集任何带 filename 的条目，
    // 不局限于 images/gifs/videos 三个固定键——自定义节点（rgthree 的 a_images/b_images、
    // 各类 Save 节点的自定义键）也能被捞起。仅按 filename+subfolder+type 去重。
    const seen = new Set<string>();
    const items: Array<Record<string, any>> = [];
    const visit = (value: any) => {
        if (!value) return;
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (typeof value !== "object") return;
        if (typeof value.filename === "string" && value.filename) {
            // LoadImage/LoadVideo 等节点会把输入素材以 type=input 写进 history outputs。
            // 一采缓存也位于 input/infinite-canvas-cache/output，不能因目录名含 output 就当成精修结果；
            // 只保留确实来自 H3 VHS `infinite-canvas/output` 子目录的特殊输出。
            const outputType = String(value.type || "").trim().toLowerCase();
            const subfolder = String(value.subfolder || "");
            const isH3VideoOutput = /\.(mp4|webm|mov|m4v|mkv)$/i.test(String(value.filename)) && /(^|[\\/])infinite-canvas[\\/]output([\\/]|$)/i.test(subfolder);
            if (outputType === "input" && !isH3VideoOutput) return;
            const key = JSON.stringify([value.filename, value.subfolder || "", value.type || "output"]);
            if (!seen.has(key)) { seen.add(key); items.push({ filename: value.filename, subfolder: String(value.subfolder || ""), type: String(value.type || "output") }); }
            return;
        }
        Object.values(value).forEach(visit);
    };
    visit(outputs);
    return items;
}

export async function collectOutputMedia(outputs: Record<string, any>, baseUrl: string, mediaStore: MediaStore, signal: AbortSignal): Promise<CollectedMedia[]> {
    return Promise.all(outputFiles(outputs).map(async (item) => {
        const query = new URLSearchParams({ filename: String(item.filename), subfolder: String(item.subfolder || ""), type: String(item.type || "output") });
        const sourceUrl = `${baseUrl}/view?${query.toString()}`;
        const response = await fetchWithRetry(sourceUrl, signal);
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`ComfyUI 输出归档失败：HTTP ${response.status}，文件 ${String(item.filename)}`);
        }
        const noMedia = () => new Error(`ComfyUI 输出没有媒体数据：${String(item.filename)}`);
        if (!response.body) throw noMedia();
        // 不能只看 HTTP 200 或 Content-Length：分块传输也可能是空流。等首块再入库，不缓冲整段视频。
        const source = Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream);
        await once(source, "readable");
        if (signal.aborted) { source.destroy(); signal.throwIfAborted(); }
        if (!source.readableLength) {
            source.destroy();
            throw noMedia();
        }
        const stored = await mediaStore.storeStream(source, { name: String(item.filename), mimeType: mimeForOutput(item), category: "output" });
        return { url: mediaStore.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, filename: String(item.filename), sourceUrl };
    }));
}

function mimeForOutput(item: Record<string, any>) {
    const name = String(item.filename || "").toLowerCase();
    if (/\.(mp4|webm|mov|m4v|mkv)$/.test(name)) return "video/mp4";
    if (/\.wav$/.test(name)) return "audio/wav";
    if (/\.flac$/.test(name)) return "audio/flac";
    if (/\.ogg$/.test(name)) return "audio/ogg";
    if (/\.opus$/.test(name)) return "audio/opus";
    if (/\.aac$/.test(name)) return "audio/aac";
    if (/\.m4a$/.test(name)) return "audio/mp4";
    if (/\.mp3$/.test(name)) return "audio/mpeg";
    if (/\.gif$/.test(name)) return "image/gif";
    return "image/png";
}
