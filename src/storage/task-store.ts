import type { RuntimeTask, RuntimeTaskEvent, RuntimeTaskStatus, TaskPatch, TaskStore } from "../contracts.js";
import { nowIso, parseJson, type EngineDatabase } from "./database.js";

type TaskRow = {
    id: string; kind: string; status: RuntimeTaskStatus; progress: number;
    input_json: string; params_json: string; result_json: string | null; error: string | null;
    outputs_json: string; parent_task_id: string | null; project_id: string | null;
    node_id: string | null; segment_id: string | null; executor: string | null; model: string | null;
    created_at: string; updated_at: string;
};

const TERMINAL: RuntimeTaskStatus[] = ["succeeded", "failed", "cancelled"];

function toTask(row: TaskRow): RuntimeTask {
    const task: RuntimeTask = {
        id: row.id, kind: row.kind, status: row.status, progress: row.progress,
        input: parseJson(row.input_json, {}), params: parseJson(row.params_json, {}),
        result: row.result_json ? parseJson(row.result_json, null) : null,
        error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
        outputs: parseJson(row.outputs_json, []),
    };
    if (row.parent_task_id) task.parentTaskId = row.parent_task_id;
    if (row.project_id) task.projectId = row.project_id;
    if (row.node_id) task.nodeId = row.node_id;
    if (row.segment_id) task.segmentId = row.segment_id;
    if (row.executor) task.executor = row.executor;
    if (row.model) task.model = row.model;
    return task;
}

const SUMMARY = `id, kind, status, progress, '{}' AS input_json, result_json, error,
    outputs_json, parent_task_id, project_id, node_id, segment_id, executor, model, created_at, updated_at`;

// OpenAI 视频状态还要两个原字符串。不要为此把整份工作流和输入素材搬回 JS。
const VIDEO_OPTIONS = `CASE WHEN json_valid(params_json)
    THEN json_patch(json_patch(json_patch(json_object('seconds', json_extract(params_json, '$.seconds'), 'size', json_extract(params_json, '$.size')),
        CASE WHEN kind = 'tela:video' AND json_type(params_json, '$.preview') IN ('true','false','text')
            THEN json_object('preview', params_json -> '$.preview') ELSE '{}' END),
        CASE WHEN json_type(params_json, '$.executionRoute')='object' AND length(json_extract(params_json, '$.executionRoute'))<=8192
            THEN json_object('executionRoute',params_json -> '$.executionRoute') ELSE '{}' END),
        CASE WHEN json_type(params_json, '$.executionOnly')='object' AND length(json_extract(params_json, '$.executionOnly'))<=4096
            THEN json_object('executionOnly',params_json -> '$.executionOnly') ELSE '{}' END)
    ELSE '{}' END`;

export type EngineTaskStore = TaskStore & {
    getState(id: string): Pick<RuntimeTask, "status" | "progress"> | null;
    getSummary(id: string, video?: boolean): RuntimeTask | null;
};

