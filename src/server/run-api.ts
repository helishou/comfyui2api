import { historicalResolution, readResolution } from "../workflows/recorded-resolution.js";
import { cleanText, parseRecord, safeSettings } from "../runtime/generation-settings.js";
import { readTelaInputSnapshot, telaPreviewEnabled, TELA_TASK_KIND } from "../runtime/tela-h3.js";
import { telaRequestParameters } from "../runtime/tela-request-parameters.js";
import { historicalInputRefs } from "../workflows/input-references.js";
import { readWorkflowLivePreview } from "../workflows/live-preview.js";
import type { Engine } from "./engine.js";
import type { WorkflowField } from "../contracts.js";
import { deleteRunLogs, listRuns, listGroupedRuns, readRunSummaries, readRun, summarizeRuns, runtimeRunCounts, type RunFilter } from "../storage/runs.js";
import { canvasBatchJournal, CanvasBatchError } from "./canvas-batch-journal.js";
import { standardParamsOfLog } from "./log-stats.js";
import { taskSummary, type ApiResult } from "./workflow-api.js";

const error = (status: number, message: string): ApiResult => ({ status, body: { error: { message } } });
/** Read-only continuation summary allowlist for the run detail drawer. Never expose inline media, paths or credentials. */
const CONTINUATION_KEYS = ["mode", "requestedMode", "resolvedMode", "sourceSha256", "sourceTaskId", "prefixFrames", "prefixSeconds",
    "requestedFrames", "outputFrames", "generatedFrames", "audio", "consecutive", "latentSource", "loaded", "saved", "mechanism", "saveRequested","latentCapability"] as const;
