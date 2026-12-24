import type { RuntimeTask, TaskStore } from "../contracts.js";
import { lookupComfyPrompt, type ComfyPromptMatch } from "../comfyui/prompt-client.js";
import { isLongVideoParent, persistableComfyEndpoint } from "./long-video-recovery.js";

export type WorkflowPhase = "preparing" | "submitting" | "accepted" | "pending" | "executing" | "quiet" | "sampling" | "checking" | "archived";
export type WorkflowObservation = {
    phase: WorkflowPhase; at: number; url?: string; promptId?: string; value?: number; total?: number;
    outputNodes?: string[]; attempts?: number; missingChecks?: number; nextAt?: number; previousPromptIds?: string[];
};
export function workflowObservation(task: RuntimeTask): WorkflowObservation | undefined {
    const state = task.result?.workflowObservation as WorkflowObservation | undefined;
    return state && typeof state === "object" && typeof state.phase === "string" ? state : undefined;
}
export function recordWorkflowPhase(tasks: TaskStore, id: string, phase: WorkflowPhase, extra: Partial<WorkflowObservation> = {}) {
    const task = tasks.get(id);
    if (!task || (task.status !== "running" && task.status !== "queued")) return;
    const old = workflowObservation(task);
    const state: WorkflowObservation = { ...old, ...extra, phase, at: Date.now() };
    if (phase === "submitting" && old?.promptId) {
        state.previousPromptIds = Array.from(new Set([...(old.previousPromptIds ?? []), old.promptId]));
    }
    const progress = phase === "sampling" && Number.isFinite(state.value) && state.total! > 0
        ? Math.min(1, Math.max(0, state.value! / state.total!)) : 0;
    return tasks.update(id, { progress, result: { ...task.result, workflowObservation: state } });
}

/** Only ordinary local workflows. Long video coordinators and their children have their own receipt contract. */
export function ordinaryWorkflow(task: RuntimeTask, tasks: TaskStore) {
    return task.kind === "workflow" && (!task.executor || task.executor === "comfyui") && !isLongVideoParent(task)
        && !(typeof task.params.parentTaskId === "string" && isLongVideoParent(tasks.get(task.params.parentTaskId)));
}