/** 独立服务的任务台账：tasks + task_events 两张表，语义对齐宿主实现（status 变更自动追事件）。 */
export function createEngineTaskStore(db: EngineDatabase): EngineTaskStore {
    const state = db.prepare("SELECT status, progress FROM tasks WHERE id = ?");
    const summary = db.prepare(`SELECT ${SUMMARY}, CASE
        WHEN json_valid(params_json) AND json_type(params_json,'$.executionOnly')='object' AND length(json_extract(params_json,'$.executionOnly'))<=4096
        THEN json_object('executionOnly',params_json -> '$.executionOnly') ELSE '{}' END AS params_json FROM tasks WHERE id = ?`);
    const videoSummary = db.prepare(`SELECT ${SUMMARY}, ${VIDEO_OPTIONS} AS params_json FROM tasks WHERE id = ?`);
    function getState(id: string) {
        const row = state.get(id) as Pick<RuntimeTask, "status" | "progress"> | undefined;
        return row ?? null;
    }
    const read = (id: string) => db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    const mustRead = (id: string) => {
        const row = read(id);
        if (!row) throw new Error(`任务不存在：${id}`);
        return row;
    };

    function insert(id: string, kind: string, input: Record<string, unknown>, params: Record<string, unknown>): RuntimeTask {
        const at = nowIso();
        db.prepare(`INSERT INTO tasks (id, kind, status, progress, input_json, params_json, outputs_json, created_at, updated_at)
                    VALUES (?, ?, 'queued', 0, ?, ?, '[]', ?, ?)`)
            .run(id, kind, JSON.stringify(input ?? {}), JSON.stringify(params ?? {}), at, at);
        return toTask(mustRead(id));
    }

    function patch(id: string, value: TaskPatch): RuntimeTask {
        const row = getState(id);
        if (!row) throw new Error(`任务不存在：${id}`);
        // Cancellation is terminal for the original attempt. Late callbacks may append
        // history but must never reopen the task, clear its reason or replace its result.
        if (row.status === "cancelled") return toTask(mustRead(id));
        const current = toTask(mustRead(id));

        const columns: string[] = ["updated_at = ?"];
        const args: unknown[] = [nowIso()];
        if (value.status !== undefined) { columns.push("status = ?"); args.push(value.status); }
        if (value.progress !== undefined) { columns.push("progress = ?"); args.push(value.progress); }
        if (value.result !== undefined) { columns.push("result_json = ?"); args.push(value.result === null ? null : JSON.stringify(value.result)); }
        if (value.error !== undefined) { columns.push("error = ?"); args.push(value.error); }
        if (value.executor !== undefined) { columns.push("executor = ?"); args.push(value.executor); }
        if (value.model !== undefined) { columns.push("model = ?"); args.push(value.model); }
        if (value.input !== undefined) { columns.push("input_json = ?"); args.push(JSON.stringify(value.input)); }
        if (value.params !== undefined) { columns.push("params_json = ?"); args.push(JSON.stringify({ ...current.params, ...value.params })); }
        args.push(id);
        db.prepare(`UPDATE tasks SET ${columns.join(", ")} WHERE id = ?`).run(...(args as never[]));
        if (value.status !== undefined && value.status !== row.status) {
            addEvent(id, "status", { status: value.status });
        }
        return toTask(mustRead(id));
    }

    function addEvent(taskId: string, type: string, payload: Record<string, unknown>): RuntimeTaskEvent {
        const at = nowIso();
        const result = db.prepare("INSERT INTO task_events (task_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)")
            .run(taskId, type, JSON.stringify(payload ?? {}), at);
        return { id: Number(result.lastInsertRowid), taskId, type, payload: payload ?? {}, createdAt: at };
    }

    function listTasks(filter: Parameters<TaskStore["list"]>[0] = {}, summary = false) {
        const where: string[] = [];
        const args: unknown[] = [];
        if (filter.status) { where.push("status = ?"); args.push(filter.status); }
        if (filter.kind) { where.push("kind = ?"); args.push(filter.kind); }
        if (filter.model) { where.push("model = ?"); args.push(filter.model); }
        if (filter.projectId) { where.push("project_id = ?"); args.push(filter.projectId); }
        // 摘要和详情共用 WHERE / ORDER，避免列表轮询时读取并解析大段提示词、内联图与工作流参数。
        const columns = summary ? `${SUMMARY}, '{}' AS params_json` : "*";
        const sql = `SELECT ${columns} FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
        args.push(filter.limit ?? 100, filter.offset ?? 0);
        return (db.prepare(sql).all(...(args as never[])) as TaskRow[]).map(toTask);
    }

    return {
        create(kindOrId: string, inputOrKind: string | Record<string, unknown>, paramsOrInput: Record<string, unknown>, maybeParams?: Record<string, unknown>) {
            if (typeof inputOrKind === "string") {
                return insert(kindOrId, inputOrKind, paramsOrInput ?? {}, maybeParams ?? {});
            }
            return insert(crypto.randomUUID(), kindOrId, inputOrKind ?? {}, paramsOrInput ?? {});
        },
        get(id: string) { const row = read(id); return row ? toTask(row) : null; },
        getState,
        getSummary(id, video = false) {
            const row = (video ? videoSummary : summary).get(id) as TaskRow | undefined;
            return row ? toTask(row) : null;
        },
        queuedIds(ids) {
            const hits = new Set<string>();
            for (let start = 0; start < ids.length; start += 500) {
                const page = ids.slice(start, start + 500);
                const placeholders = page.map(() => "?").join(",");
                const rows = db.prepare(`SELECT id FROM tasks WHERE status = 'queued' AND id IN (${placeholders})`).all(...page);
                for (const row of rows) hits.add(String(row.id));
            }
            return hits;
        },
        getTombstone(id: string) {
            const row = db.prepare("SELECT task_id, terminal_status, pruned_at FROM task_tombstones WHERE task_id = ?").get(id) as
                { task_id: string; terminal_status: string; pruned_at: string } | undefined;
            return row ? { taskId: row.task_id, terminalStatus: row.terminal_status, prunedAt: row.pruned_at } : null;
        },
        list(filter) { return listTasks(filter); },
        listSummaries(filter) { return listTasks(filter, true); },
        modelUsage() {
            const rows = db.prepare(`SELECT model, COUNT(*) AS count FROM tasks WHERE model IS NOT NULL AND model != '' GROUP BY model`).all() as Array<{ model: string; count: number }>;
            return rows.map((row) => ({ model: row.model, channelId: "", count: row.count }));
        },
        update(id: string, value: TaskPatch) { return patch(id, value); },
        transitionH3(id: string, expectedStatus: RuntimeTaskStatus, expectedRevision: number, value: TaskPatch & { status: RuntimeTaskStatus; result: Record<string, unknown> }, event: { type: string; payload: Record<string, unknown> }) {
            if (expectedStatus === "cancelled") return null;
            const result = db.prepare(`UPDATE tasks SET status = ?, result_json = ?, error = ?, updated_at = ?, revision = revision + 1
                                        WHERE id = ? AND status = ? AND revision = ?`)
                .run(value.status, JSON.stringify(value.result), value.error ?? null, nowIso(), id, expectedStatus, expectedRevision);
            if (Number(result.changes) === 0) return null;
            addEvent(id, event.type, event.payload);
            return toTask(mustRead(id));
        },
        cancel(id: string) {
            const row = mustRead(id);
            if (!["queued", "running"].includes(row.status)) return toTask(row);
            return patch(id, { status: "cancelled" });
        },
        events(id: string, after = 0) {
            return (db.prepare("SELECT id, task_id, type, payload_json, created_at FROM task_events WHERE task_id = ? AND id > ? ORDER BY id")
                .all(id, after) as Array<{ id: number; task_id: string; type: string; payload_json: string; created_at: string }>)
                .map((row) => ({ id: row.id, taskId: row.task_id, type: row.type, payload: parseJson(row.payload_json, {}), createdAt: row.created_at }));
        },
        addEvent,
    };
}

export function isTerminalStatus(status: RuntimeTaskStatus) {
    return TERMINAL.includes(status);
}
