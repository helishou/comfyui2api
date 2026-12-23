import { historicalResolution, readResolution } from "../workflows/recorded-resolution.js";
import { cleanText, parseRecord, record, safeSettings } from "../runtime/generation-settings.js";
import type { Engine } from "./engine.js";
import type { ApiResult } from "./workflow-api.js";
import { forgetVideoPoster } from "./media-poster.js";

const extensions: Record<string, string> = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
    "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
};

// Search and render exactly the same name, including the archive fallback for older rows.
const displayName = `coalesce(nullif(original_name, ''), substr(storage_key, 8) || CASE mime_type
    ${Object.entries(extensions).map(([mime, ext]) => `WHEN '${mime}' THEN '${ext}'`).join(" ")} END)`;

type Row = {
    storage_key: string; mime_type: string; display_name: string;
    bytes: number; created_at: string; duration_ms: number | null;
};


type ReadBody = () => Promise<Record<string, unknown>>;
type LogRow = { id: string; runtime_task_id: string | null; workflow: string | null; model: string | null; prompt: string | null; params_json: string };
type TaskRow = { id: string; model: string | null; input_json: string; params_json: string };

// Only expose recorded generation inputs; never return a raw task, submission graph or provider config.
const KEY_PATTERN = /^output:[\w-]{1,150}$/;

function metadataFor(engine: Engine, storageKey: string) {
    // Exact archive key, never size/title matching. Unrelated or malformed historical JSON is skipped.
    // instr cheaply rejects most records before opening each JSON array.
    const log = engine.db.prepare(
        "SELECT id, runtime_task_id, workflow, model, prompt, params_json FROM generation_logs " +
        "WHERE instr(outputs_json, ?) > 0 AND EXISTS (SELECT 1 FROM json_each(" +
        "CASE WHEN json_valid(outputs_json) THEN outputs_json ELSE '[]' END) AS media " +
        "WHERE CASE WHEN media.type = 'object' THEN COALESCE(json_extract(media.value, '$.storageKey'), " +
        "json_extract(media.value, '$.storage_key')) END = ?) ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(storageKey, storageKey) as LogRow | undefined;
    const fromLog = log?.runtime_task_id
        ? engine.db.prepare("SELECT id, model, input_json, params_json FROM tasks WHERE id = ?").get(log.runtime_task_id) as TaskRow | undefined
        : undefined;
    // Some producers record only tasks (no generation log); support both media array and media object.
    const task = fromLog ?? engine.db.prepare(
        "SELECT id, model, input_json, params_json FROM tasks WHERE " +
        "(instr(result_json, ?) > 0 AND EXISTS (SELECT 1 FROM json_tree(" +
        "CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END, '$.media') AS media " +
        "WHERE media.key IN ('storageKey', 'storage_key') AND media.atom = ?)) OR " +
        "(instr(outputs_json, ?) > 0 AND EXISTS (SELECT 1 FROM json_tree(" +
        "CASE WHEN json_valid(outputs_json) THEN outputs_json ELSE '[]' END) AS media " +
        "WHERE media.key IN ('storageKey', 'storage_key') AND media.atom = ?)) " +
        "ORDER BY created_at DESC, id DESC LIMIT 1"
    ).get(storageKey, storageKey, storageKey, storageKey) as TaskRow | undefined;
    const taskParams = parseRecord(task?.params_json);
    const input = parseRecord(task?.input_json);
    const logParams = parseRecord(log?.params_json);
    const snapshot = record(logParams.generationSettings);
    const fields = {
        ...safeSettings(input.fields, true), ...safeSettings(logParams.fields, true),
        ...safeSettings(snapshot.workflowParameters, true),
    };
    const displayResolution=log ? historicalResolution(logParams) : readResolution(input.resolutionSnapshot);
    const output=engine.media.meta(storageKey);
    const parameters = {
        ...(Object.keys(displayResolution).length ? {resolutionSnapshot:displayResolution} : {}),
        ...(output?.width && output.height ? {outputSize:output.width+"x"+output.height} : {}),
        ...safeSettings(input), ...safeSettings(taskParams), ...safeSettings(logParams), ...safeSettings(snapshot),
        ...(Object.keys(fields).length ? { workflowParameters: fields } : {}),
        ...(log?.prompt ? { prompt: cleanText(log.prompt) } : {}),
    };
    // A run can consist entirely of a legacy log. Resolve the real indexed owner,
    // rather than guessing a route from a display ID or linking a different snapshot.
    const owner = log?.id ?? task?.id;
    const indexed = owner ? engine.db.prepare("SELECT run_id FROM run_sources WHERE source=? AND owner=?")
        .get(log ? "log" : "task", owner) as { run_id: string } | undefined : undefined;
    const shareable = (id: string) => id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id) && cleanText(id) === id;
    const runId = indexed?.run_id;
    const canLink = runId && shareable(runId.slice(runId.indexOf(":") + 1)) && (!log || shareable(log.id));
    const source = log ? "generation_log" : task ? "task" : "unavailable";
    const taskId = log?.runtime_task_id ?? task?.id;
    const workflow = log?.workflow ?? (typeof input.workflow === "string" ? input.workflow : undefined);
    const model = log?.model ?? task?.model;
    return {
        source,
        ...(canLink ? { runId, ...(log ? { logId: log.id } : {}) } : {}),
        ...(taskId ? { taskId: cleanText(taskId) } : {}),
        ...(workflow ? { workflow: cleanText(workflow) } : {}),
        ...(model ? { model: cleanText(model) } : {}),
        parameters,
    };
}