function readContinuation(params: Record<string, unknown> | null): Record<string, unknown> | undefined {
    const raw = params?.telaVideoContinuation ?? params?.engineContinuation;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const source = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of CONTINUATION_KEYS) {
        const value = source[key];
        if (typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) out[key] = value;
        else if (typeof value === "string" && value.length <= 256) out[key] = cleanText(value);
    }
    return Object.keys(out).length ? out : undefined;
}
const statuses = new Set(["active","queued","running","awaiting_confirmation","succeeded","success","failed","cancelled","reconciling","archive_failed","execution_failed"]);
function pageNumber(raw: string | null, fallback: number, min: number, max: number) {
    if (raw === null) return fallback;
    const value = Number(raw);
    return /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

export async function handleRunApi(engine: Engine, method: string, path: string, url: URL,
    readBody: () => Promise<Record<string, unknown>>, fieldsFor: (engine: Engine, workflow: string) => WorkflowField[]): Promise<ApiResult | null> {
    if (path !== "/api/runs" && !path.startsWith("/api/runs/")) return null;
    if (method === "GET" && path === "/api/runs/counts") return {status:200,body:runtimeRunCounts(engine.db)};
    if (method === "GET" && (path === "/api/runs" || path === "/api/runs/summary")) {
        const filter: RunFilter = {};
        for (const k of ["q","model","platform","status","from","to","sort","order"] as const) {
            const v = url.searchParams.get(k)?.trim();
            if (v) filter[k] = v;
        }
        if (filter.status && !statuses.has(filter.status)) return error(400,"未知运行状态");
        if (path.endsWith("/summary")) return { status: 200, body: summarizeRuns(engine.db,filter) };
        const limit = pageNumber(url.searchParams.get("limit"),50,1,1000);
        const offset = pageNumber(url.searchParams.get("offset"),0,0,Number.MAX_SAFE_INTEGER);
        if (limit === null || offset === null) return error(400,"分页参数无效（每页 1–1000 条）");
        return { status: 200, body: url.searchParams.get("group") === "batch" ? listGroupedRuns(engine.db,filter,limit,offset) : listRuns(engine.db,filter,limit,offset) };
    }
    if (method === "DELETE" && path === "/api/runs/logs") {
        const { ids } = await readBody();
        if (!Array.isArray(ids) || !ids.length || ids.length > 1000 ||
            !ids.every(id => typeof id === "string" && /^(task|log):[\s\S]+$/.test(id))) return error(400,"需要 1–1000 个完整的运行标识");
        const removed = deleteRunLogs(engine.db,ids);
        if (removed === "active") return error(409,"仍在运行或待确认的记录不可清理，本次未删除任何日志");
        if (removed === "missing") return error(404,"选中的记录已变化，请刷新后重试");
        return { status: 200, body: { removed } };
    }
    const match = /^\/api\/runs\/([^/]+)$/.exec(path);
    if (method !== "GET" || !match) return null;
    let id: string;
    try { id=decodeURIComponent(match[1]); } catch { return error(400,"运行标识无效"); }
    if (id.startsWith("batch:")) {
        try {
            const batch = canvasBatchJournal(engine.db).details(id.slice(6));
            const ids = batch.segments.flatMap(segment => segment.attempts.flatMap(attempt => typeof attempt.taskId === "string" ? ["task:"+attempt.taskId] : []));
            return {status:200,body:{batch,runs:readRunSummaries(engine.db,ids)}};
        } catch (cause) { if(cause instanceof CanvasBatchError)return error(cause.status,cause.message); throw cause; }
    }
    const run = readRun(engine.db,id);
    if (!run) return error(404,"运行记录不存在");
    const batchContext = run.runtimeTaskId ? engine.db.prepare(`SELECT b.batch_id AS batchId,b.segment_key AS segmentKey,
            json_extract(s.value,'$.label') AS label,CAST(s.key AS INTEGER)+1 AS "index",
            json_array_length(m.manifest_json,'$.segments') AS segmentCount
        FROM video_submissions v JOIN canvas_video_batch_requests b ON b.request_id=v.request_id
        JOIN canvas_video_batches m ON m.id=b.batch_id JOIN json_each(m.manifest_json,'$.segments') s
        WHERE v.task_id=? AND json_extract(s.value,'$.key')=b.segment_key`).get(run.runtimeTaskId) : undefined;
    const task = run.taskId ? engine.tasks.getSummary(run.taskId, run.kind === TELA_TASK_KIND) : undefined;
    const preview = run.taskId && (engine.bridge.getLivePreview(run.taskId) || readWorkflowLivePreview(run.taskId));
    // Tela persists its actual submission settings on the task, independently of generation logs.
    const settings = task
        ? engine.db.prepare("SELECT params_json FROM tasks WHERE id=? AND length(params_json) <= 131072").get(task.id)
        : undefined;
    const taskParams = settings ? parseRecord(String(settings.params_json)) : null;
    const taskParameters = taskParams ? safeSettings(taskParams) : null;
    const continuation = readContinuation(taskParams);
    const rawStream = taskParams?.canvasVideoStream;
    const streamMode = rawStream && typeof rawStream === "object" && !Array.isArray(rawStream) ? (rawStream as Record<string, unknown>) : undefined;
    const canvasVideoStream = streamMode && ["latent", "video"].includes(String(streamMode.mode))
        ? { consecutive: streamMode.consecutive === true, mode: String(streamMode.mode) } : undefined;
    // Extract individual bounded, correctly typed values; a malformed legacy string must
    // not be parsed as JSON or hide the rest of the detail. Never load the whole input.
    const input = task?.kind === TELA_TASK_KIND
        ? engine.db.prepare(`SELECT
            CASE WHEN json_type(input_json,'$.resolutionSnapshot')='object' AND length(json_extract(input_json,'$.resolutionSnapshot')) <= 512 THEN json_extract(input_json,'$.resolutionSnapshot') END AS resolution,
            CASE WHEN json_type(input_json,'$.submittedReferences')='array' AND length(json_extract(input_json,'$.submittedReferences')) <= 131072 THEN json_extract(input_json,'$.submittedReferences') END AS refs,
            CASE WHEN json_type(input_json,'$.requestParameters')='object' AND length(json_extract(input_json,'$.requestParameters')) <= 131072 THEN json_extract(input_json,'$.requestParameters') END AS wire,
            CASE WHEN json_type(input_json,'$.prompt')='text' THEN substr(json_extract(input_json,'$.prompt'),1,12000) END AS prompt
            FROM tasks WHERE id=? AND json_valid(input_json)`).get(task.id)
        : undefined;
    const snapshot = typeof input?.refs === "string"
        ? readTelaInputSnapshot(JSON.parse(input.refs), engine.media) : undefined;
    const wire = typeof input?.wire === "string"
        ? telaRequestParameters(parseRecord(input.wire)) : undefined;
    const wfSnapshot = task?.kind === "workflow" && !run.logs.length
        ? engine.db.prepare(`SELECT json_extract(input_json,'$.resolutionSnapshot') AS resolution FROM tasks WHERE id=?
            AND json_valid(input_json) AND json_type(input_json,'$.resolutionSnapshot')='object'
            AND length(json_extract(input_json,'$.resolutionSnapshot'))<=512`).get(task.id)
        : undefined;
    const stored=(input ?? wfSnapshot)?.resolution;
    const taskResolution = readResolution({
        ...(typeof stored === "string" ? parseRecord(stored) : {}),
        ...(task?.kind === TELA_TASK_KIND && typeof (wire?.size ?? taskParameters?.size) === "string" ? { submittedSize:wire?.size ?? taskParameters?.size } : {}),
    });
    // Exact archive metadata. Do not reuse run-wide outputs as the selected log's outputs.
    const outputs = run.outputs.map(o => {
        const meta = o.storageKey && engine.media.meta(o.storageKey);
        return meta && /^(image|video)\//.test(meta.mimeType) && meta.width && meta.height
            ? { ...o, width: meta.width, height: meta.height } : o;
    });
    const fields = new Map<string,WorkflowField[]>();
    // Project two scalar properties only when a legacy snapshot has a candidate. Do not
    // load the full graph/task inputs or expose the captured Comfy filename to the browser.
    const historicalStage = engine.db.prepare(`SELECT json_extract(params_json, ?) AS file FROM tasks
        WHERE id=? AND kind='workflow' AND json_valid(params_json) AND json_valid(input_json)
          AND json_extract(input_json, ?) = ?`);
    const wasStaged = (task: string, field: WorkflowField, value: string) => field.node.split(",").slice(0, 16).some(id => {
        const row = historicalStage.get(`$.${JSON.stringify(id.trim())}.${JSON.stringify(field.input)}`, task,
            `$.fields.${JSON.stringify(field.id)}`, value);
        return typeof row?.file === "string" && /^workflow_[\w.-]+_[0-9]{10,}\.[\w.-]+$/i.test(row.file);
    });
    return { status: 200, body: {
        ...run, outputs, ...(batchContext?{batchContext:{...batchContext,label:cleanText(String(batchContext.label))}}:{}), ...(Object.keys(taskResolution).length && { taskResolution }), ...(task?.kind === TELA_TASK_KIND && engine.telaForTask(task) && ["queued", "running"].includes(task.status)
            ? { telaPreviewMode: telaPreviewEnabled(task) ? "enabled" : task.params.preview === undefined || task.params.preview === null ? "inherited" : "disabled",
                ...(telaPreviewEnabled(task) ? { telaPreviewAvailable: true } : {}) } : {}),
        ...(task?.kind === TELA_TASK_KIND ? { taskPrompt: typeof input?.prompt === "string" ? safeSettings({ prompt: input.prompt }).prompt : null } : {}),
        ...(wire ? { requestParameters: wire } : {}), ...(taskParameters ? { taskParameters } : {}), ...(continuation ? { continuation } : {}), ...(canvasVideoStream ? { canvasVideoStream } : {}), ...(snapshot ? { submittedReferences: snapshot } : {}), task: task ? { ...taskSummary(task), events: engine.tasks.events(task.id), ...(preview ? { preview } : {}),
            ...(task.result?.longVideoRecovery ? { longVideoRecovery: task.result.longVideoRecovery } : {}) } : null,
        logs: run.logs.map(log => {
            const wf = log.workflow || "";
            if (!fields.has(wf)) fields.set(wf,fieldsFor(engine,wf));
            return { ...log, resolution: historicalResolution(log.params ?? {}), references: historicalInputRefs(log, engine.media, url.origin, fields.get(wf)!, wasStaged), standard: standardParamsOfLog(log,fields.get(wf)!) };
        }),
    } };
}
