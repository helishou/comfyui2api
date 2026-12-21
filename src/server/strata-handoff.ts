import os from "node:os";

/**
 * Strata 让卡：Tela 引擎驻留内存约 41GB，与本地 Strata 模型（约 21GB）并存会把整机 RAM
 * 推过看门狗阈值导致 Tela 被杀。开启后：启动/使用 Tela 前卸载 Strata 模型，Tela 任务结束
 * 且空闲内存足够（覆盖 Strata 载入峰 + 看门狗余量）时再恢复。只恢复本模块卸载的模型；
 * 任何 router 故障都不阻断引擎，只记录日志。
 */

export type StrataHandoffSettings = { enabled: boolean; routerUrl: string; minFreeRamGb: number };
export type StrataHandoffState = "idle" | "unloaded" | "restoring";

export const defaultStrataHandoff: StrataHandoffSettings = { enabled: false, routerUrl: "http://127.0.0.1:8080", minFreeRamGb: 40 };

type Options = {
    settings: () => StrataHandoffSettings;
    hasWork: () => boolean;
    /** 注入点：测试替换 fetch / 时钟 / 空闲内存读取。 */
    fetchImpl?: typeof fetch;
    freemem?: () => number;
    now?: () => number;
    cooldownMs?: number;
    pollMs?: number;
    log?: (line: string) => void;
};

export function createStrataHandoff(options: Options) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const freemem = options.freemem ?? (() => os.freemem());
    const now = options.now ?? Date.now;
    const log = options.log ?? (() => {});
    const cooldownMs = options.cooldownMs ?? 120_000;
    const pollMs = options.pollMs ?? 30_000;
    // router 不可达时的退避窗口：避免每次启动/提交都白等超时（未安装 Strata 的用户）。
    const failureBackoffMs = 60_000;

    let state: StrataHandoffState = "idle";
    let restoreModel: string | null = null;
    let unloadedAt = 0;
    let routerDownUntil = 0;
    let timer: ReturnType<typeof setInterval> | undefined;

    const router = (cfg: StrataHandoffSettings, path: string, init: RequestInit = {}, timeoutMs: number) =>
        fetchImpl(cfg.routerUrl + path, { ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    const json = async (response: Response) => { try { return await response.json(); } catch { return null; } };
    const note = (line: string) => log(`[strata-handoff] ${line}`);

    function schedulePoll() {
        if (timer) return;
        timer = setInterval(() => { void tick(); }, pollMs);
        timer.unref?.();
    }

    async function tick() {
        if (state !== "unloaded") return;
        try {
            const cfg = options.settings();
            if (options.hasWork()) return;
            if (now() - unloadedAt < cooldownMs) return;
            if (freemem() / 2 ** 30 < cfg.minFreeRamGb) return;
            await restore(cfg);
        } catch (error) { note(`恢复检查失败：${String(error)}`); }
    }

    async function restore(cfg: StrataHandoffSettings) {
        const model = restoreModel;
        if (!model) { state = "idle"; return; }
        state = "restoring";
        try {
            const response = await router(cfg, "/router/switch", {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }),
            }, 300_000);
            if (!response.ok) { await response.body?.cancel(); note(`恢复 ${model} 失败：router 返回 ${response.status}`); }
            else {
                note(`已恢复 ${model}`);
                try {
                    const probe = await router(cfg, "/v1/chat/completions", {
                        method: "POST", headers: { "content-type": "application/json" },
                        body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 64 }),
                    }, 30_000);
                    if (!probe.ok) { await probe.body?.cancel(); note(`恢复后探针未通过（HTTP ${probe.status}），请核对 Strata 状态`); }
                } catch (error) { note(`恢复后探针异常：${String(error)}`); }
            }
        } catch (error) { note(`恢复 ${model} 异常：${String(error)}`); }
        finally {
            // 恢复期间新任务到达会把状态切回 unloaded；此时保留待恢复模型与轮询，等下一个窗口。
            if (state === "restoring") { state = "idle"; restoreModel = null; if (timer) { clearInterval(timer); timer = undefined; } }
        }
    }

    /** 卸载 Strata（幂等）。router 故障或模型本就未加载时静默跳过，绝不抛错。 */
    async function yieldStrata(): Promise<void> {
        const cfg = options.settings();
        if (!cfg.enabled) return;
        if (state === "unloaded") return;
        if (state === "restoring") {
            // 恢复载入途中又来任务：router 会杀掉正在载入的引擎树，回到已卸载状态继续等恢复窗口。
            try { await router(cfg, "/router/unload", { method: "POST" }, 5_000); } catch { /* 载入中的树杀不掉也无妨，探针会暴露 */ }
            state = "unloaded"; unloadedAt = now(); schedulePoll();
            return;
        }
        if (now() < routerDownUntil) return;
        try {
            const status = await router(cfg, "/status", {}, 2_000);
            if (!status.ok) { await status.body?.cancel(); routerDownUntil = now() + failureBackoffMs; return; }
            const body = await json(status);
            const current = typeof body?.current === "string" && body.current ? body.current : null;
            if (!current) return; // Strata 本就空闲：没有我们卸掉的东西，也就没有要恢复的。
            const unloaded = await router(cfg, "/router/unload", { method: "POST" }, 5_000);
            if (!unloaded.ok) { await unloaded.body?.cancel(); routerDownUntil = now() + failureBackoffMs; note(`卸载请求被拒（HTTP ${unloaded.status}），本次让卡跳过`); return; }
            state = "unloaded"; restoreModel = current; unloadedAt = now();
            note(`已为 Tela 卸载 ${current}`);
            schedulePoll();
        } catch (error) {
            routerDownUntil = now() + failureBackoffMs;
            note(`router 不可达（${String(error)}），本次让卡跳过`);
        }
    }

    return {
        yieldStrata,
        get state() { return state; },
        get model() { return restoreModel; },
        dispose() { if (timer) { clearInterval(timer); timer = undefined; } },
    };
}