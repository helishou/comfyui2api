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
    const stepMs = STEPS.find((step) => step >= target) ?? Math.ceil(target / STEPS.at(-1)!) * STEPS.at(-1)!;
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

export type ExecutionTimeEvent = { id: number; taskId: string; type: string; createdAt: string; payload?: Record<string, unknown> };
export type ExecutionTimeSource = {
    createdAt?: string; updatedAt?: string; status?: string; now?: number;
};
const pendingStatuses = new Set(["queued", "running", "awaiting_confirmation"]);
const terminalStatuses = new Set(["succeeded", "failed", "cancelled"]);
const parseTime = (value: unknown) => typeof value === "string" ? Date.parse(value) : NaN;
const eventKey = (event: ExecutionTimeEvent) => JSON.stringify([event.taskId, event.id]);

/** All event groups, filters and pages share this immutable evidence axis.
 * Task creation and terminal receipts are distinct from an ordinary latest update;
 * for a live task "now" means elapsed waiting time, not an executed node duration. */
export function executionTimeAxis(events: readonly ExecutionTimeEvent[], source: ExecutionTimeSource = {}) {
    const eventTimes = new Map<string, number>();
    const times: number[] = [];
    for (const event of events) {
        const at = parseTime(event.createdAt);
        if (!Number.isFinite(at) || eventTimes.has(eventKey(event))) continue;
        eventTimes.set(eventKey(event), at);
        times.push(at);
    }
    const created = parseTime(source.createdAt);
    const updated = parseTime(source.updatedAt);
    const terminal = terminalStatuses.has(source.status || "");
    const live = pendingStatuses.has(source.status || "");
    const lastReceipt = terminal
        ? events.filter(e => e.type === "status" && e.payload?.status === source.status)
            .map(e => parseTime(e.createdAt)).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), -Infinity)
        : -Infinity;
    const endpoint = live && Number.isFinite(source.now) ? source.now!
        : Number.isFinite(lastReceipt) ? lastReceipt : updated;
    if (Number.isFinite(created)) times.push(created);
    // Do not interpret a malformed or backwards stored update as elapsed time.
    if (Number.isFinite(endpoint) && (!Number.isFinite(created) || endpoint >= created)) times.push(endpoint);
    if (!times.length) return null;
    let t0 = Infinity, t1 = -Infinity;
    for (const at of times) { t0 = Math.min(t0, at); t1 = Math.max(t1, at); }
    const geometry = waterfallGeometry([t0, t1]);
    const pct = (ms: number) => Math.max(0, Math.min(100, (ms - t0) / geometry.spanMs * 100));
    const relativeStart = Number.isFinite(created) ? created : undefined;
    const elapsedMs = relativeStart !== undefined && Number.isFinite(endpoint) && endpoint >= relativeStart ? endpoint - relativeStart : undefined;
    const elapsed = elapsedMs !== undefined ? {left: pct(relativeStart!), width: pct(endpoint) - pct(relativeStart!)} : undefined;
    return { t0, t1, geometry, pct, eventTimes, elapsedMs, elapsed,
        endpointLabel: live && Number.isFinite(source.now) ? "当前"
            : Number.isFinite(lastReceipt) ? "终态回执" : Number.isFinite(updated) ? "最后保存" : undefined,
        startLabel: relativeStart !== undefined ? "任务创建" : "首条记录" };
}

/** Folded events retain their recorded points. Do not stretch the first node to
 * the next visible group: the gap may contain other work, a retry or lost telemetry. */
export function executionGroupPoints(events: readonly ExecutionTimeEvent[], axis: NonNullable<ReturnType<typeof executionTimeAxis>>) {
    const times = [...new Set(events.flatMap(event => {
        const at = axis.eventTimes.get(eventKey(event));
        return at === undefined ? [] : [at];
    }))].sort((a, b) => a - b);
    if (!times.length) return undefined;
    // Quantize only the visual markers, not the timestamps and interval caption.
    // Dense old step histories remain compact; the full original records are still expandable.
    const byPixel = new Map<number, number>();
    for (const time of times) {
        const pct = axis.pct(time);
        byPixel.set(Math.round(pct * 5), pct);
    }
    return { firstMs: times[0] - axis.t0, lastMs: times.at(-1)! - axis.t0,
        points: [...byPixel.values()], count: times.length };
}

