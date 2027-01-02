import type { EngineDatabase } from "./database.js";
import { parseJson } from "./database.js";
import { toLog, type LogRow } from "./persistence.js";
import type { GenerationLogFilter, GenerationLog } from "../contracts.js";
import { readExecutionRoute } from "../runtime/execution-route.js";

export type RunFilter = { status?: string; model?: string; platform?: string; q?: string; from?: string; to?: string; sort?: string; order?: string };
export type RunRow = {
    id: string; taskId: string | null; runtimeTaskId: string | null; logId: string | null; logCount: number;
    kind: string | null; status: string; progress: number | null; model: string | null; workflow: string | null;
    executionRouteJson?: string | null;
    historicalOmni?: string | null;
    workflowTitle?: string | null;
    workflowPhase?: string | null;
    lifecycleEvent?: string | null;
    lifecycleReason?: string | null;
    recoveryBucket?: "archiveFailed" | "reconciling" | "failed" | null;
    outputReady?: number | null;
    telaObservation?: "checking"|"archived"|null;
    platform: string | null; prompt: string | null; error: string | null;
    createdAt: string; updatedAt: string; durationMs: number | null; reclaimTarget: number;
};

const active = (status: string) => status === "queued" || status === "running";
const terminal = (status: string) => ["succeeded", "cancelled", "failed"].includes(status);
const statusFrom = (snapshot: string) => `coalesce(t.status, CASE WHEN tomb.terminal_status IN ('succeeded','failed','cancelled') THEN tomb.terminal_status END,
    CASE ${snapshot} WHEN 'success' THEN 'succeeded' ELSE ${snapshot} END)`;
const runStatus = statusFrom('l.status');
// Display only durable receipts; eligible recovery still validates original endpoint,
// provider identity, current credentials, and output evidence at the execution boundary.
const safeJson = (col: string) => `CASE WHEN json_valid(${col}) THEN ${col} ELSE '{}' END`;
const get = (col: string, path: string) => `json_extract(${safeJson(col)},'${path}')`;
const jt = (col: string, path: string) => `json_type(${safeJson(col)},'${path}')`;
const noMedia = `coalesce(json_array_length(${safeJson('t.result_json')},'$.media'),0)=0
    AND coalesce(${get('t.result_json','$.specification.status')},'')<>'mismatch'`;
const notStopped = `NOT EXISTS(SELECT 1 FROM task_events stopped WHERE stopped.task_id=t.id AND stopped.type='local_engine.manual_stop')`;
const longParent = (row: string) => `(${row}.kind='workflow' AND
    coalesce(${jt(row+'.input_json','$.longVideo')},'')='object' AND coalesce(${jt(row+'.params_json','$.longVideo')},'')='object'
    AND ${get(row+'.params_json','$.parentTaskId')} IS NULL)`;
const ordinaryComfy = `(t.kind LIKE 'comfyui:%' OR (t.kind='workflow'
    AND (t.executor IS NULL OR t.executor='comfyui')
    AND NOT ${longParent('t')}
    AND NOT EXISTS(SELECT 1 FROM tasks parent WHERE parent.id=${get('t.params_json','$.parentTaskId')} AND ${longParent('parent')})))
    AND coalesce(${get('t.params_json','$.autoSplit')},0)<>1`;
const receipt = (event: string, key: string, submissionMatch: string, extra: string) => `EXISTS(
    SELECT 1 FROM task_events o JOIN task_events sub ON sub.id=(
        SELECT s.id FROM task_events s WHERE s.task_id=t.id AND s.type='submitted'
            AND ${jt('s.payload_json',key)}='text' AND (${submissionMatch}) ORDER BY s.id DESC LIMIT 1)
    WHERE o.task_id=t.id AND o.type='${event}' AND o.id>sub.id
        AND ${get('o.payload_json',key)}=${get('sub.payload_json',key)} AND (${extra}))`;
const telaCompletedEvidence = `t.kind='tela:video' AND ${receipt('tela.output_ready','$.taskId',
    `${get('s.payload_json','$.provider')}='tela'`,
    `${jt('sub.payload_json','$.origin')}='text' AND ${get('o.payload_json','$.origin')}=${get('sub.payload_json','$.origin')}`)}`;
const telaUnknownReceipt = `t.kind='tela:video' AND ${noMedia} AND ${notStopped}
    AND ${get('t.result_json','$.telaObservationArchived')}=1
    AND coalesce(${get('t.result_json','$.telaForcedStop')},0)<>1
    AND coalesce(${get('t.result_json','$.telaRecovery.originalGone')},0)<>1
    AND ${jt('t.result_json','$.telaRecovery')}='object'
    AND EXISTS (SELECT 1 FROM task_events sub WHERE sub.id=(
        SELECT s.id FROM task_events s WHERE s.task_id=t.id AND s.type='submitted'
        AND ${get('s.payload_json','$.provider')}='tela' ORDER BY s.id DESC LIMIT 1)
        AND ${jt('sub.payload_json','$.origin')}='text' AND ${jt('sub.payload_json','$.taskId')}='text'
        AND ${get('sub.payload_json','$.taskId')}=${get('t.result_json','$.remoteTaskId')})`;
