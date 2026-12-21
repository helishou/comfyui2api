import type { Engine } from "./engine.js";
import type { ApiResult } from "./workflow-api.js";
import { forgetVideoPoster } from "./media-poster.js";

const extensions: Record<string, string> = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
    "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
};

type Row = {
    storage_key: string; mime_type: string; original_name: string | null;
    bytes: number; created_at: string; duration_ms: number | null;
};


type ReadBody = () => Promise<Record<string, unknown>>;
type LogRow = { runtime_task_id: string | null; workflow: string | null; model: string | null; prompt: string | null; params_json: string };
type TaskRow = { id: string; model: string | null; input_json: string; params_json: string };

// Only expose recorded generation inputs; never return a raw task, submission graph or provider config.
const SETTING = /^(?:prompt|negative(?:Prompt|_prompt)|seed|noise_?seed|steps|inference_?steps|num_?inference_?steps|cfg(?:_?scale)?|guidance(?:_?scale)?|denoise|sampler(?:_?name)?|scheduler|model|checkpoint|size|resolution|width|height|aspect_?ratio|quality|seconds|duration(?:_?ms)?|fps|frame_?rate|frames|num_?frames|count|batch_?size|reference_?count|style|style_?template|mode|preset|output_?format|background|strength|temperature|top_?[pk]|lora(?:s|_?strength)?|video_?vae|audio_?vae|text_?encoder|web_?search|speed|long_?edge|layout)$/i;
const PRIVATE_KEY = /api[\s_.-]*key|access.?key|token|secret|password|passwd|authorization|auth|cookie|session|bearer|headers?|credentials?|signature|private.?key|url|path|base64|密钥|口令|密码|令牌|凭据|密碼|憑據/i;
const OPAQUE_FIELD = /^f_/i;
const OMITTED = "[已隐藏]";
const KEY_PATTERN = /^output:[\w-]{1,150}$/;

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseRecord(json: string | null | undefined): Record<string, unknown> {
    try { return record(JSON.parse(json ?? "{}")); } catch { return {}; }
}

function cleanText(value: string): string {
    if (/^\s*(?:data:|\[inline-media:|(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|tmp|var)\/))/i.test(value)) return OMITTED;
    return value
        .replace(/(?:https?|wss?|ftp|file):\/\/\S+/gi, OMITTED)
        .replace(/\bdata:[^\s"\x27<>]+/gi, OMITTED)
        .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, OMITTED)
        .replace(/\b(?:sk[-_][\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, OMITTED)
        .replace(/((?:api[\s_.-]*key|access.?token|client.?secret|password|auth(?:orization)?|cookie|token|secret|密码|令牌|密钥)\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1' + OMITTED)
        .slice(0, 12000);
}

function settingValue(value: unknown, depth = 0): unknown {
    if (typeof value === "string") return cleanText(value);
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (Array.isArray(value) && depth < 2) {
        return value.slice(0, 100).map(item => settingValue(item, depth + 1)).filter(item => item !== undefined);
    }
    return undefined;
}

function safeSettings(value: unknown, custom = false): Record<string, unknown> {
    return Object.fromEntries(Object.entries(record(value))
        .filter(([key]) => !PRIVATE_KEY.test(key) && (custom ? !OPAQUE_FIELD.test(key) && key.length <= 128 : SETTING.test(key)))
        .slice(0, 150)
        .map(([key, raw]) => [cleanText(key), settingValue(raw)])
        .filter(([key, raw]) => key !== OMITTED && raw !== undefined));
}

function metadataFor(engine: Engine, storageKey: string) {
    // Exact archive key, never size/title matching. Unrelated or malformed historical JSON is skipped.
    // instr cheaply rejects most records before opening each JSON array.
    const log = engine.db.prepare(
        "SELECT runtime_task_id, workflow, model, prompt, params_json FROM generation_logs " +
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
    const parameters = {
        ...safeSettings(input), ...safeSettings(taskParams), ...safeSettings(logParams), ...safeSettings(snapshot),
        ...(Object.keys(fields).length ? { workflowParameters: fields } : {}),
        ...(log?.prompt ? { prompt: cleanText(log.prompt) } : {}),
    };
    const source = log ? "generation_log" : task ? "task" : "unavailable";
    const taskId = log?.runtime_task_id ?? task?.id;
    const workflow = log?.workflow ?? (typeof input.workflow === "string" ? input.workflow : undefined);
    const model = log?.model ?? task?.model;
    return {
        source,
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
    const at = after?.slice(0, 24) ?? "";
    const key = after?.slice(25) ?? "";
    if (!["all", "image", "video"].includes(kind) || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit)
        || (after !== null && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\|output:[\w-]{1,150}$/.test(after)))) {
        return { status: 400, body: { error: { message: "图库筛选或分页参数不正确" } } };
    }
    const limit = Number(rawLimit);
    const mimeFilter = kind === "all" ? Object.keys(extensions) : Object.keys(extensions).filter(mime => mime.startsWith(kind + "/"));
    const rows = engine.db.prepare(`
        SELECT storage_key, mime_type, original_name, bytes, created_at, duration_ms
        FROM media_files
        WHERE storage_key >= 'output:' AND storage_key < 'output;'
          AND mime_type IN (${mimeFilter.map(() => "?").join(", ")})
          ${after === null ? "" : "AND (created_at, storage_key) < (?, ?)"}
        ORDER BY created_at DESC, storage_key DESC LIMIT ?
    `).all(...mimeFilter, ...(after === null ? [] : [at, key]), limit + 1) as Row[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { status: 200, body: {
        data: page.map(row => {
            const mediaUrl = `/media/${encodeURIComponent(row.storage_key)}`;
            const video = row.mime_type.startsWith("video/");
            return { id: row.storage_key, kind: video ? "video" : "image", url: mediaUrl,
                ...(video ? { poster: mediaUrl + "/poster" } : {}),
                name: row.original_name || row.storage_key.slice(7) + extensions[row.mime_type],
                bytes: row.bytes, createdAt: row.created_at, durationMs: row.duration_ms };
        }),
        next: rows.length > limit && last ? `${last.created_at}|${last.storage_key}` : null,
    } };
}
