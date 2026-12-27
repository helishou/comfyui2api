/**
 * 自定义协调调用：引擎在生命周期点触发用户配置的 HTTP 调用（仅限同机回环地址）。
 * before 在启动引擎/提交任务前触发；after 在任务到达终态时触发。
 * 引擎不做任何资源判断——没有 RAM 轮询、没有阈值、没有冷却期：
 * 载不载由对端（如 strata router 的 /router/load 内存闸门）当场决定，
 * 失败只记日志，等用户手动恢复（如托盘「聊天模式」）。
 * 引擎不解释调用内容，也不知道对端是什么服务。
 */

import { randomUUID } from "node:crypto";

export type CallSpec = { method: "GET" | "POST"; url: string; timeoutMs?: number };
export type CustomCalls = { enabled: boolean; before?: CallSpec; after?: CallSpec };
export type CustomCallRecord = {
    phase: "before" | "after";
    method: CallSpec["method"];
    url: string;
    outcome: "accepted" | "rejected" | "unknown";
    status?: number;
    durationMs: number;
    /** 响应体摘要（最多 200 字符）或异常说明，便于在任务执行记录里核对调用结果。 */
    detail?: string;
};
export type CallsState = "idle" | "active" | "calling-after" | "after-unknown";

export const defaultCustomCalls: CustomCalls = { enabled: false };

// unload 类 before 会同步停模型、释放显存，实测可到 9-10s；10s 上限会把已完成的卸载误判为超时，状态未进 active，整批跑完也不会补发 after 还原。
const beforeTimeoutMs = 30_000;
// 载入类调用同步阻塞至载入完成（strata 模型载入 30-60s+），after 的超时给足。
const afterTimeoutMs = 300_000;
// 退避只给端点不可用类失败（传输错误/超时/5xx）：避免每次启动/任务都去锤一个死端点。
// 4xx 明确拒绝不进退避（条件会变，见 fireBefore）。
const failureBackoffMs = 60_000;
// 受管引擎退出后内存回收可能滞后于进程退出，几秒内触发内存闸门；仅对明确「载入未开始」的 503 有界重试。
const gateRefusalRetryMs = 2_000;
const gateRefusalMaxRetries = 3;

type Options = {
    settings: () => CustomCalls | undefined;
    /** Written before dispatch; after restart, never assume the peer has finished. */
    pendingReturn?: { read(): string | undefined; write(id: string | undefined): void };
    /** 注入点：测试替换 fetch / 时钟。 */
    fetchImpl?: typeof fetch;
    now?: () => number;
    gateRetryDelayMs?: number;
    log?: (line: string) => void;
    onCall?: (record: CustomCallRecord) => void;
};

// 503 一般是「网关可能已开始载入」的过载信号，必须保守锁住；
// 但 strata 内存闸门会在载入开始前直接回 503 + "free RAM ... < ... needed to load"，
// 与 409「没有已载入的模型」同属明确拒绝，不是完成状态未知。
const definiteLoadRefusal = (status: number | undefined, detail: string): boolean =>
    status === 503 && /free RAM|needed to load/i.test(detail);