const comfyCompletedEvidence = `(${ordinaryComfy}) AND ${noMedia} AND ${notStopped} AND
    ${receipt('comfy.output_ready','$.promptId','1',
        `${jt('o.payload_json','$.comfyUrl')}='text' AND
        (${get('sub.payload_json','$.comfyUrl')} IS NULL OR ${get('sub.payload_json','$.comfyUrl')}=${get('o.payload_json','$.comfyUrl')})
        AND ${jt('o.payload_json','$.files')}='array' AND json_array_length(${safeJson('o.payload_json')},'$.files')>0
        AND NOT EXISTS(SELECT 1 FROM task_events later WHERE later.task_id=t.id AND later.id>o.id AND later.type='comfy.submit_intent')`)}`;
const runningHubCompletedEvidence = `t.kind LIKE 'runninghub:%' AND ${noMedia} AND ${notStopped} AND
    ${receipt('runninghub.output_ready','$.taskId',`${get('s.payload_json','$.backend')}='runninghub'`,
        `${jt('sub.payload_json','$.config.baseUrl')}='text' AND ${jt('sub.payload_json','$.credentialFingerprint')}='text'
        AND length(${get('sub.payload_json','$.credentialFingerprint')})>0
        AND NOT EXISTS(SELECT 1 FROM task_events later WHERE later.task_id=t.id AND later.id>sub.id AND later.type='submitted')
        AND NOT EXISTS(SELECT 1 FROM task_events later WHERE later.task_id=t.id AND later.id>o.id AND later.type='submission_intent')`)}`;
const completedEvidence = `(${telaCompletedEvidence} OR ${comfyCompletedEvidence} OR ${runningHubCompletedEvidence})`;
/** Shared by the task-center read model and the v1 video response. */
export function hasCompletedArchiveEvidence(db: EngineDatabase, taskId: string) {
    return Boolean(db.prepare(`SELECT 1 FROM tasks t WHERE t.id=? AND t.status='failed' AND ${completedEvidence}`).get(taskId));
}
// Same persisted evidence for the status badge, quick filters, and runtime counters.
const phaseJoin = `LEFT JOIN task_events phase ON phase.id=(
            SELECT e.id FROM task_events e WHERE e.task_id=t.id
                AND e.type IN ('engine_handoff_wait','engine_autostart','engine_spawned','engine_ready','h3_queued','h3_dispatching',
                    'submission_intent','submission_accepted','submission_not_submitted','submission_unknown','submitted',
                    'tela.progress','tela.output_ready','comfy.output_ready','runninghub.output_ready','tela.archive_recheck_started','tela.archive_recheck_failed','tela.observation_recheck_started','tela.observation_recheck_pending','tela.observation_resumed','execution_started','sampling_started','progress')
            ORDER BY e.id DESC LIMIT 1)`;
const recoveryBucket = `CASE WHEN t.status='failed' THEN CASE
    WHEN ${completedEvidence} THEN 'archiveFailed'
    WHEN ${get('t.result_json','$.telaObservationArchived')}=1
        OR ${get('t.result_json','$.workflowObservation.phase')} IN ('checking','archived')
        OR ${get('t.result_json','$.submission.outcome')}='unknown'
        OR phase.type='submission_unknown'
        OR instr(coalesce(t.error,''),'提交状态未确认')>0
        OR instr(coalesce(t.error,''),'提交结果未知')>0
        OR instr(coalesce(t.error,''),'未保存 Tela 任务回执')>0
    THEN 'reconciling' ELSE 'failed' END END`;
const oldStatus = (value: string): GenerationLog["status"] => (value === "succeeded" ? "success" : value) as GenerationLog["status"];

