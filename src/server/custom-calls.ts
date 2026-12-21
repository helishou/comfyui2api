/**
 * 自定义协调调用：引擎在生命周期点触发用户配置的 HTTP 调用（仅限同机回环地址）。
 * before 在启动引擎/提交任务前触发；after 在任务到达终态时触发。
 * 引擎不做任何资源判断——没有 RAM 轮询、没有阈值、没有冷却期：
 * 载不载由对端（如 strata router 的 /router/load 内存闸门）当场决定，
 * 失败只记日志，等用户手动恢复（如托盘「聊天模式」）。
 * 引擎不解释调用内容，也不知道对端是什么服务。
 */

export type CallSpec = { method: "GET" | "POST"; url: string; timeoutMs?: number };
export type CustomCalls = { enabled: boolean; before?: CallSpec; after?: CallSpec };
export type CallsState = "idle" | "active" | "calling-after";

export const defaultCustomCalls: CustomCalls = { enabled: false };

const beforeTimeoutMs = 10_000;
// 载入类调用同步阻塞至载入完成（strata 模型载入 30-60s+），after 的超时给足。
const afterTimeoutMs = 300_000;
// 退避只给端点不可用类失败（传输错误/超时/5xx）：避免每次启动/任务都去锤一个死端点。
// 4xx 明确拒绝不进退避（条件会变，见 fireBefore）。
const failureBackoffMs = 60_000;

type Options = {
    settings: () => CustomCalls | undefined;
    /** 注入点：测试替换 fetch / 时钟。 */
    fetchImpl?: typeof fetch;
    now?: () => number;
    log?: (line: string) => void;
};

export function createCustomCalls(options: Options) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const now = options.now ?? Date.now;
    const note = options.log ? (line: string) => options.log!(`[custom-calls] ${line}`) : () => {};

    let state: CallsState = "idle";
    let failedUntil = 0;

    async function fire(spec: CallSpec, which: "before" | "after", fallbackTimeout: number): Promise<{ ok: boolean; detail: string; status?: number; transport?: boolean }> {
        try {
            const response = await fetchImpl(spec.url, {
                method: spec.method,
                signal: AbortSignal.timeout(spec.timeoutMs ?? fallbackTimeout), redirect: "error",
            });
            let detail = `HTTP ${response.status}`;
            try {
                const text = (await response.text()).slice(0, 200);
                if (text) {
                    try {
                        const parsed = JSON.parse(text) as { detail?: unknown; error?: { message?: unknown } };
                        const message = parsed.detail ?? parsed.error?.message;
                        if (typeof message === "string" && message) detail = message;
                    } catch { detail = text; }
                }
            } catch { /* 响应体读不出就用状态码 */ }
            if (!response.ok) note(`${which} 调用被拒：${detail}`);
            return { ok: response.ok, detail, status: response.status };
        } catch (error) {
            const detail = String(error);
            note(`${which} 调用异常：${detail}`);
            return { ok: false, detail, transport: true };
        }
    }

    /** 启动/提交任务前触发 before（幂等：本轮已成功不重发）。失败进入退避。绝不抛错。 */
    async function fireBefore(): Promise<void> {
        const cfg = options.settings();
        if (!cfg?.enabled || !cfg.before) return;
        if (state === "active") return;
        if (state === "calling-after") {
            // after 载入途中又来任务：重发 before（对端自决如何打断），回到本轮协调。
            const { ok } = await fire(cfg.before, "before", beforeTimeoutMs);
            if (ok) state = "active";
            return;
        }
        if (now() < failedUntil) return;
        const result = await fire(cfg.before, "before", beforeTimeoutMs);
        if (!result.ok) {
            // 退避只给端点不可用（传输错误/超时/5xx）。4xx 是对端的明确拒绝（如 strata 409
            // 「没有载入的模型」）：条件可能已变（比如模型刚被托盘载上），不退避、只记日志，
            // 下轮任务照常重试——否则 before 被跳过，tela 任务会和已载模型抢卡。
            if (result.transport || (result.status ?? 0) >= 500) failedUntil = now() + failureBackoffMs;
            return;
        }
        state = "active";
        note(`before 已触发（${cfg.before.url}），等待任务终态触发 after`);
    }

    /** 任务终态时触发 after。配对保证：只有本轮 before 成功才触发（不恢复没卸掉的东西）。 */
    async function fireAfter(): Promise<void> {
        const cfg = options.settings();
        if (state !== "active" || !cfg?.after) return;
        state = "calling-after";
        const { ok, detail } = await fire(cfg.after, "after", afterTimeoutMs);
        // after 调用途中 before 被重发时状态已被抢回；迟到的结果不覆盖。
        if (state !== "calling-after") return;
        state = "idle";
        if (ok) note(`after 已触发（${cfg.after.url}），本轮协调结束`);
        else note(`after 未成功（${detail}）——对端判定暂不载入时由用户手动恢复（如托盘聊天模式）`);
    }

    return {
        fireBefore,
        fireAfter,
        get state() { return state; },
    };
}