export function createCustomCalls(options: Options) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const now = options.now ?? Date.now;
    const note = options.log ? (line: string) => options.log!(`[custom-calls] ${line}`) : () => {};

    let returnId = options.pendingReturn?.read();
    let state: CallsState = returnId ? "after-unknown" : "idle";
    let failedUntil = 0;
    let beforeFlight: Promise<void> | undefined;
    let afterFlight: Promise<void> | undefined;
    function setReturnId(id: string | undefined) {
        options.pendingReturn?.write(id);
        returnId = id;
    }

    async function fire(spec: CallSpec, which: "before" | "after", fallbackTimeout: number): Promise<{ ok: boolean; detail: string; status?: number; transport?: boolean }> {
        const startedAt = now();
        const record = (result: { ok: boolean; detail: string; status?: number; transport?: boolean; responseBody?: string }) => {
            let url = "local HTTP endpoint";
            try { const parsed = new URL(spec.url); url = parsed.origin + parsed.pathname; } catch { /* validated settings */ }
            const detail = result.transport ? result.detail
                : result.detail !== `HTTP ${result.status}` ? result.detail : result.responseBody || result.detail;
            const outcome = result.transport || [202, 408, 429].includes(result.status ?? 0)
                || ((result.status ?? 0) >= 500 && !definiteLoadRefusal(result.status, detail))
                ? "unknown" as const : result.ok ? "accepted" as const : "rejected" as const;
            try { options.onCall?.({ phase: which, method: spec.method, url, outcome, ...(result.status === undefined ? {} : { status: result.status }), durationMs: Math.max(0, now() - startedAt), ...(detail ? { detail } : {}) }); }
            catch { /* diagnostics must not affect the call lifecycle */ }
        };
        try {
            const response = await fetchImpl(spec.url, {
                method: spec.method,
                signal: AbortSignal.timeout(spec.timeoutMs ?? fallbackTimeout), redirect: "error",
            });
            let detail = `HTTP ${response.status}`;
            let responseBody = "";
            try {
                const text = (await response.text()).slice(0, 200);
                responseBody = text;
                if (text) {
                    try {
                        const parsed = JSON.parse(text) as { detail?: unknown; error?: { message?: unknown } };
                        const message = parsed.detail ?? parsed.error?.message;
                        if (typeof message === "string" && message) detail = message;
                    } catch { detail = text; }
                }
            } catch (error) {
                // Headers alone do not prove completion when the response stream broke.
                if (which === "after") throw error;
            }
            if (!response.ok) note(`${which} 调用被拒：${detail}`);
            const result = { ok: response.ok, detail, status: response.status, responseBody };
            record(result);
            return result;
        } catch (error) {
            const detail = String(error);
            note(`${which} 调用异常：${detail}`);
            const result = { ok: false, detail, transport: true };
            record(result);
            return result;
        }
    }

    /** Wait for after to settle, then re-read the current configuration. Each burst shares one before. */
    function fireBefore(): Promise<void> {
        if (beforeFlight) return beforeFlight;
        async function admit() {
            const cfg = options.settings();
            if (!cfg?.enabled) return;
            if (state === "after-unknown") throw new UnknownHandoffError();
            if (!cfg.before) { if (cfg.after) state = "active"; return; }
            if (state === "active" || now() < failedUntil) return;
            const result = await fire(cfg.before, "before", beforeTimeoutMs);
            if (result.ok) {
                failedUntil = 0;
                state = "active";
                note(`before 已触发（${cfg.before.url}），等待任务终态触发 after`);
            } else if (result.transport || (result.status ?? 0) >= 500) {
                failedUntil = now() + failureBackoffMs;
            }
        }
        beforeFlight = (afterFlight ? afterFlight.then(admit) : admit()).finally(() => { beforeFlight = undefined; });
        return beforeFlight;
    }

    function fireAfter(): Promise<void> {
        if (afterFlight) return afterFlight;
        const cfg = options.settings();
        if (state !== "active" || !cfg?.enabled || !cfg.after) return Promise.resolve();
        const spec = cfg.after;
        try { setReturnId(randomUUID()); }
        catch (error) {
            note(`无法保存交接记录，未发送 after（${String(error)}）`);
            return Promise.resolve();
        }
        state = "calling-after";
        afterFlight = (async () => {
            let result = await fire(spec, "after", afterTimeoutMs);
            const delayMs = options.gateRetryDelayMs ?? gateRefusalRetryMs;
            for (let attempt = 1; attempt <= gateRefusalMaxRetries && definiteLoadRefusal(result.status, result.detail); attempt++) {
                note(`after 被内存闸门拒绝（${result.detail}）；${Math.round(delayMs / 1000)} s 后重试 ${attempt}/${gateRefusalMaxRetries}`);
                await new Promise(resolve => setTimeout(resolve, delayMs));
                result = await fire(spec, "after", afterTimeoutMs);
            }
            // Gateways can report timeout/overload after the peer has started loading.
            // 202 also reports acceptance, not completion. No timed automatic retry for those.
            // Only an explicit pre-load refusal (free RAM below the gate) ends the cycle like 409.
            if (result.transport || [202, 408, 429].includes(result.status ?? 0)
                || ((result.status ?? 0) >= 500 && !definiteLoadRefusal(result.status, result.detail))) {
                state = "after-unknown";
                note(`after 结果未确认（${result.detail}）；已暂停自动交接，请确认对端操作结束后解除暂停`);
                return;
            }
            try { setReturnId(undefined); }
            catch (error) {
                state = "after-unknown";
                note(`无法保存 after 终态（${String(error)}）；已暂停自动交接`);
                return;
            }
            state = "idle";
            if (result.ok) note(`after 已触发（${spec.url}），本轮协调结束`);
            else note(`after 未成功（${result.detail}）——对端拒绝时请按需手动恢复`);
        })().finally(() => { afterFlight = undefined; });
        return afterFlight;
    }

    return {
        fireBefore, fireAfter,
        get state() { return state; },
        get pendingReturnId() { return state === "after-unknown" ? returnId : undefined; },
        confirmReturn(id: string) {
            if (state !== "after-unknown" || !id || id !== returnId) return false;
            setReturnId(undefined);
            state = "idle";
            note("已确认本次 after 对端操作结束，解除暂停；下次提交才会触发 before");
            return true;
        },
    };
}

export class UnknownHandoffError extends Error {
    constructor() { super("上一轮 after 的完成状态未知，本次未提交。请在对端确认操作结束后，到通用引擎调用面板解除暂停，再重试。"); }
}
