import os from "node:os";

/**
 * 自定义协调调用：引擎在生命周期节点触发用户配置的 HTTP 调用（仅限同机回环地址）。
 * before 在启动引擎/提交任务前触发；after 在引擎任务结束、冷却期已过且空闲内存达到
 * 阈值后触发（阈值需覆盖对端载入峰值与看门狗余量）。before 未成功不触发 after；
 * 引擎不解释调用内容，也不知道对端是什么服务；任何失败只记日志，绝不阻断引擎。
 */

export type CallSpec = { method: "GET" | "POST"; url: string; headers?: Record<string, string>; body?: string; timeoutMs?: number };
export type CustomCalls = { enabled: boolean; freeRamGb: number; before?: CallSpec; after?: CallSpec };
export type CallsState = "idle" | "active" | "calling-after";

export const defaultCustomCalls: CustomCalls = { enabled: false, freeRamGb: 40 };

const beforeTimeoutMs = 10_000;
const afterTimeoutMs = 300_000;
const cooldownMs = 120_000;
const pollMs = 30_000;
const failureBackoffMs = 60_000;

type Options = {
    settings: () => CustomCalls | undefined;
    hasWork: () => boolean;
    /** 注入点：测试替换 fetch / 时钟 / 空闲内存读取。 */
    fetchImpl?: typeof fetch;
    freemem?: () => number;
    now?: () => number;
    log?: (line: string) => void;
};

export function createCustomCalls(options: Options) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const freemem = options.freemem ?? (() => os.freemem());
    const now = options.now ?? Date.now;
    const note = options.log ? (line: string) => options.log!(`[custom-calls] ${line}`) : () => {};

    let state: CallsState = "idle";
    let firedAt = 0;
    let failedUntil = 0;
    let timer: ReturnType<typeof setInterval> | undefined;

    async function fire(spec: CallSpec, which: "before" | "after", fallbackTimeout: number): Promise<boolean> {
        try {
            const headers: Record<string, string> = { ...(spec.headers ?? {}) };
            if (spec.body !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")) {
                headers["content-type"] = "application/json";
            }
            const response = await fetchImpl(spec.url, {
                method: spec.method, headers,
                ...(spec.body === undefined ? {} : { body: spec.body }),
                signal: AbortSignal.timeout(spec.timeoutMs ?? fallbackTimeout), redirect: "error",
            });
            const ok = response.ok;
            await response.body?.cancel().catch(() => {});
            if (!ok) note(`${which} 调用被拒（HTTP ${response.status}）：${spec.url}`);
            return ok;
        } catch (error) {
            note(`${which} 调用异常：${String(error)}`);
            return false;
        }
    }

    function schedulePoll() {
        if (timer) return;
        timer = setInterval(() => { void tick(); }, pollMs);
        timer.unref?.();
    }

    async function tick() {
        if (state !== "active") return;
        try {
            const cfg = options.settings();
            if (!cfg?.after) return;
            if (options.hasWork()) return;
            if (now() - firedAt < cooldownMs) return;
            if (freemem() / 2 ** 30 < cfg.freeRamGb) return;
            state = "calling-after";
            const ok = await fire(cfg.after, "after", afterTimeoutMs);
            // after 调用途中新任务到达会重新触发 before 并把状态切回 active；
            // 迟到的结果不得清掉这一轮协调。after 失败即结束本轮，等下次 before 重新开启。
            if (state === "calling-after") { state = ok ? "idle" : "idle"; if (timer) { clearInterval(timer); timer = undefined; } }
        } catch (error) { note(`恢复检查失败：${String(error)}`); }
    }

    /** 启动/提交任务前触发 before（幂等：本轮已成功则不重复）。失败进入退避，绝不抛错。 */
    async function fireBefore(): Promise<void> {
        const cfg = options.settings();
        if (!cfg?.enabled || !cfg.before) return;
        if (state === "active") return;
        if (state === "calling-after") {
            // after 载入途中又来任务：重新触发 before（对端自行决定如何打断），回到本轮协调。
            const ok = await fire(cfg.before, "before", beforeTimeoutMs);
            if (ok) { state = "active"; firedAt = now(); }
            return;
        }
        if (now() < failedUntil) return;
        const ok = await fire(cfg.before, "before", beforeTimeoutMs);
        if (!ok) { failedUntil = now() + failureBackoffMs; return; }
        state = "active"; firedAt = now();
        note(`before 已触发（${cfg.before.url}），等待任务结束与内存窗口`);
        schedulePoll();
    }

    return {
        fireBefore,
        get state() { return state; },
        dispose() { if (timer) { clearInterval(timer); timer = undefined; } },
    };
}