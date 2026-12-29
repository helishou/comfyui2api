import { installRunIndex } from "./run-index.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { engineDirs } from "../dirs.js";

/**
 * 独立服务的 SQLite 权威库。
 *
 * 引擎在宿主里由宿主数据库实现四个接口（TaskStore/MediaStore/SettingStore/EnginePersistence），
 * 独立服务没有宿主，所以自己建库：媒体目录与工作流目录与画布完全无关，默认 `~/.comfyui2api`。
 */
export const ENGINE_SCHEMA_VERSION = 2;

export type EngineDatabase = DatabaseSync & { file: string };

export function openEngineDatabase(file?: string): EngineDatabase {
    const dirs = engineDirs();
    const currentDb = path.join(dirs.dataDir, "comfyui2api.sqlite");
    // 改名前的库叫 media-engine.sqlite：只有新库不存在时才沿用旧库。
    const legacyDb = path.join(dirs.dataDir, "media-engine.sqlite");
    const defaultDb = !fs.existsSync(currentDb) && fs.existsSync(legacyDb) ? legacyDb : currentDb;
    const target = file ?? defaultDb;
    if (target !== ":memory:") fs.mkdirSync(path.dirname(target), { recursive: true });
    const db = new DatabaseSync(target) as EngineDatabase;
    db.file = target;
    if (target !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    installRunIndex(db);
    return db;
}

function migrate(db: DatabaseSync) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS engine_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            progress REAL NOT NULL DEFAULT 0,
            revision INTEGER NOT NULL DEFAULT 0,
            input_json TEXT NOT NULL DEFAULT '{}',
            params_json TEXT NOT NULL DEFAULT '{}',
            result_json TEXT,
            error TEXT,
            outputs_json TEXT NOT NULL DEFAULT '[]',
            parent_task_id TEXT,
            project_id TEXT,
            node_id TEXT,
            segment_id TEXT,
            executor TEXT,
            model TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS tasks_status ON tasks (status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS tasks_kind ON tasks (kind, updated_at DESC);
        CREATE TABLE IF NOT EXISTS task_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL,
            type TEXT NOT NULL,
            payload_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS task_events_task ON task_events (task_id, id);
        CREATE TABLE IF NOT EXISTS image_request_batches (
            request_key TEXT PRIMARY KEY,
            signature TEXT NOT NULL,
            task_ids TEXT NOT NULL,
            completed INTEGER,
            plan_json TEXT
        );
        CREATE TABLE IF NOT EXISTS video_submissions (
            request_id TEXT PRIMARY KEY,
            model TEXT NOT NULL,
            workflow_revision TEXT,
            task_id TEXT NOT NULL UNIQUE,
            not_submitted INTEGER NOT NULL DEFAULT 0,
            execution_only_digest TEXT
        );
        CREATE TABLE IF NOT EXISTS task_tombstones (
            task_id TEXT PRIMARY KEY,
            terminal_status TEXT NOT NULL,
            pruned_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS media_files (
            storage_key TEXT PRIMARY KEY,
            file_path TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            bytes INTEGER NOT NULL DEFAULT 0,
            width INTEGER,
            height INTEGER,
            duration_ms INTEGER,
            sha256 TEXT,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS media_files_output_order ON media_files (created_at DESC, storage_key DESC) WHERE storage_key >= 'output:' AND storage_key < 'output;';
        CREATE TABLE IF NOT EXISTS runtime_settings (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workflow_configs (
            name TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            backend TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            operation TEXT NOT NULL DEFAULT '',
            fields_json TEXT NOT NULL DEFAULT '[]',
            media_inputs_json TEXT NOT NULL DEFAULT '{}',
            mini_cards_json TEXT NOT NULL DEFAULT '{}',
            running_hub_profile_id TEXT NOT NULL DEFAULT '',
            run_target TEXT NOT NULL DEFAULT '',
            output_nodes_json TEXT NOT NULL DEFAULT '',
            preview_node_id TEXT NOT NULL DEFAULT '',
            duration_target_json TEXT NOT NULL DEFAULT '',
            llm_json TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS generation_logs (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL DEFAULT '',
            node_id TEXT,
            segment_id TEXT,
            status TEXT NOT NULL,
            platform TEXT NOT NULL DEFAULT '',
            workflow TEXT,
            model TEXT,
            task_mode TEXT,
            prompt TEXT,
            references_json TEXT NOT NULL DEFAULT '[]',
            input_counts_json TEXT NOT NULL DEFAULT '{}',
            runtime_task_id TEXT,
            prompt_id TEXT,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            outputs_json TEXT NOT NULL DEFAULT '[]',
            error TEXT,
            params_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS generation_logs_task ON generation_logs (runtime_task_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS generation_workflow_logs_open ON generation_logs (platform)
            WHERE platform = 'workflow' AND status IN ('queued', 'running');
    `);
    // 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列
    ensureColumn(db, "video_submissions", "execution_only_digest", "TEXT");
    ensureColumn(db, "workflow_configs", "llm_json", "TEXT NOT NULL DEFAULT ''");
    ensureColumn(db, "media_files", "original_name", "TEXT");
    const current = Number(readMeta(db, "schema_version") ?? 0);
    if (current !== ENGINE_SCHEMA_VERSION) writeMeta(db, "schema_version", String(ENGINE_SCHEMA_VERSION));
}

/** 幂等补列：PRAGMA 里没有才 ALTER（SQLite 不支持 ADD COLUMN IF NOT EXISTS）。 */
export function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (columns.some((item) => item.name === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function readMeta(db: DatabaseSync, key: string): string | null {
    const row = db.prepare("SELECT value FROM engine_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
}

export function writeMeta(db: DatabaseSync, key: string, value: string) {
    db.prepare("INSERT INTO engine_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function nowIso() {
    return new Date().toISOString();
}

export function parseJson<T>(text: string | null | undefined, fallback: T): T {
    if (!text) return fallback;
    try { return JSON.parse(text) as T; } catch { return fallback; }
}
