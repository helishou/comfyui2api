/** 毫秒 → 人类可读耗时；统计页与生成日志页共用同一口径。 */
export function formatDuration(ms?: number | null) {
    if (!ms || ms <= 0) return "—";
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes} 分 ${seconds} 秒`;
}
