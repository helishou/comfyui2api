/** 毫秒 → 人类可读耗时；统计页与生成日志页共用同一口径。 */
export function formatDuration(ms?: number | null) {
    if (!ms || ms <= 0) return "—";
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    let minutes = Math.floor(ms / 60_000);
    let seconds = Math.round((ms % 60_000) / 1000);
    // 四舍五入会把 59.6 秒进位成 60：不在这里补进位，页面就会出现「17 分 60 秒」。
    if (seconds === 60) { minutes += 1; seconds = 0; }
    return `${minutes} 分 ${seconds} 秒`;
}

/** 运行中的耗时：从提交时间起算，刚开始也要显示 0.0 s 而不是「—」。 */
export function formatElapsed(ms: number) {
    const value = Math.max(0, Number.isFinite(ms) ? ms : 0);
    return value < 1000 ? `${(value / 1000).toFixed(1)} s` : formatDuration(value);
}
