/**
 * 执行记录 → 瀑布图（DevTools Network 风格）的几何换算。
 * 事件只有时间戳：每个事件占一段「距下一个事件的耗时」，条的方向与刻度共用同一条 ms 时间轴。
 */

export type WaterfallTick = { offsetMs: number; pct: number; label: string };

export type WaterfallGeometry = { spanMs: number; stepMs: number; ticks: WaterfallTick[] };

const STEPS = [
    1, 2, 5, 10, 20, 50, 100, 200, 500,
    1_000, 2_000, 5_000, 10_000, 20_000, 30_000,
    60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000, 7_200_000,
];

export function waterfallTickLabel(ms: number): string {
    if (ms <= 0) return "0";
    if (ms < 1_000) return `${ms} ms`;
    if (ms < 60_000) return `${Number((ms / 1_000).toFixed(1))} s`;
    return `${Number((ms / 60_000).toFixed(1))} 分`;
}

/** 起止时间 → 时间轴跨度、刻度步长与刻度位置（百分比）。全部相同则跨度为 1 ms，避免除零。 */
export function waterfallGeometry(times: number[]): WaterfallGeometry {
    const valid = times.filter((value) => Number.isFinite(value));
    // 单个时刻没有可画的跨度：只给一个 0 刻度，不造出无意义的 1 ms 刻度。
    if (valid.length < 2) return { spanMs: 1, stepMs: 1, ticks: [{ offsetMs: 0, pct: 0, label: "0" }] };
    const spanMs = Math.max(1, Math.max(...valid) - Math.min(...valid));
    const target = spanMs / 5;
    const stepMs = STEPS.find((step) => step >= target) ?? STEPS[STEPS.length - 1];
    const ticks: WaterfallTick[] = [];
    for (let offset = 0; offset <= spanMs + 1e-9; offset += stepMs) {
        ticks.push({ offsetMs: offset, pct: (offset / spanMs) * 100, label: waterfallTickLabel(offset) });
    }
    return { spanMs, stepMs, ticks };
}

/** 一个事件条：起点相对 t0 的位置（%）+ 到下一事件为止的宽度（%）。duration 0 只画起点标记。 */
export function waterfallBar(time: number, next: number | null, t0: number, spanMs: number) {
    const startMs = Math.max(0, time - t0);
    const durationMs = next === null ? 0 : Math.max(0, next - time);
    return {
        startMs,
        durationMs,
        leftPct: spanMs > 0 ? Math.min(100, (startMs / spanMs) * 100) : 0,
        widthPct: spanMs > 0 ? Math.min(100 - Math.min(100, (startMs / spanMs) * 100), (durationMs / spanMs) * 100) : 0,
    };
}