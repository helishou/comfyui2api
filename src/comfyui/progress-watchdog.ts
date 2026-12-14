/**
 * 执行无进展判定的旋钮（引擎侧唯一权威）。
 *
 * 背景：ComfyUI 可能「进程还在、WebSocket 还连着、但这次执行已经不再前进」（显存抖动、
 * 某些节点死循环、prompt 被中断却没发 execution_error）。这种卡住不该由画布/Backend 用
 * 墙钟猜，也不能让任务永远停在 running——由引擎判定并写失败，下游照抄结论。
 *
 * 语义：只在任务「已开始执行」后计时；进度事件、节点事件、预览帧都会刷新活动时间。
 * 默认 30 分钟对所有 H3 单段（通常 2–4 分钟）足够宽，又能在一集 20+ 段批量里不至于
 * 让一段卡死拖住整条队列。
 */

export const DEFAULT_PROGRESS_STALL_MS = 30 * 60_000;
export const MIN_PROGRESS_STALL_MS = 60_000;
export const MAX_PROGRESS_STALL_MS = 4 * 60 * 60_000;

/** 0/负数表示关闭 watchdog（只靠 maxExecutionMs 兜底）；空串/null 表示「恢复默认」。 */
export function resolveProgressStallMs(raw: unknown): number {
    // 设置页把「恢复默认」发成空串：Number("") 是 0，不能因此静默关掉 watchdog。
    if (raw === undefined || raw === null) return DEFAULT_PROGRESS_STALL_MS;
    if (typeof raw === "string" && raw.trim() === "") return DEFAULT_PROGRESS_STALL_MS;
    const value = Number(raw);
    if (!Number.isFinite(value)) return DEFAULT_PROGRESS_STALL_MS;
    if (value <= 0) return 0;
    return Math.max(MIN_PROGRESS_STALL_MS, Math.min(MAX_PROGRESS_STALL_MS, Math.round(value)));
}

/** 取值优先级：runtime_settings（设置页，立即生效）> 进程 env > 默认值。 */
export function effectiveProgressStallMs(settings?: { get(key: string): unknown }): number {
    const stored = settings?.get("comfy.stallTimeoutMs");
    const raw = stored !== undefined && stored !== null && stored !== "" ? stored : process.env.COMFY_STALL_TIMEOUT_MS;
    return resolveProgressStallMs(raw);
}

/** 任务一旦进入执行态，超过这个时长没有任何活动就判卡住并停止这次执行。 */
export function isExecutionStalled(now: number, lastActivityAt: number, stallMs: number): boolean {
    if (!(stallMs > 0)) return false;
    return Math.max(0, now - lastActivityAt) >= stallMs;
}

export type H3WatchdogState = { stalled: boolean; stagnantForMs: number; progress: number };

export function h3WatchdogState(now: number, lastActivityAt: number, timeoutMs: number, progress: number): H3WatchdogState {
    const stagnantForMs = Math.max(0, now - lastActivityAt);
    return { stalled: isExecutionStalled(now, lastActivityAt, timeoutMs), stagnantForMs, progress };
}