// Runtime state always wins, even when a workflow crashes before updating its log. Only the latest
// exact-ID snapshot supplies display metadata. Other snapshots remain reachable from the same run.
function runs(keyClause = "") {
    return `WITH owners AS (
        SELECT run_id, max(CASE WHEN source = 'task' THEN owner END) AS task_id,
            sum(source = 'log') AS log_count, min(created_at) AS first_at
        FROM run_sources ${keyClause} GROUP BY run_id
    ), runs AS (
        SELECT o.run_id AS id, t.id AS taskId,
            CASE WHEN substr(o.run_id,1,5)='task:' THEN substr(o.run_id,6) END AS runtimeTaskId,
            l.id AS logId, o.log_count AS logCount, t.kind,
            ${runStatus} AS status,
            CASE WHEN t.kind='workflow' AND t.status IN ('running','queued') AND coalesce(h.long_parent,0)=0
                 AND (NOT json_valid(t.result_json) OR coalesce(json_extract(t.result_json,'$.workflowObservation.phase'),'') <> 'sampling')
                 THEN NULL ELSE t.progress END AS progress,
            CASE WHEN t.kind='workflow' AND coalesce(h.long_parent,0)=0 AND json_valid(t.result_json)
                 THEN json_extract(t.result_json,'$.workflowObservation.phase') END AS workflowPhase,
            phase.type AS lifecycleEvent,
            ${recoveryBucket} AS recoveryBucket,
            CASE WHEN ${completedEvidence} THEN 1 ELSE 0 END AS outputReady,
            CASE WHEN json_valid(phase.payload_json) THEN json_extract(phase.payload_json,'$.reason') END AS lifecycleReason,
            coalesce(json_extract(h.execution_route,'$.requestedModel'),json_extract(s.execution_route,'$.requestedModel'),
                nullif(l.model,''),nullif(t.model,''),h.model_hint) AS model,
            coalesce(json_extract(h.execution_route,'$.workflowId'),json_extract(s.execution_route,'$.workflowId'),
                nullif(l.workflow,''),h.workflow_hint,
                CASE WHEN t.kind='workflow' THEN nullif(t.model,'') END,
                CASE WHEN t.kind='tela:video' AND (nullif(t.model,'') LIKE 'tela-h3-preset-%' OR nullif(t.model,'') LIKE 'tela-magi2-preset-%') THEN t.model END) AS workflow,
            coalesce(h.execution_route,s.execution_route) AS executionRouteJson,
            coalesce(json_extract(h.execution_route,'$.workflowTitle'),json_extract(s.execution_route,'$.workflowTitle')) AS workflowTitle,
            CASE WHEN json_valid(l.params_json) AND json_type(l.params_json,'$.omni')='object'
                AND json_extract(l.params_json,'$.omni.workflow')=l.workflow THEN 'omni' END AS historicalOmni,
            coalesce(nullif(l.platform,''),nullif(t.executor,''),t.kind) AS platform,
            substr(coalesce(nullif(l.prompt,''), h.prompt_hint),1,512) AS prompt,
            substr(CASE WHEN t.id IS NULL THEN l.error WHEN t.status='failed' THEN coalesce(t.error,l.error) ELSE t.error END,1,512) AS error,
            CASE WHEN t.kind='tela:video' AND t.status='failed' AND json_valid(t.result_json) THEN
                CASE WHEN json_extract(t.result_json,'$.telaObservationArchived')=1 THEN
                    CASE WHEN json_type(t.result_json,'$.telaRecovery.nextAt')='integer' OR phase.type='tela.observation_recheck_started' THEN 'checking' ELSE 'archived' END END END AS telaObservation,
            coalesce(t.created_at,o.first_at) AS createdAt,
            CASE WHEN l.updated_at > coalesce(t.updated_at,'') THEN l.updated_at ELSE t.updated_at END AS updatedAt,
            coalesce(nullif(l.duration_ms,0), CASE WHEN t.status IN ('succeeded','failed','cancelled') THEN
                nullif(max(0,round((julianday(t.updated_at)-julianday(t.created_at))*86400000)),0) END) AS durationMs,
            CASE WHEN (${completedEvidence} OR (${ordinaryComfy}) OR (${telaUnknownReceipt}))
                AND NOT EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=t.id AND e.type='local_engine.manual_stop')
                AND (t.kind<>'tela:video' OR (coalesce(${get('t.result_json','$.telaRecovery.originalGone')},0)<>1 AND coalesce(${get('t.result_json','$.telaForcedStop')},0)<>1))
                AND (NOT json_valid(t.result_json) OR coalesce(json_extract(t.result_json,'$.submission.outcome'),'') <> 'not_submitted') THEN 1 ELSE 0 END AS reclaimTarget
        FROM owners o
        LEFT JOIN tasks t ON t.id=o.task_id
        LEFT JOIN task_tombstones tomb ON t.id IS NULL AND substr(o.run_id,1,5)='task:' AND tomb.task_id=substr(o.run_id,6)
        LEFT JOIN run_sources h ON h.source='task' AND h.owner=t.id
        LEFT JOIN generation_logs l ON l.id=(
            SELECT i.owner FROM run_sources i WHERE i.run_id=o.run_id AND i.source='log'
            ORDER BY i.created_at DESC,i.owner DESC LIMIT 1)
        LEFT JOIN run_sources s ON s.source='log' AND s.owner=l.id
        ${phaseJoin}
    )`;
}

function where(filter: RunFilter) {
    const terms: string[] = [], args: string[] = [];
    const add = (sql: string, ...values: string[]) => { terms.push(sql); args.push(...values); };
    if (filter.status === "active") add("status IN ('running','queued')");
    else if (filter.status === "reconciling") add("recoveryBucket='reconciling'");
    else if (filter.status === "archive_failed") add("recoveryBucket='archiveFailed'");
    else if (filter.status === "execution_failed") add("recoveryBucket='failed'");
    else if (filter.status) add("status=?", filter.status === "success" ? "succeeded" : filter.status);
    if (filter.from) add("createdAt >= ?", filter.from);
    if (filter.to) add("createdAt <= ?", filter.to);
    if (filter.model) add("(coalesce(workflow,model,'(未命名)')=? OR model=? OR workflow=?)", filter.model, filter.model, filter.model);
    if (filter.platform) add("platform=?", filter.platform);
    if (filter.q) {
        const key = `%${filter.q.replace(/[\\%_]/g, "\\$&")}%`;
        // Only explicit searches examine full prompts and older snapshots. No cross-run text matching.
        const like = (s: string) => `${s} LIKE ? ESCAPE '\\'`;
        const current = ["r.id","r.model","r.workflow","r.workflowTitle","r.error","r.prompt",
            "CASE WHEN json_valid(r.executionRouteJson) THEN json_extract(r.executionRouteJson,'$.nativeModel') END",
            "CASE WHEN json_valid(r.executionRouteJson) THEN json_extract(r.executionRouteJson,'$.observedModel') END"].map(like);
        const history = ["l.id","l.prompt","l.workflow","l.model","l.error"].map(like);
        add(`(${current.join(" OR ")} OR EXISTS(SELECT 1 FROM run_sources x JOIN generation_logs l ON l.id=x.owner
            WHERE x.run_id=r.id AND x.source='log' AND (${history.join(" OR ")}))
            OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=r.taskId AND (${like("t.error")}
                OR ${like("CASE WHEN json_valid(t.input_json) THEN json_extract(t.input_json,'$.prompt') END")})))`,
            ...Array<string>(current.length + history.length + 2).fill(key));
    }
    return { sql: terms.length ? "WHERE " + terms.join(" AND ") : "", args };
}

