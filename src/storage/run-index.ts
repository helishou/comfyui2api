import type { DatabaseSync } from "node:sqlite";

/**
 * Derived lookup only. Keep executable graphs, inline inputs, credentials, events and complete
 * log snapshots in their original stores. Refresh the small projections atomically in the same
 * SQLite write, including direct SQL recovery, retention and writes from older clients.
 */
const valid = (column: string) => `CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END`;
const textAt = (doc: string, path: string) =>
    `CASE WHEN json_type(${doc}, '${path}') = 'text' THEN nullif(json_extract(${doc}, '${path}'), '') END`;

// Historical producers wrote both a media object and a media array, and mixed junk into arrays.
function mediaRefs(sources: string[]) {
    const members = sources.map((expr, i) => `SELECT value, type, ${i} AS source, key FROM json_each(
        CASE json_type(${expr}) WHEN 'array' THEN ${expr} WHEN 'object' THEN json_array(json(${expr})) ELSE '[]' END)`).join(" UNION ALL ");
    return `(SELECT json_group_array(json_object('storageKey', CASE WHEN length(storageKey) BETWEEN 1 AND 512 THEN storageKey END,
            'url', CASE WHEN length(url) BETWEEN 1 AND 8192 AND (substr(url,1,1)='/' AND substr(url,2,1)<>'/' OR url LIKE 'https://%' OR url LIKE 'http://%') THEN url END,
            'mimeType', substr(mimeType,1,128), 'name', substr(name,1,512)))
        FROM (SELECT * FROM (SELECT
            coalesce(${textAt("value", "$.storageKey")}, ${textAt("value", "$.storage_key")}) AS storageKey,
            ${textAt("value", "$.url")} AS url,
            coalesce(${textAt("value", "$.mimeType")}, ${textAt("value", "$.mime_type")}) AS mimeType,
            coalesce(${textAt("value", "$.name")}, ${textAt("value", "$.filename")}) AS name, source, key
            FROM (${members}) WHERE type = 'object')
        WHERE length(storageKey) BETWEEN 1 AND 512 OR
            (length(url) BETWEEN 1 AND 8192 AND (substr(url,1,1)='/' AND substr(url,2,1)<>'/' OR url LIKE 'https://%' OR url LIKE 'http://%'))
        ORDER BY source, key))`;
}

function taskProjection(prefix: string) {
    const input = valid(prefix + "input_json"), params = valid(prefix + "params_json");
    const result = valid(prefix + "result_json");
    // Only objects/arrays are passed through to json_each; malformed scalar strings aren't JSON documents.
    const media = `CASE WHEN json_type(${result}, '$.media') IN ('array','object') THEN json_extract(${result}, '$.media') ELSE '[]' END`;
    return `'task', ${prefix}id, 'task:' || ${prefix}id, ${prefix}created_at,
        substr(${textAt(input, "$.prompt")}, 1, 512),
        coalesce(${textAt(params, "$.executionRoute.requestedModel")}, ${textAt(params, "$.model")}, ${textAt(input, "$.model")}),
        coalesce(${textAt(params, "$.executionRoute.workflowId")}, nullif(${textAt(input, "$.workflow")}, 'custom')),
        CASE WHEN json_type(${input}, '$.longVideo') = 'object' AND json_type(${params}, '$.longVideo') = 'object'
            AND json_extract(${params}, '$.parentTaskId') IS NULL THEN 1 ELSE 0 END,
        ${mediaRefs([media, valid(prefix + "outputs_json")])},
        CASE WHEN json_type(${params}, '$.executionRoute')='object'
            AND length(json_extract(${params}, '$.executionRoute')) <= 8192
            THEN json_extract(${params}, '$.executionRoute') END`;
}
function logProjection(prefix: string) {
    const params = valid(prefix + "params_json");
    return `'log', ${prefix}id, CASE WHEN nullif(trim(${prefix}runtime_task_id), '') IS NULL THEN 'log:' || ${prefix}id
        ELSE 'task:' || ${prefix}runtime_task_id END, ${prefix}created_at,
        NULL,NULL,NULL,0, ${mediaRefs([valid(prefix + "outputs_json")])},
        CASE WHEN json_type(${params}, '$.executionRoute')='object'
            AND length(json_extract(${params}, '$.executionRoute')) <= 8192
            THEN json_extract(${params}, '$.executionRoute') END`;
}

export function installRunIndex(db: DatabaseSync) {
    if (db.prepare("SELECT 1 FROM engine_meta WHERE key = 'run_index_version' AND value = '2'").get()) return;
    db.exec("BEGIN IMMEDIATE");
    try {
        // Rebuild derived data only, never mutate or delete source history.
        db.exec(`DROP TRIGGER IF EXISTS run_task_insert; DROP TRIGGER IF EXISTS run_task_update; DROP TRIGGER IF EXISTS run_task_delete;
            DROP TRIGGER IF EXISTS run_log_insert; DROP TRIGGER IF EXISTS run_log_update; DROP TRIGGER IF EXISTS run_log_delete;
            DROP TABLE IF EXISTS run_sources;`);
        db.exec(`CREATE TABLE IF NOT EXISTS run_sources (
            source TEXT NOT NULL, owner TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL,
            prompt_hint TEXT, model_hint TEXT, workflow_hint TEXT, long_parent INTEGER NOT NULL,
            media_refs TEXT NOT NULL, execution_route TEXT, PRIMARY KEY (source, owner)) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS run_source_order ON run_sources(run_id, source, created_at DESC, owner DESC);`);
        for (const [source, table, project, columns] of [
            ["task", "tasks", taskProjection, "input_json,params_json,outputs_json,result_json"],
            ["log", "generation_logs", logProjection, "runtime_task_id,outputs_json,params_json"],
        ] as const) {
            const insert = `INSERT OR REPLACE INTO run_sources SELECT ${project("NEW.")};`;
            const remove = `DELETE FROM run_sources WHERE source = '${source}' AND owner = OLD.id;`;
            db.exec(`CREATE TRIGGER IF NOT EXISTS run_${source}_insert AFTER INSERT ON ${table} BEGIN ${insert} END;
                CREATE TRIGGER IF NOT EXISTS run_${source}_update AFTER UPDATE OF id,created_at,${columns} ON ${table}
                    BEGIN ${remove} ${insert} END;
                CREATE TRIGGER IF NOT EXISTS run_${source}_delete AFTER DELETE ON ${table} BEGIN ${remove} END;
                INSERT OR REPLACE INTO run_sources SELECT ${project("s.")} FROM ${table} AS s;`);
        }
        db.exec("INSERT OR REPLACE INTO engine_meta VALUES ('run_index_version','2'); COMMIT");
    } catch (e) {
        db.exec("ROLLBACK");
        throw e;
    }
}
