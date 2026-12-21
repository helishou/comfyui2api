import crypto from "node:crypto";
import type {
    EnginePersistence, GenerationLog, GenerationLogFilter, GenerationLogInput,
    WorkflowConfigPatch, WorkflowConfigRow, WorkflowField,
} from "../contracts.js";
import { nowIso, parseJson, type EngineDatabase } from "./database.js";

type ConfigRow = {
    name: string; title: string; backend: string; description: string; operation: string;
    fields_json: string; media_inputs_json: string; mini_cards_json: string; updated_at: string;
    running_hub_profile_id: string; run_target: string; output_nodes_json: string;
    preview_node_id: string; duration_target_json: string; llm_json?: string;
};

export type LogRow = {
    id: string; project_id: string; node_id: string | null; segment_id: string | null; status: string;
    platform: string; workflow: string | null; model: string | null; task_mode: string | null; prompt: string | null;
    references_json: string; input_counts_json: string; runtime_task_id: string | null; prompt_id: string | null;
    started_at: string; finished_at: string | null; duration_ms: number; outputs_json: string; error: string | null;
    params_json: string; created_at: string; updated_at: string;
};

function toConfig(row: ConfigRow): WorkflowConfigRow {
    return {
        name: row.name, title: row.title, backend: row.backend, description: row.description, operation: row.operation,
        fieldsJson: row.fields_json, mediaInputsJson: row.media_inputs_json, miniCardsJson: row.mini_cards_json,
        updatedAt: row.updated_at, runningHubProfileId: row.running_hub_profile_id, runTarget: row.run_target,
        outputNodesJson: row.output_nodes_json, previewNodeId: row.preview_node_id, durationTargetJson: row.duration_target_json,
        llmJson: row.llm_json ?? "",
    };
}