const sorts = new Map(Object.entries({
    createdAt: "createdAt", durationMs: "durationMs", status: "status", model: "coalesce(model,workflow)",
    workflow: "coalesce(workflow,model)", platform: "platform", progress: "progress",
}));
const by = (filter: RunFilter) => {
    const col = sorts.get(filter.sort ?? "") ?? "createdAt";
    return `ORDER BY (${col} IS NULL), ${col} ${filter.order === "asc" ? "ASC" : "DESC"}, createdAt DESC, id ASC`;
};

export type RunOutput = { url: string; storageKey?: string; mimeType?: string; name?: string };
function refsFor(db: EngineDatabase, ids: string[]) {
    const refs = new Map<string, Map<string, RunOutput>>();
    if (!ids.length) return refs;
    const rows = db.prepare(`SELECT run_id,media_refs FROM run_sources
        WHERE run_id IN (SELECT value FROM json_each(?)) AND media_refs <> '[]'
        ORDER BY run_id,source DESC,created_at DESC,owner DESC`).all(JSON.stringify(ids));
    for (const row of rows) {
        const id = String(row.run_id);
        let group = refs.get(id);
        if (!group) refs.set(id, group = new Map());
        for (const ref of parseJson<Partial<RunOutput>[]>(String(row.media_refs), [])) {
            let key = ref.storageKey;
            const raw = typeof ref.url === "string" ? ref.url : "";
            let href: string | undefined;
            if (raw && !/[\\\u0000-\u001f\u007f]/.test(raw)) {
                try {
                    const url = new URL(raw, "http://engine.invalid");
                    const local = raw.startsWith("/") && !raw.startsWith("//");
                    if (local || /^https?:\/\//i.test(raw) && !url.username && !url.password) href = raw;
                    if (!key && local && url.pathname.startsWith("/media/")) key = decodeURIComponent(url.pathname.slice(7)) || undefined;
                } catch { /* an invalid legacy URL isn't an actionable output */ }
            }
            const url = key ? "/media/" + encodeURIComponent(key) : href;
            if (!url) continue;
            const unique = key ? "key:" + key : "url:" + url;
            const existing = group.get(unique);
            group.set(unique, { ...existing, url: existing?.url || url, ...(key ? { storageKey: key } : {}),
                ...(existing?.name || !ref.name ? {} : { name: ref.name }),
                ...(existing?.mimeType || !ref.mimeType ? {} : { mimeType: ref.mimeType }) });
        }
    }
    return refs;
}

/** Project the last relevant persisted event. Terminal state always wins;
 * unknown submission/observation evidence is distinct from a confirmed execution failure. */
function lifecycle(row: RunRow) {
    const live = active(row.status);
    if (row.status === "cancelled" || row.status === "succeeded" || row.status === "awaiting_confirmation") return undefined;
    if (row.outputReady) return live || row.status === "failed" && row.lifecycleEvent === "tela.archive_recheck_started" ? "archiving" : row.status === "failed" ? "archive_failed" : undefined;
    if (row.recoveryBucket === "reconciling" || row.telaObservation === "checking" || row.telaObservation === "archived" || row.workflowPhase === "checking" || row.workflowPhase === "archived"
        || row.lifecycleEvent === "submission_unknown" || /提交状态未确认|提交结果未知|未保存 Tela 任务回执/.test(row.error ?? "")) return "reconciling";
    if (!live) return undefined;
    switch (row.lifecycleEvent) {
        case "engine_handoff_wait": return row.lifecycleReason === "canvas_batch_queue" ? "waiting_batch" : row.lifecycleReason === "admission_queue" ? "waiting_dispatch" : row.lifecycleReason === "peer_work" ? "waiting_resource" : row.lifecycleReason === "startup_protection" || row.lifecycleReason === "peer_starting" ? "startup_protection" : "switching_engine";
        case "engine_autostart": case "engine_spawned": return "starting_engine";
        case "engine_ready": case "h3_dispatching": case "submission_intent": return "submitting";
        case "submission_accepted": case "submitted": return "accepted";
        case "tela.progress": case "execution_started": case "sampling_started": case "progress": return "executing";
        case "h3_queued": return "waiting_dispatch";
        default: return undefined;
    }
}
function item(row: RunRow, outputs: RunOutput[]) {
    const { reclaimTarget, telaObservation, workflowPhase, executionRouteJson, historicalOmni, workflowTitle: _title, lifecycleEvent: _event, lifecycleReason: _reason, outputReady: _ready, recoveryBucket: _bucket, ...value } = row;
    const phase = lifecycle(row);
    const executionRoute = readExecutionRoute(parseJson<unknown>(executionRouteJson ?? "", null));
    return { ...value, ...(phase ? { lifecyclePhase: phase } : {}), ...(workflowPhase ? {workflowPhase} : {}), ...(telaObservation?{telaObservation}:{}), outputCount: outputs.length, previewOutputs: outputs.slice(0,3),
        ...(executionRoute ? { executionRoute } : historicalOmni ? { historicalOmni: true } : {}),
        canCancel: Boolean(value.taskId && active(value.status)),
        canReclaim: Boolean(reclaimTarget && value.status === "failed") };
}

export function listRuns(db: EngineDatabase, filter: RunFilter, limit: number, offset: number) {
    const f = where(filter);
    let rows: RunRow[], total;
    if (!f.sql && (!filter.sort || filter.sort === "createdAt")) {
        // Default polling: paginate using only the compact covering index; fetch heavyweight
        // table rows by primary key for the visible page instead of joining the whole archive.
        const keys = db.prepare(`SELECT run_id, coalesce(max(CASE WHEN source='task' THEN created_at END),min(created_at)) AS at
            FROM run_sources GROUP BY run_id ORDER BY at ${filter.order === "asc" ? "ASC" : "DESC"},run_id ASC LIMIT ? OFFSET ?`)
            .all(limit,offset).map(r => String(r.run_id));
        rows = keys.length ? db.prepare(runs("WHERE run_id IN (SELECT value FROM json_each(?))") + " SELECT * FROM runs " + by(filter))
            .all(JSON.stringify(keys)) as RunRow[] : [];
        total = db.prepare("SELECT count(*) AS n FROM (SELECT run_id FROM run_sources GROUP BY run_id)").get()!.n;
    } else {
        const core = runs() + ` SELECT r.* FROM runs r ${f.sql}`;
        rows = db.prepare(core + " " + by(filter) + " LIMIT ? OFFSET ?").all(...f.args,limit,offset) as RunRow[];
        total = db.prepare(`SELECT count(*) AS n FROM (${core})`).get(...f.args)!.n;
    }
    const refs = refsFor(db, rows.map(r => r.id));
    return { object: "list", data: rows.map(r => item(r, [...refs.get(r.id)?.values() ?? []])), total, limit, offset };
}

/** Exact IDs only, for expanded batch rows. The normal list remains backward compatible. */
export function readRunSummaries(db: EngineDatabase, ids: string[]) {
    if (!ids.length) return [];
    const rows = db.prepare(runs("WHERE run_id IN (SELECT value FROM json_each(?))") + " SELECT * FROM runs")
        .all(JSON.stringify([...new Set(ids)])) as RunRow[];
    const refs = refsFor(db, rows.map(r => r.id));
    return rows.map(r => item(r, [...refs.get(r.id)?.values() ?? []]));
}

/** One list identity per registered batch or independent run. Membership is proved only
 * by the persisted request ledger; timestamps, prompt equality and model names are not identities.
 * Pagination happens after grouping, and the normal run API remains unchanged. */
export function listGroupedRuns(db: EngineDatabase, filter: RunFilter, limit: number, offset: number) {
    if (!db.prepare("SELECT 1 FROM canvas_video_batches LIMIT 1").get()) {
        const result=listRuns(db,filter,limit,offset);
        return {...result,data:result.data.map(row=>({...row,entryType:"run" as const}))};
    }
    const f = where(filter);
    const fast = !f.sql && (!filter.sort || filter.sort === "createdAt");
    const base = fast
        ? `WITH runs AS (SELECT run_id AS id, coalesce(max(CASE WHEN source='task' THEN created_at END),min(created_at)) AS createdAt,
            NULL AS model,NULL AS workflow,NULL AS platform,NULL AS status,NULL AS durationMs,NULL AS progress
            FROM run_sources GROUP BY run_id)`
        : runs();
    const segmentTerms: string[] = [], segmentArgs: string[] = [];
    const term = (sql: string, ...args: string[]) => { segmentTerms.push(sql); segmentArgs.push(...args); };
    if (filter.status === "active") term("state IN ('waiting','queued','running','awaiting_writeback')");
    else if (filter.status === "queued") term("state IN ('waiting','queued')");
    else if (filter.status === "running") term("state IN ('running','awaiting_writeback')");
    else if (filter.status === "succeeded" || filter.status === "success") term("state IN ('written_back','reused','archived','selection_skipped')");
    else if (filter.status === "failed" || filter.status === "execution_failed") term("state IN ('failed','blocked','not_submitted')");
    else if (filter.status === "reconciling") term("state IN ('reconciling','unverified')");
    else if (filter.status === "archive_failed") term("0");
    else if (filter.status) term("state=?", filter.status);
    if (filter.from) term("createdAt>=?",filter.from);
    if (filter.to) term("createdAt<=?",filter.to);
    if (filter.model) term("model=?",filter.model);
    if (filter.platform) term("platform=?",filter.platform);
    if (filter.q) term("instr(lower(batchId||' '||label||' '||model||' '||coalesce(error,'')),lower(?))>0",filter.q);
    const match = segmentTerms.length ? "WHERE " + segmentTerms.join(" AND ") : "";
    const cte = base + `,
        membership AS (
            SELECT 'task:'||v.task_id AS run_id,b.batch_id,b.segment_key
            FROM canvas_video_batch_requests b JOIN video_submissions v ON v.request_id=b.request_id
        ), attempts AS (
            SELECT b.batch_id,b.segment_key,coalesce(t.executor,t.kind) AS platform,t.error,
                CASE WHEN v.not_submitted=1 THEN 'not_submitted' ELSE coalesce(t.status,z.terminal_status,'unverified') END AS state,
                row_number() OVER(PARTITION BY b.batch_id,b.segment_key ORDER BY b.created_at DESC,b.request_id DESC) AS seq
            FROM canvas_video_batch_requests b LEFT JOIN video_submissions v ON v.request_id=b.request_id
            LEFT JOIN tasks t ON t.id=v.task_id LEFT JOIN task_tombstones z ON z.task_id=v.task_id
        ), segments AS (
            SELECT b.id AS batchId,b.created_at AS createdAt,json_extract(s.value,'$.label') AS label,
                json_extract(s.value,'$.model') AS model,a.platform,coalesce(p.error,a.error) AS error,
                CASE WHEN coalesce(p.state,'waiting')<>'waiting' THEN p.state
                     WHEN a.state='succeeded' THEN 'awaiting_writeback' ELSE coalesce(a.state,'waiting') END AS state
            FROM canvas_video_batches b JOIN json_each(b.manifest_json,'$.segments') s
            LEFT JOIN canvas_video_batch_reports p ON p.batch_id=b.id AND p.segment_key=json_extract(s.value,'$.key')
            LEFT JOIN attempts a ON a.batch_id=b.id AND a.segment_key=json_extract(s.value,'$.key') AND a.seq=1
        ), batch_stats AS (
            SELECT batchId,createdAt,count(*) AS segmentCount,min(model) AS model,
                CASE WHEN count(DISTINCT model)>1 THEN count(DISTINCT model)||' 个模型' ELSE min(model) END AS modelLabel,
                CASE WHEN count(DISTINCT platform)>1 THEN 'multi' ELSE min(platform) END AS platform,
                sum(state IN ('written_back','reused','archived','selection_skipped')) AS completed,
                sum(state='written_back') AS writtenBack,
                sum(state IN ('failed','blocked','reconciling','awaiting_confirmation','unverified','not_submitted')) AS problems,
                sum(state='cancelled') AS cancelled,
                sum(state='running') AS running,
                sum(state='queued') AS queued,
                sum(state='awaiting_writeback') AS awaitingWriteback,
                sum(state='waiting') AS waiting
            FROM segments GROUP BY batchId,createdAt
        ), matching_runs AS (SELECT r.* FROM runs r ${f.sql}),
        entries AS (
            SELECT r.id,r.createdAt,r.model,r.workflow,r.platform,r.status,r.durationMs,r.progress,
                NULL AS batchId FROM matching_runs r WHERE NOT EXISTS(SELECT 1 FROM membership m WHERE m.run_id=r.id)
            UNION ALL
            SELECT 'batch:'||b.batchId,b.createdAt,b.modelLabel,NULL,b.platform,
                CASE WHEN b.running+b.awaitingWriteback>0 THEN 'running'
                     WHEN b.queued+b.waiting>0 THEN 'queued'
                     WHEN b.problems>0 THEN 'failed'
                     WHEN b.completed=b.segmentCount THEN 'succeeded'
                     WHEN b.cancelled=b.segmentCount THEN 'cancelled' ELSE 'failed' END,
                NULL,1.0*b.completed/b.segmentCount,b.batchId FROM batch_stats b
            WHERE b.batchId IN (SELECT batchId FROM segments ${match})
              OR b.batchId IN (SELECT m.batch_id FROM membership m JOIN matching_runs r ON r.id=m.run_id)
        )`;
    const args = [...f.args,...segmentArgs];
    const keys = db.prepare(cte + " SELECT * FROM entries " + by(filter) + " LIMIT ? OFFSET ?").all(...args,limit,offset);
    const total = Number(db.prepare(cte + " SELECT count(*) AS n FROM entries").get(...args)!.n);
    const ordinary = new Map(readRunSummaries(db, keys.filter(k => !k.batchId).map(k=>String(k.id))).map(row=>[row.id,row]));
    const batchIds = keys.filter(k=>k.batchId).map(k=>String(k.batchId));
    const stats = batchIds.length ? db.prepare(cte.slice(0,cte.indexOf(", matching_runs AS")) + ` SELECT b.*,a.state AS admissionState,a.expires_at AS expiresAt
        FROM batch_stats b LEFT JOIN canvas_batch_admission a ON a.batch_id=b.batchId
        WHERE b.batchId IN (SELECT value FROM json_each(?))`).all(JSON.stringify(batchIds)) : [];
    const batches = new Map(stats.map(b=>[b.batchId,b]));
    // Only visible groups need their exact child run identities, e.g. for export.
    const children = new Map<string,string[]>();
    if (batchIds.length) for (const row of db.prepare(`SELECT DISTINCT b.batch_id AS batchId,x.run_id AS runId,b.created_at AS at,b.request_id AS requestId
        FROM canvas_video_batch_requests b JOIN video_submissions v ON v.request_id=b.request_id
        JOIN run_sources x ON x.run_id='task:'||v.task_id WHERE b.batch_id IN (SELECT value FROM json_each(?)) ORDER BY at,requestId`).all(JSON.stringify(batchIds))) {
        const id=String(row.batchId);const list=children.get(id)??[];if(!list.includes(String(row.runId)))list.push(String(row.runId));children.set(id,list);
    }
    const data = keys.flatMap<Record<string,unknown>>(k => {
        if (!k.batchId) { const row=ordinary.get(String(k.id)); return row?[{...row,entryType:"run" as const}]:[]; }
        const b=batches.get(k.batchId);
        if(!b)return [];
        const {admissionState,expiresAt,...counts}=b;
        const admission=typeof admissionState==="string" ? {state: ["active","ready"].includes(admissionState) && Number(expiresAt)<=Date.now() ? "expired":admissionState,expiresAt:Number(expiresAt)}:undefined;
        return [{ entryType:"batch" as const,id:String(k.id),createdAt:String(k.createdAt),status:String(k.status),progress:Number(k.progress),
            model: k.model,platform:k.platform,batch:{...counts,admission,runIds:children.get(String(k.batchId))??[]} }];
    });
    return {object:"list",data,total,limit,offset};
}

/** Global task counts are based on durable runtime tasks, never the visible page
 * or historical generation logs. A confirmed missing archive/unknown receipt is
 * shown separately from true failed execution. */
export function runtimeRunCounts(db: EngineDatabase) {
    const counts = { running:0, queued:0, reconciling:0, archiveFailed:0, failed:0 };
    const live = db.prepare("SELECT status,count(*) AS n FROM tasks WHERE status IN ('running','queued') GROUP BY status").all();
    for (const row of live) counts[row.status as "running"|"queued"] = Number(row.n);
    // Only failed runtime rows need recovery classification; avoid reading full result blobs into JS.
    const rows = db.prepare(`SELECT ${recoveryBucket} AS bucket,
        count(*) AS n FROM tasks t ${phaseJoin} WHERE t.status='failed' GROUP BY bucket`).all();
    for (const row of rows) counts[row.bucket as "archiveFailed"|"reconciling"|"failed"]=Number(row.n);
    return counts;
}
export function summarizeRuns(db: EngineDatabase, filter: RunFilter) {
    const f = where(filter);
    const core = runs() + `, filtered AS (SELECT * FROM runs r ${f.sql}),
        ranked AS (SELECT coalesce(workflow,model,'(未命名)') AS name,status,createdAt,platform,
            row_number() OVER(PARTITION BY coalesce(workflow,model,'(未命名)') ORDER BY createdAt DESC,id ASC) AS seq FROM filtered)`;
    const groups = db.prepare(core + ` SELECT name AS workflow,json_group_array(DISTINCT platform) AS linkedPlatforms,count(*) AS total,sum(status='succeeded') AS succeeded,
        sum(status='failed') AS failed,sum(status IN ('queued','running')) AS running,max(createdAt) AS lastAt,
        max(CASE WHEN seq=1 THEN status END) AS lastStatus FROM ranked GROUP BY name ORDER BY lastAt DESC,name`).all(...f.args);
    const platforms = new Set<string>();
    const data = groups.map(({ linkedPlatforms, ...row }) => {
        for (const name of parseJson<unknown[]>(String(linkedPlatforms), [])) {
            if (typeof name === "string" && name) platforms.add(name);
        }
        return row;
    });
    return { data, platforms: [...platforms].sort() };
}

export function readRun(db: EngineDatabase, id: string) {
    const row = db.prepare(runs("WHERE run_id=?") + " SELECT * FROM runs").get(id) as RunRow | undefined;
    if (!row) return null;
    const outputs = [...refsFor(db,[id]).get(id)?.values() ?? []];
    const logs = db.prepare(`SELECT l.* FROM run_sources x JOIN generation_logs l ON l.id=x.owner
        WHERE x.run_id=? AND x.source='log' ORDER BY x.created_at DESC,x.owner DESC`).all(id) as LogRow[];
    const t = row.taskId ? db.prepare(`SELECT
        CASE WHEN json_valid(input_json) THEN CASE WHEN json_type(input_json,'$.prompt')='text' THEN json_extract(input_json,'$.prompt') END END AS prompt,
        error FROM tasks WHERE id=?`).get(row.taskId) : null;
    return { ...item(row, outputs),
        prompt: logs[0]?.prompt || (typeof t?.prompt === "string" ? t.prompt : null),
        error: row.taskId && row.status !== "failed" ? t?.error ?? null : t?.error ?? logs[0]?.error ?? null,
        outputs, logs: logs.map(toLog) };
}

export function deleteRunLogs(db: EngineDatabase, ids: string[]): number | "active" | "missing" {
    db.exec("BEGIN IMMEDIATE");
    try {
        const keys = JSON.stringify([...new Set(ids)]);
        const rows = db.prepare(runs("WHERE run_id IN (SELECT value FROM json_each(?))") + " SELECT id,status FROM runs").all(keys);
        if (rows.length !== new Set(ids).size || rows.some(r => !terminal(String(r.status)))) {
            db.exec("ROLLBACK");
            return rows.length !== new Set(ids).size ? "missing" : "active";
        }
        const removed = Number(db.prepare(`DELETE FROM generation_logs WHERE id IN (
            SELECT owner FROM run_sources WHERE run_id IN (SELECT value FROM json_each(?)) AND source='log')`).run(keys).changes);
        db.exec("COMMIT");
        return removed;
    } catch (e) { db.exec("ROLLBACK"); throw e; }
}

// The legacy endpoint keeps snapshot IDs and payloads for existing clients. The
// execution status comes from the same task/tombstone precedence as /api/runs.
const snapshotJoin = `FROM generation_logs l JOIN run_sources x ON x.source='log' AND x.owner=l.id
    LEFT JOIN tasks t ON x.run_id='task:' || t.id AND t.id=substr(x.run_id,6)
    LEFT JOIN task_tombstones tomb ON t.id IS NULL AND substr(x.run_id,1,5)='task:' AND tomb.task_id=substr(x.run_id,6)
    LEFT JOIN generation_logs last ON t.id IS NULL AND tomb.task_id IS NULL AND last.id=(
        SELECT i.owner FROM run_sources i WHERE i.run_id=x.run_id AND i.source='log'
        ORDER BY i.created_at DESC,i.owner DESC LIMIT 1)`;
const snapshotStatus = statusFrom("coalesce(last.status,l.status)");
export function listRunSnapshots(db: EngineDatabase, filter: GenerationLogFilter, limit: number, offset: number) {
    const clauses: string[] = [], args: string[] = [];
    const add = (sql: string, ...params: string[]) => { clauses.push(sql); args.push(...params); };
    if (filter.status === ("active" as string)) add(`(${snapshotStatus}) IN ('running','queued')`);
    else if (filter.status) add(`(${snapshotStatus}) = ?`, filter.status === "success" ? "succeeded" : filter.status);
    if (filter.platform) add("l.platform = ?", filter.platform);
    if (filter.model) add("l.model = ?", filter.model);
    if (filter.from) add("l.created_at >= ?", filter.from);
    if (filter.to) add("l.created_at <= ?", filter.to);
    if (filter.q) {
        const like = '%' + filter.q + '%';
        add("(l.prompt LIKE ? OR l.workflow LIKE ? OR l.model LIKE ? OR l.error LIKE ?)", like, like, like, like);
    }
    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    const sortable = new Map<string,string>([["createdAt","l.created_at"],["durationMs","nullif(l.duration_ms,0)"],
        ["status","effective_status"],["model","nullif(l.model,'')"],["platform","nullif(l.platform,'')"],["workflow","nullif(l.workflow,'')"]]);
    const column = sortable.get(filter.sort ?? "") ?? "l.created_at";
    const order = filter.sort && filter.order === "asc" ? "ASC" : "DESC";
    const total = Number(db.prepare(`SELECT count(*) AS total ${snapshotJoin} ${where}`).get(...args)?.total ?? 0);
    const rows = db.prepare(`SELECT l.*, ${snapshotStatus} AS effective_status ${snapshotJoin} ${where}
        ORDER BY (${column} IS NULL), ${column} ${order}, l.created_at DESC, l.id ASC LIMIT ? OFFSET ?`)
        .all(...args,limit,offset) as (LogRow & {effective_status: string})[];
    return { data: rows.map(row => toLog({...row,status:oldStatus(row.effective_status)})), total };
}

export function deleteRunSnapshots(db: EngineDatabase, ids: string[]): number | "active" {
    db.exec("BEGIN IMMEDIATE");
    try {
        const keys = JSON.stringify([...new Set(ids)]);
        const states = db.prepare(`SELECT ${snapshotStatus} AS status ${snapshotJoin}
            WHERE l.id IN (SELECT value FROM json_each(?))`).all(keys);
        if (states.some(row => !terminal(String(row.status)))) {
            db.exec("ROLLBACK");
            return "active";
        }
        const result = db.prepare("DELETE FROM generation_logs WHERE id IN (SELECT value FROM json_each(?))").run(keys);
        db.exec("COMMIT");
        return Number(result.changes);
    } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function summarizeRunSnapshots(db: EngineDatabase) {
    const result = summarizeRuns(db, {});
    return { ...result, data: result.data.map(row => ({...row, lastStatus: oldStatus(String(row.lastStatus))})) };
}
