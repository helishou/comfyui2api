import type { Engine } from "./engine.js";
import { createWorkflowLogRecovery } from "../storage/workflow-log-recovery.js";
import { holdManualStopFence, localStopEndpoint, type LocalDriver } from "../runtime/manual-stop-fence.js";

const live = (status: string | undefined) => status === "running" || status === "queued";
const event = "local_engine.manual_stop";
const message = "此任务使用的本机引擎已被手动关闭；不会自动重新生成";

/** The caller holds the lifecycle/admission lock and proves the ORIGINAL process
 * has exited before onStopped. No network, DELETE, /interrupt or new generation.
 * Never classify by executor/kind alone: other origins can use the same driver. */
export function beginManualJobStop(engine: Engine, driver: LocalDriver, rawBase: string, instanceId?: string) {
    const base = localStopEndpoint(rawBase, driver);
    if (!base) throw new Error("手动关闭仅支持当前服务所管理的本机引擎");
    const release = holdManualStopFence(engine.tasks, driver, base);
    let open = true;
    // Read only the routing fields, not archived media/complete prompt payloads.
    const routing = engine.db.prepare(`
        SELECT type, json_extract(payload_json,'$.comfyUrl') AS comfyUrl,
            json_extract(payload_json,'$.origin') AS origin, json_extract(payload_json,'$.base') AS base,
            json_extract(payload_json,'$.driver') AS driver, json_extract(payload_json,'$.provider') AS provider,
            coalesce(json_extract(payload_json,'$.managedInstanceId'),json_extract(payload_json,'$.instanceId')) AS instance
        FROM task_events WHERE task_id = ? AND type IN ('local_engine.bound', 'submitted', 'h3_queued')
        AND json_valid(payload_json) ORDER BY id DESC`);
    function matches(id: string, kind: string) {
        if (driver === "tela" ? kind !== "tela:video" : kind !== "workflow" && !kind.startsWith("comfyui:")) return false;
        for (const row of routing.all(id)) {
            if (row.type === "local_engine.bound" && row.driver !== driver) continue;
            if (typeof row.provider === "string" && row.provider !== (driver === "tela" ? "tela" : "local")) return false;
            const source = row.type === "local_engine.bound" ? row.base : driver === "tela" ? row.origin : row.comfyUrl;
            if (typeof source !== "string") continue;
            return localStopEndpoint(source, driver) === base && (!row.instance || row.instance === instanceId);
        }
        return false;
    }
    const targets: string[] = [];
    try {
        for (const row of engine.db.prepare("SELECT id, kind FROM tasks WHERE status IN ('queued','running')").all()) {
            if (matches(String(row.id), String(row.kind))) targets.push(String(row.id));
        }
    } catch (error) { release(false); throw error; }
    return {
        abort() { if (open) { open = false; release(false); } },
        onStopped() {
            if (!open) return 0;
            open = false;
            release(true);
            const cancelled: string[] = [];
            engine.db.exec("SAVEPOINT manual_engine_stop_jobs");
            try {
                const logs = createWorkflowLogRecovery(engine.db);
                for (const id of targets) {
                    const status = engine.tasks.getState(id)?.status;
                    if (!live(status)) {
                        // Process exit and its observer race. If this was still active at
                        // preview/commit entry, a transport-only retirement from the
                        // very same original receipt must not schedule future late reads.
                        // Preserve provider-verified failures and successful results.
                        if (driver !== "tela" || status !== "failed") continue;
                        const result = engine.tasks.get(id)?.result;
                        if (result?.telaObservationArchived !== true || !result.telaRecovery) continue;
                    }
                    // Marker+terminal state+logs commit as a unit, before any
                    // event can drain a queue / start another task.
                    engine.tasks.addEvent(id, event, { driver, base, ...(instanceId ? {instanceId} : {}) });
                    const prior = status === "failed" ? engine.tasks.get(id)?.result : undefined;
                    engine.tasks.update(id, { status: "cancelled", error: message,
                        ...(prior ? {result: { ...prior, telaObservationArchived: false, telaRecovery: null }} : {}) });
                    logs.forTask(id);
                    cancelled.push(id);
                }
                engine.db.exec("RELEASE manual_engine_stop_jobs");
            } catch (error) {
                engine.db.exec("ROLLBACK TO manual_engine_stop_jobs; RELEASE manual_engine_stop_jobs");
                throw error;
            }
            for (const id of cancelled) {
                if (driver === "tela") engine.tela?.detachAfterManualStop(id);
                else { engine.executor.detachAfterManualStop(id); engine.bridge.detachAfterManualStop(id); }
                const task = engine.tasks.get(id);
                if (task) engine.bus.publish({ type: "task.updated", entityId: id, payload: task });
            }
            return cancelled.length;
        },
    };
}
