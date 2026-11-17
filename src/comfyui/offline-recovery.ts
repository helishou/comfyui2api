/**
 * ComfyUI 掉线观察：引擎判失败前，先确认 ComfyUI 只是重启/瞬断，还是这次执行真的没了。
 *
 * 背景：`/history` 一返回 unavailable（ECONNREFUSED 等）就立刻判失败，会导致
 * 「ComfyUI 已经跑完、只是这一刻连不上」被记成失败，用户重跑又要再加载一遍大模型。
 * 这里抽出可测的观察循环：按 clientId 周期复查，能接回原执行就继续等结果。
 */

export type OfflineRecovery =
    | { kind: "reclaimed"; promptId: string; waitedMs: number }
    | { kind: "gone" }
    | { kind: "unavailable" };

export type OfflineRecoveryOptions = {
    /** 按 clientId 去 ComfyUI 找 promptId；找不到返回 undefined，连不上则抛错。 */
    probe: (clientId: string, signal: AbortSignal) => Promise<string | undefined>;
    clientId: string;
    /** 已提交的 promptId，仅用于事件与错误文案。 */
    promptId: string;
    signal: AbortSignal;
    graceMs?: number;
    pollMs?: number;
    onOffline?: (info: { clientId: string; promptId: string; graceMs: number }) => void;
    onReclaimed?: (info: { clientId: string; promptId: string; waitedMs: number }) => void;
};

export const DEFAULT_OFFLINE_GRACE_MS = 90_000;
export const MIN_OFFLINE_GRACE_MS = 10_000;
export const MAX_OFFLINE_GRACE_MS = 10 * 60_000;
export const DEFAULT_OFFLINE_POLL_MS = 5_000;

/**
 * 掉线观察窗口可配：`COMFY_OFFLINE_GRACE_MS`（10s~10min）。
 * 窗口越长越不怕 ComfyUI 重启，但真死掉的任务判失败也越慢。
 */
export function resolveComfyOfflineGraceMs(raw: unknown): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_OFFLINE_GRACE_MS;
    return Math.max(MIN_OFFLINE_GRACE_MS, Math.min(MAX_OFFLINE_GRACE_MS, Math.round(value)));
}

/** 观察间隔可配：`COMFY_OFFLINE_POLL_MS`（1s~30s），默认 5s。 */
export function resolveComfyOfflinePollMs(raw: unknown): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_OFFLINE_POLL_MS;
    return Math.max(1_000, Math.min(30_000, Math.round(value)));
}

function isTransportError(error: unknown) {
    if (error instanceof SyntaxError) return true;
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
        const item = current as { code?: unknown; message?: unknown; cause?: unknown };
        if (typeof item.code === "string" && /ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR/.test(item.code)) return true;
        if (typeof item.message === "string" && /fetch failed|socket hang up|network error|connection reset|connection refused|ECONN|ETIMEDOUT|timed? out|terminated|EAI_AGAIN|UND_ERR_/i.test(item.message)) return true;
        current = item.cause;
    }
    return false;
}

export async function observeComfyOfflineRecovery(options: OfflineRecoveryOptions): Promise<OfflineRecovery> {
    const graceMs = options.graceMs ?? DEFAULT_OFFLINE_GRACE_MS;
    const pollMs = options.pollMs ?? DEFAULT_OFFLINE_POLL_MS;
    options.onOffline?.({ clientId: options.clientId, promptId: options.promptId, graceMs });
    const started = Date.now();
    while (Date.now() - started < graceMs) {
        if (options.signal.aborted) return { kind: "unavailable" };
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        if (options.signal.aborted) return { kind: "unavailable" };
        try {
            const found = await options.probe(options.clientId, options.signal);
            if (found) {
                const waitedMs = Date.now() - started;
                options.onReclaimed?.({ clientId: options.clientId, promptId: found, waitedMs });
                return { kind: "reclaimed", promptId: found, waitedMs };
            }
            // 连得上但队列/history 里都没有这个 clientId：重启清空了队列，这次执行没有产出。
            return { kind: "gone" };
        } catch (error) {
            if (options.signal.aborted) return { kind: "unavailable" };
            if (!isTransportError(error)) throw error;
        }
    }
    return { kind: "unavailable" };
}