export function createWorkflowObservationRecovery(tasks: TaskStore, options: {
    owns: (id: string) => boolean;
    resume: (id: string, match: ComfyPromptMatch & { url: string }) => void;
    terminal: (task: RuntimeTask) => void;
    retryMs?: number;
}) {
    const life = new AbortController();
    const pending = new Map<string, ReturnType<typeof setTimeout> | null>();
    const retryMs = options.retryMs ?? 30_000;
    // A ComfyUI restart can leave the original in-memory queue unavailable for
    // several minutes. Keep the exact receipt parked and retry with a capped
    // backoff instead of turning three transport failures into a terminal miss.
    const retryDelay = (attempt: number) => Math.min(5 * 60_000, retryMs * 2 ** Math.min(Math.max(0, attempt - 1), 4));
    function active(id: string) {
        if (life.signal.aborted || options.owns(id)) return;
        const task = tasks.get(id);
        if (!task || !["queued", "running"].includes(task.status) || !ordinaryWorkflow(task, tasks)) return;
        return task;
    }
    function target(task: RuntimeTask) {
        const events = tasks.events(task.id);
        const state = workflowObservation(task);
        const receipt = events.findLast(e => e.type === "submitted" && typeof e.payload.promptId === "string");
        const bound = events.findLast(e => e.type === "local_engine.bound" && e.payload.driver === "comfyui");
        const newerReceipt = receipt && !state?.previousPromptIds?.includes(String(receipt.payload.promptId));
        const promptId = newerReceipt && receipt ? receipt.payload.promptId : state?.promptId;
        const url = persistableComfyEndpoint((newerReceipt && receipt?.payload.comfyUrl) || state?.url || bound?.payload.base);
        const nodes = (newerReceipt && receipt?.payload.outputNodes) || state?.outputNodes;
        return { url, promptId: typeof promptId === "string" ? promptId : undefined,
            outputNodes: Array.isArray(nodes) ? nodes.map(String) : undefined };
    }
    function end(task: RuntimeTask, message: string, unverified: boolean) {
        const state = workflowObservation(task);
        const ended = tasks.update(task.id, { status: "failed", progress: 0, error: message,
            result: { ...task.result, workflowObservation: { ...state, phase: unverified ? "archived" : "preparing", at: Date.now(), nextAt: undefined } } });
        tasks.addEvent(task.id, "workflow_observation_ended", { unverified, promptId: state?.promptId, attempts: state?.attempts ?? 0 });
        options.terminal(ended);
    }
    function schedule(id: string, wait: number) {
        const timer = setTimeout(() => { pending.delete(id); void start(id); }, wait);
        timer.unref?.(); pending.set(id, timer);
    }
    async function start(id: string) {
        if (pending.has(id)) return;
        let task = active(id);
        if (!task) return;
        const original = target(task);
        const { url, promptId, outputNodes } = original;
        const initial = workflowObservation(task);
        // New-protocol preparing is written before any POST intent. Old 5% alone proves nothing.
        if (initial?.phase === "preparing" && !promptId) {
            end(task, "网关在提交工作流前中断；未发出生成请求。", false); return;
        }
        if (!url) { end(task, "旧任务没有可核对的原实例地址；已结束本地等待，未重新提交。", true); return; }
        if (initial?.phase === "checking" && (initial.nextAt ?? 0) > Date.now()) {
            schedule(id, Math.min(retryMs, initial.nextAt! - Date.now())); return;
        }
        pending.set(id, null);
        try {
            const attempts = (initial?.attempts ?? 0) + 1;
            recordWorkflowPhase(tasks, id, "checking", { url, promptId, outputNodes, attempts, nextAt: Date.now() + retryDelay(attempts) });
            let found: ComfyPromptMatch | undefined;
            let checked = false;
            try { found = await lookupComfyPrompt(url, id, AbortSignal.any([life.signal, AbortSignal.timeout(10_000)]),
                promptId ? { promptId, requireExactHistoryForMiss: true } : undefined); checked = true; }
            catch { /* A missing response is not a failed render. */ }
            task = active(id);
            if (!task || target(task).url !== url || target(task).promptId !== promptId) return;
            if (found && !initial?.previousPromptIds?.includes(found.promptId)) {
                tasks.addEvent(id, "submitted", { comfyUrl: url, promptId: found.promptId, ...(outputNodes ? { outputNodes } : {}), reclaimed: true });
                recordWorkflowPhase(tasks, id, "accepted", { promptId: found.promptId, attempts: 0, missingChecks: 0, nextAt: undefined });
                options.resume(id, { ...found, url }); return;
            }
            if (checked && !found) {
                const missingChecks = (initial?.missingChecks ?? 0) + 1;
                if (missingChecks >= 3) {
                    end(task, "ComfyUI 已恢复，但连续三次未找到原工作流回执；原任务未重新提交。", true); return;
                }
                const nextAt = Date.now() + retryDelay(attempts);
                recordWorkflowPhase(tasks, id, "checking", { url, promptId, outputNodes, attempts, missingChecks, nextAt });
                schedule(id, retryDelay(attempts));
                return;
            }
            schedule(id, retryDelay(attempts));
        } catch (error) {
            if (life.signal.aborted) return;
            // Transport errors cannot prove that ComfyUI forgot the task. Leave
            // it checking and retain the same promptId until the original engine
            // becomes reachable again.
            const current = active(id);
            if (current && target(current).promptId === promptId && target(current).url === url) {
                const attempts = Number(workflowObservation(current)?.attempts || 1);
                const nextAt = Date.now() + retryDelay(attempts);
                recordWorkflowPhase(tasks, id, "checking", { url, promptId, outputNodes, attempts, missingChecks: 0, nextAt });
                schedule(id, retryDelay(attempts));
            } else console.warn("[workflows:recover] 原任务核对未完成", error instanceof Error ? error.message : String(error));
        }
        finally { if (pending.get(id) === null) pending.delete(id); }
    }
    return { start, close() {
        life.abort(); for (const timer of pending.values()) if (timer) clearTimeout(timer);
        pending.clear();
    } };
}
