import type { EngineDatabase } from "./database.js";

/**
 * 数据保留期。
 *
 * 引擎跑久了库会一直长：日志、任务事件、媒体元数据都没有上限，实测 51MB / 1290 条日志 /
 * 5581 条事件只用了不到一周。但删数据是不可逆的，所以这里只提供「机制」，默认值保持 0
 * （不清理），用户显式设了天数才会生效。
 *
 * 只处理生成日志与任务事件：任务与媒体文件不动——产物可能已经被画布或外部客户端引用，
 * 删掉文件会让已有链接变成 404。
 */

export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 3650;
/** 0 表示不清理。这是默认值，不要为了「看起来整洁」改成非零。 */
export const DEFAULT_RETENTION_DAYS = 0;

export function resolveRetentionDays(raw: unknown): number {
    const parsed = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
    if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RETENTION_DAYS;
    return Math.min(MAX_RETENTION_DAYS, Math.max(MIN_RETENTION_DAYS, Math.trunc(parsed)));
}

export type RetentionSettings = { logDays: number; eventDays: number };

type SettingReader = { get(key: string): unknown };

export function retentionOf(
    settings: SettingReader,
    env: Record<string, string | undefined> = process.env,
): RetentionSettings {
    const pick = (key: string, envKey: string): number => {
        const stored = settings.get(key);
        if (stored !== undefined && stored !== null && String(stored).trim() !== "") {
            return resolveRetentionDays(stored);
        }
        return resolveRetentionDays(env[envKey]);
    };
    return {
        logDays: pick("data.retention.logDays", "COMFYUI2API_RETENTION_LOG_DAYS"),
        eventDays: pick("data.retention.eventDays", "COMFYUI2API_RETENTION_EVENT_DAYS"),
    };
}

export type RetentionResult = {
    logs: number;
    events: number;
    logCutoff: string | null;
    eventCutoff: string | null;
};

/** 按天数删生成日志与任务事件；天数 0 的项跳过。 */
export function pruneByRetention(db: EngineDatabase, days: RetentionSettings, now = Date.now()): RetentionResult {
    const cutoff = (value: number) => new Date(now - value * 86_400_000).toISOString();
    const result: RetentionResult = { logs: 0, events: 0, logCutoff: null, eventCutoff: null };

    if (days.logDays > 0) {
        // created_at 存的是 ISO 字符串（带 T 和 Z），所以边界也用 toISOString，
        // 不能拿 SQLite 的 datetime('now') 比——格式不同会静默比错、一条都删不掉。
        const logCutoff = cutoff(days.logDays);
        const info = db.prepare("DELETE FROM generation_logs WHERE created_at < ?").run(logCutoff);
        result.logs = Number(info.changes ?? 0);
        result.logCutoff = logCutoff;
    }
    if (days.eventDays > 0) {
        const eventCutoff = cutoff(days.eventDays);
        const info = db.prepare("DELETE FROM task_events WHERE created_at < ?").run(eventCutoff);
        result.events = Number(info.changes ?? 0);
        result.eventCutoff = eventCutoff;
    }
    return result;
}

/** 清理并写一条可读日志；出错只告警，不能让定时器把进程带崩。 */
export function runRetention(engine: { db: EngineDatabase; settings: SettingReader }): RetentionResult | null {
    const days = retentionOf(engine.settings);
    if (days.logDays <= 0 && days.eventDays <= 0) return null;
    try {
        const result = pruneByRetention(engine.db, days);
        if (result.logs || result.events) {
            console.log(`[retention] 日志保留 ${days.logDays} 天、事件保留 ${days.eventDays} 天：删除日志 ${result.logs} 条、事件 ${result.events} 条`);
        }
        return result;
    } catch (error) {
        console.warn("[retention] 清理失败：", error instanceof Error ? error.message : String(error));
        return null;
    }
}

/** 启动跑一次，之后每 6 小时一次；unref 让定时器不阻止进程退出。 */
export function scheduleRetention(engine: { db: EngineDatabase; settings: SettingReader }, intervalMs = 6 * 3_600_000): void {
    runRetention(engine);
    const timer = setInterval(() => { runRetention(engine); }, intervalMs);
    timer.unref?.();
}