function fail(status: number, message: string): ApiResult {
    return { status, body: { error: { message } } };
}

async function handleGalleryItem(engine: Engine, method: string, path: string, readBody: ReadBody): Promise<ApiResult | null> {
    const match = /^\/api\/output-gallery\/([^/]+)(\/parameters)?$/.exec(path);
    if (!match || (match[2] ? method !== "GET" : method !== "DELETE")) return null;
    let id: string;
    try { id = decodeURIComponent(match[1]); } catch { return fail(400, "产物标识不正确"); }
    if (!KEY_PATTERN.test(id)) return fail(400, "产物标识不正确");
    const file = engine.media.meta(id);
    if (!file || !Object.hasOwn(extensions, file.mimeType)) return fail(404, "此产物已不存在");
    if (match[2]) return { status: 200, body: metadataFor(engine, id) };

    const confirmation = await readBody();
    if (confirmation.confirmId !== id || confirmation.permanent !== true) return fail(400, "需要明确确认永久删除此产物");
    if (engine.media.meta(id)?.sha256 !== file.sha256) return fail(409, "归档文件已变化，请刷新图库后重试");
    try {
        if (!engine.media.delete(id)) return fail(404, "此产物已不存在");
    } catch {
        return fail(500, "删除归档文件失败，未从图库移除");
    }
    if (file.mimeType.startsWith("video/")) forgetVideoPoster(engine, id);
    return { status: 200, body: { deleted: true, id } };
}

/** Browse the gateway's archived outputs, without scanning arbitrary directories or exposing disk paths. */
export async function handleOutputGallery(engine: Engine, method: string, path: string, url: URL, readBody: ReadBody): Promise<ApiResult | null> {
    if (path !== "/api/output-gallery" || method !== "GET") return handleGalleryItem(engine, method, path, readBody);
    const kind = url.searchParams.get("kind") ?? "all";
    const rawLimit = url.searchParams.get("limit") ?? "24";
    const after = url.searchParams.get("after");
    const q = url.searchParams.get("q")?.trim() || "";
    const at = after?.slice(0, 24) ?? "";
    const key = after?.slice(25) ?? "";
    if (q.length > 200 || !["all", "image", "video"].includes(kind) || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit)
        || (after !== null && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\|output:[\w-]{1,150}$/.test(after)))) {
        return { status: 400, body: { error: { message: "图库筛选或分页参数不正确" } } };
    }
    const limit = Number(rawLimit);
    const mimeFilter = kind === "all" ? Object.keys(extensions) : Object.keys(extensions).filter(mime => mime.startsWith(kind + "/"));
    const rows = engine.db.prepare(`
        SELECT storage_key, mime_type, ${displayName} AS display_name, bytes, created_at, duration_ms
        FROM media_files
        WHERE storage_key >= 'output:' AND storage_key < 'output;'
          AND mime_type IN (${mimeFilter.map(() => "?").join(", ")})
          ${q ? `AND instr(lower(${displayName}), lower(?)) > 0` : ""}
          ${after === null ? "" : "AND (created_at, storage_key) < (?, ?)"}
        ORDER BY created_at DESC, storage_key DESC LIMIT ?
    `).all(...mimeFilter, ...(q ? [q] : []), ...(after === null ? [] : [at, key]), limit + 1) as Row[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { status: 200, body: {
        data: page.map(row => {
            const mediaUrl = `/media/${encodeURIComponent(row.storage_key)}`;
            const video = row.mime_type.startsWith("video/");
            return { id: row.storage_key, kind: video ? "video" : "image", url: mediaUrl,
                ...(video ? { poster: mediaUrl + "/poster" } : {}),
                name: row.display_name,
                bytes: row.bytes, createdAt: row.created_at, durationMs: row.duration_ms };
        }),
        next: rows.length > limit && last ? `${last.created_at}|${last.storage_key}` : null,
    } };
}