export function toLog(row: LogRow): GenerationLog {
    return {
        id: row.id, projectId: row.project_id, nodeId: row.node_id ?? undefined, segmentId: row.segment_id ?? undefined,
        status: row.status as GenerationLog["status"], platform: row.platform, workflow: row.workflow ?? undefined,
        model: row.model ?? undefined, taskMode: row.task_mode ?? undefined, prompt: row.prompt ?? undefined,
        references: parseJson(row.references_json, []), inputCounts: parseJson(row.input_counts_json, {}),
        runtimeTaskId: row.runtime_task_id ?? undefined, promptId: row.prompt_id ?? undefined,
        startedAt: row.started_at, finishedAt: row.finished_at ?? undefined, durationMs: row.duration_ms,
        outputs: parseJson(row.outputs_json, []), error: row.error ?? undefined,
        params: parseJson(row.params_json, {}), createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

/** 工作流配置 + 生成日志：引擎要求的最小持久化面（workflow_configs / generation_logs）。 */
export function createEnginePersistence(db: EngineDatabase): EnginePersistence {
    return {
        getWorkflowConfig(name: string) {
            const row = db.prepare("SELECT * FROM workflow_configs WHERE name = ?").get(name) as ConfigRow | undefined;
            return row ? toConfig(row) : null;
        },

        upsertWorkflowConfig(name: string, patch: WorkflowConfigPatch) {
            const existing = this.getWorkflowConfig(name);
            const merged: WorkflowConfigRow = {
                name,
                title: patch.title ?? existing?.title ?? "",
                backend: patch.backend ?? existing?.backend ?? "",
                description: patch.description ?? existing?.description ?? "",
                operation: patch.operation ?? existing?.operation ?? "",
                fieldsJson: patch.fieldsJson ?? existing?.fieldsJson ?? "[]",
                mediaInputsJson: patch.mediaInputsJson ?? existing?.mediaInputsJson ?? "{}",
                miniCardsJson: patch.miniCardsJson ?? existing?.miniCardsJson ?? "{}",
                updatedAt: nowIso(),
                runningHubProfileId: patch.runningHubProfileId ?? existing?.runningHubProfileId ?? "",
                runTarget: patch.runTarget ?? existing?.runTarget ?? "",
                outputNodesJson: patch.outputNodesJson ?? existing?.outputNodesJson ?? "",
                previewNodeId: patch.previewNodeId ?? existing?.previewNodeId ?? "",
                durationTargetJson: patch.durationTargetJson ?? existing?.durationTargetJson ?? "",
                llmJson: patch.llmJson ?? existing?.llmJson ?? "",
            };
            db.prepare(`INSERT INTO workflow_configs (name, title, backend, description, operation, fields_json, media_inputs_json,
                            mini_cards_json, running_hub_profile_id, run_target, output_nodes_json, preview_node_id, duration_target_json, llm_json, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(name) DO UPDATE SET title = excluded.title, backend = excluded.backend,
                            description = excluded.description, operation = excluded.operation, fields_json = excluded.fields_json,
                            media_inputs_json = excluded.media_inputs_json, mini_cards_json = excluded.mini_cards_json,
                            running_hub_profile_id = excluded.running_hub_profile_id, run_target = excluded.run_target,
                            output_nodes_json = excluded.output_nodes_json, preview_node_id = excluded.preview_node_id,
                            duration_target_json = excluded.duration_target_json, llm_json = excluded.llm_json, updated_at = excluded.updated_at`)
                .run(merged.name, merged.title, merged.backend, merged.description, merged.operation, merged.fieldsJson,
                    merged.mediaInputsJson, merged.miniCardsJson, merged.runningHubProfileId, merged.runTarget,
                    merged.outputNodesJson, merged.previewNodeId, merged.durationTargetJson, merged.llmJson, merged.updatedAt);
        },

        deleteWorkflowConfig(name: string) {
            return Number(db.prepare("DELETE FROM workflow_configs WHERE name = ?").run(name).changes);
        },

        listWorkflowNamesByRunningHubProfile(profileId: string) {
            if (!profileId) return [];
            return (db.prepare("SELECT name FROM workflow_configs WHERE running_hub_profile_id = ?").all(profileId) as Array<{ name: string }>)
                .map((row) => row.name);
        },

        getWorkflowFieldDefinitionsByIds(ids: string[]) {
            const wanted = new Set(ids.map(String));
            if (!wanted.size) return [];
            const rows = db.prepare("SELECT name, fields_json FROM workflow_configs").all() as Array<{ name: string; fields_json: string }>;
            const found: Array<{ workflowName: string; field: WorkflowField }> = [];
            for (const row of rows) {
                for (const field of parseJson<WorkflowField[]>(row.fields_json, [])) {
                    if (field && wanted.has(String(field.id))) found.push({ workflowName: row.name, field });
                }
            }
            return found;
        },

        createGenerationLog(input: GenerationLogInput) {
            const id = crypto.randomUUID();
            const at = nowIso();
            db.prepare(`INSERT INTO generation_logs (id, project_id, node_id, segment_id, status, platform, workflow, model, task_mode, prompt,
                            references_json, input_counts_json, runtime_task_id, prompt_id, started_at, finished_at, duration_ms,
                            outputs_json, error, params_json, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(id, input.projectId ?? "", input.nodeId ?? null, input.segmentId ?? null, input.status, input.platform ?? "",
                    input.workflow ?? null, input.model ?? null, input.taskMode ?? null, input.prompt ?? null,
                    JSON.stringify(input.references ?? []), JSON.stringify(input.inputCounts ?? {}),
                    input.runtimeTaskId ?? null, input.promptId ?? null, input.startedAt ?? at, input.finishedAt ?? null,
                    input.durationMs ?? 0, JSON.stringify(input.outputs ?? []), input.error ?? null,
                    JSON.stringify(input.params ?? {}), at, at);
            const row = db.prepare("SELECT * FROM generation_logs WHERE id = ?").get(id) as LogRow;
            return toLog(row);
        },

        updateGenerationLog(id: string, patch) {
            const columns: string[] = ["updated_at = ?"];
            const args: unknown[] = [nowIso()];
            const put = (column: string, value: unknown, asJson = false) => {
                columns.push(`${column} = ?`);
                args.push(asJson ? JSON.stringify(value ?? null) : (value ?? null));
            };
            if (patch.status !== undefined) put("status", patch.status);
            if (patch.workflow !== undefined) put("workflow", patch.workflow);
            if (patch.model !== undefined) put("model", patch.model);
            if (patch.taskMode !== undefined) put("task_mode", patch.taskMode);
            if (patch.prompt !== undefined) put("prompt", patch.prompt);
            if (patch.references !== undefined) put("references_json", patch.references, true);
            if (patch.inputCounts !== undefined) put("input_counts_json", patch.inputCounts, true);
            if (patch.runtimeTaskId !== undefined) put("runtime_task_id", patch.runtimeTaskId);
            if (patch.promptId !== undefined) put("prompt_id", patch.promptId);
            if (patch.startedAt !== undefined) put("started_at", patch.startedAt);
            if (patch.finishedAt !== undefined) put("finished_at", patch.finishedAt);
            if (patch.durationMs !== undefined) put("duration_ms", patch.durationMs);
            if (patch.outputs !== undefined) put("outputs_json", patch.outputs, true);
            if (patch.error !== undefined) put("error", patch.error);
            if (patch.params !== undefined) put("params_json", patch.params, true);
            args.push(id);
            db.prepare(`UPDATE generation_logs SET ${columns.join(", ")} WHERE id = ?`).run(...(args as never[]));
            return toLog(db.prepare("SELECT * FROM generation_logs WHERE id = ?").get(id) as LogRow);
        },

        /** 批量删除生成日志（画布侧的历史清理也走这里）。 */
        deleteGenerationLogs(ids: string[]) {
            const wanted = ids.map(String).filter(Boolean);
            if (!wanted.length) return 0;
            const statement = db.prepare("DELETE FROM generation_logs WHERE id = ?");
            let removed = 0;
            for (const id of wanted) removed += Number(statement.run(id).changes ?? 0);
            return removed;
        },

        listGenerationLogs(filter: GenerationLogFilter = {}) {
            const { where, args } = generationLogWhere(filter);
            args.push(filter.limit ?? 100, filter.offset ?? 0);
            return (db.prepare(`SELECT * FROM generation_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ${generationLogOrder(filter)} LIMIT ? OFFSET ?`)
                .all(...(args as never[])) as LogRow[]).map(toLog);
        },

        countGenerationLogs(filter: GenerationLogFilter = {}) {
            const { where, args } = generationLogWhere(filter);
            const row = db.prepare(`SELECT COUNT(*) as total FROM generation_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`)
                .get(...(args as never[])) as { total?: number } | undefined;
            return Number(row?.total ?? 0);
        },

    };
}

/**
 * 排序列白名单：调用方只传语义键（createdAt / durationMs / …），SQL 片段在这里写死。
 * 不加这层、把列名拼进 SQL 就等于开一个注入面；也不接受任意列名（如 prompt 全文）。
 */
const GENERATION_LOG_ORDER: Record<string, string> = {
    createdAt: "created_at",
    durationMs: "duration_ms",
    status: "status",
    platform: "platform",
    // 日志的「工作流 / 模型」列显示的是 model ?? workflow，排序也按同一个显示值拍平，
    // 否则纯 workflow 类型的日志（model 为空）会被整批甩到末尾。
    model: "COALESCE(NULLIF(model, ''), workflow, '')",
    workflow: "COALESCE(NULLIF(workflow, ''), model, '')",
};

/** 默认仍是时间倒序；空值一律沉底，与前端列头排序的规则一致（SQLite 里 NULL 是最小值，升序会冒到最前）。 */
function generationLogOrder(filter: GenerationLogFilter): string {
    const column = filter.sort ? GENERATION_LOG_ORDER[filter.sort] : undefined;
    if (!column) return "ORDER BY created_at DESC";
    const dir = filter.order === "asc" ? "ASC" : "DESC";
    // 时长列把 0 也算空值：日志只在跑成功时计时，0 表示「没有有效时长」，
    // 前端 formatDuration(0) 同样显示 —，两边口径一致才不会出现「— 排在最快」的观感。
    const empty = filter.sort === "durationMs"
        ? `(${column} IS NULL OR ${column} = 0)`
        : `(${column} IS NULL OR ${column} = '')`;
    return `ORDER BY ${empty} ASC, ${column} ${dir}, created_at DESC`;
}

/** 生成日志的公共 WHERE 构造：列表与计数共用，避免两处条件漂移。 */
function generationLogWhere(filter: GenerationLogFilter) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.projectId) { where.push("project_id = ?"); args.push(filter.projectId); }
    if (filter.nodeId) { where.push("node_id = ?"); args.push(filter.nodeId); }
    if (filter.segmentId) { where.push("segment_id = ?"); args.push(filter.segmentId); }
    if (filter.runtimeTaskId) { where.push("runtime_task_id = ?"); args.push(filter.runtimeTaskId); }
    if (filter.platform) { where.push("platform = ?"); args.push(filter.platform); }
    if (filter.model) { where.push("model = ?"); args.push(filter.model); }
    if (filter.status) { where.push("status = ?"); args.push(filter.status); }
    if (filter.from) { where.push("created_at >= ?"); args.push(filter.from); }
    if (filter.to) { where.push("created_at <= ?"); args.push(filter.to); }
    if (filter.q) {
        // 关键词同时匹配提示词、工作流、模型和错误文本，前端只需要一个输入框。
        where.push("(prompt LIKE ? OR workflow LIKE ? OR model LIKE ? OR COALESCE(error, '') LIKE ?)");
        const like = `%${filter.q}%`;
        args.push(like, like, like, like);
    }
    return { where, args };
}
