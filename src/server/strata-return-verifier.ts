/**
 * Strata 8080 /router/load 的只读完成核验。
 *
 * /router/load 同步执行载入，并把每次结果（含 HH:MM:SS 本地时刻、ok、model）写进
 * /status 的 last_load；inflight 表示还有请求在途。因此 after 超时/断流/202/5xx 后，
 * 只要 /status 显示本次 after 发起之后有一次成功载入且无在途请求，就能证明对端已完成，
 * 无需重发 after、也无需人工确认。证据不足一律返回 false，保持保守暂停。
 */

import type { ReturnVerifier } from "./custom-calls.js";

type StatusPayload = {
    inflight?: unknown;
    last_load?: { at?: unknown; ok?: unknown; model?: unknown } | null;
    target?: unknown;
};

/** /status 的 last_load.at 只有秒级本地时刻，容许 2 秒时钟/精度误差。 */
const CLOCK_SKEW_MS = 2_000;
/** 超过 10 分钟的载入记录不再当作本次 after 的证据。 */
const MAX_STATUS_AGE_MS = 10 * 60_000;

function parseLocalClock(raw: unknown, now: number): number | undefined {
    if (typeof raw !== "string") return undefined;
    const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(raw.trim());
    if (!match) return undefined;
    const hour = Number(match[1]), minute = Number(match[2]), second = Number(match[3]);
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    const date = new Date(now);
    const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    let ms = midnight + (hour * 3600 + minute * 60 + second) * 1000;
    if (ms > now + 60_000) ms -= 86_400_000; // 跨午夜的昨夜记录
    return ms;
}

export function createStrataReturnVerifier(
    fetchImpl: typeof fetch = fetch,
    now: () => number = Date.now,
): ReturnVerifier {
    return async ({ startedAt, after, signal }) => {
        if (!after) return false;
        let url: URL;
        try { url = new URL(after.url); } catch { return false; }
        if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)
            || url.pathname !== "/router/load") return false;
        try {
            const response = await fetchImpl(new URL("/status", url.origin), {
                method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), redirect: "error",
            });
            if (!response.ok) return false;
            const data = await response.json() as StatusPayload;
            if (data?.inflight !== 0 || !data.last_load || data.last_load.ok !== true) return false;
            if (typeof data.target !== "string" || !data.target || data.last_load.model !== data.target) return false;
            const at = parseLocalClock(data.last_load.at, now());
            if (at === undefined) return false;
            const current = now();
            if (at < current - MAX_STATUS_AGE_MS || at > current + 60_000) return false;
            if (startedAt > 0 && at < startedAt - CLOCK_SKEW_MS) return false;
            return true;
        } catch {
            return false;
        }
    };
}
