import { type EngineDatabase, nowIso, parseJson } from "./database.js";

type TerminalWorkflow = {
    id: string;
    status: "succeeded" | "failed" | "cancelled";
    result_json: string | null;
    error: string | null;
    updated_at: string;
};

function outputsOf(task: TerminalWorkflow) {
    if (task.status !== "succeeded") return [];
    const result = parseJson<{ media?: unknown } | null>(task.result_json, null);
    if (!Array.isArray(result?.media)) return [];
    return result.media.flatMap((item: unknown) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const { url, storageKey, mimeType, filename } = item as Record<string, unknown>;
        if (typeof storageKey !== "string" && typeof url !== "string") return [];
        return [{ url, storageKey, mimeType, name: filename }];
    });
}

/**
 * Close the crash window between persisting a workflow result and finishing its
 * existing log. Only terminal, exact-ID workflow matches are proof. Never
 * restart an engine task, create a new log, or touch canvas/remote history.
 */
export function createWorkflowLogRecovery(db: EngineDatabase) {
    const update = db.prepare(`
        UPDATE generation_logs
        SET status = ?, finished_at = ?, duration_ms = MAX(0, COALESCE(
            CAST(ROUND((julianday(?) - julianday(started_at)) * 86400000) AS INTEGER), 0)),
            outputs_json = ?, error = ?, updated_at = ?
        WHERE runtime_task_id = ? AND platform = 'workflow' AND status IN ('queued', 'running')
          AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND kind = 'workflow' AND status = ? AND updated_at = ?)
    `);
    const byId = db.prepare(`
        SELECT id, status, result_json, error, updated_at FROM tasks
        WHERE id = ? AND kind = 'workflow' AND status IN ('succeeded', 'failed', 'cancelled')
    `);
    const sweep = db.prepare(`
        SELECT l.rowid AS log_rowid, t.id, t.status, t.result_json, t.error, t.updated_at
        FROM generation_logs l JOIN tasks t ON t.id = l.runtime_task_id
        WHERE l.rowid > ? AND l.platform = 'workflow' AND l.status IN ('queued', 'running')
          AND t.kind = 'workflow' AND t.status IN ('succeeded', 'failed', 'cancelled')
        ORDER BY l.rowid LIMIT 100
    `);

    function reconcile(task: TerminalWorkflow) {
        return Number(update.run(
            task.status === "succeeded" ? "success" : task.status,
            task.updated_at, task.updated_at, JSON.stringify(outputsOf(task)),
            task.status === "cancelled" ? "任务已取消" : task.status === "failed" ? task.error : null,
            nowIso(), task.id, task.id, task.status, task.updated_at,
        ).changes);
    }

    return {
        forTask(id: string) {
            const task = byId.get(id) as TerminalWorkflow | undefined;
            return task ? reconcile(task) : 0;
        },
        onStartup() {
            let after = 0, repaired = 0;
            while (true) {
                const page = sweep.all(after) as Array<TerminalWorkflow & { log_rowid: number }>;
                if (!page.length) return repaired;
                // Multiple historical rows can point at one task. Project its final state once.
                const unique = new Map(page.map(task => [task.id, task]));
                for (const task of unique.values()) repaired += reconcile(task);
                after = page[page.length - 1].log_rowid;
            }
        },
    };
}
