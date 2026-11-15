import type { SettingStore } from "../contracts.js";
import { nowIso, parseJson, type EngineDatabase } from "./database.js";

/** 独立服务的设置表：runtime_settings(key, value_json)。 */
export function createEngineSettingStore(db: EngineDatabase): SettingStore {
    return {
        get(key: string) {
            const row = db.prepare("SELECT value_json FROM runtime_settings WHERE key = ?").get(key) as { value_json: string } | undefined;
            return row ? parseJson(row.value_json, null) : undefined;
        },
        set(key: string, value: unknown) {
            db.prepare(`INSERT INTO runtime_settings (key, value_json, updated_at) VALUES (?, ?, ?)
                        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
                .run(key, JSON.stringify(value ?? null), nowIso());
        },
        delete(key: string) {
            db.prepare("DELETE FROM runtime_settings WHERE key = ?").run(key);
        },
    };
}
