import { readTaskState } from "./task-state.js";
import type { RuntimeTask } from "../contracts.js";
import type { SettingStore, TaskStore } from "../contracts.js";
import { submissionCanResubmit, writeSubmission } from "./submission-outcome.js";

export type H3Provider = "local" | "runninghub";
export type H3ExecutionMode = "auto" | H3Provider;
type Job = { provider: H3Provider; work: () => Promise<void> };

export function h3ExecutionMode(value: unknown): H3ExecutionMode {
    if (value === undefined || value === null || value === "" || value === "comfyui") return "local";
    if (value === "auto" || value === "local" || value === "runninghub") return value;
    throw new Error(`不支持的 H3 运行方式：${String(value)}`);
}

/** Backend 内所有 H3 入口共享槽位；任务事件保存排队/派发边界，重启不重复提交。 */
export class H3ExecutionQueue {
    private pending = new Map<string, Job>();
    private readonly active = new Map<string, H3Provider>();
    private readonly reserved = new Map<string, H3Provider>();
    /** A first-pass result awaiting a user decision keeps the local H3 slot. */
    private readonly confirmationHolds = new Map<string, H3Provider>();
    constructor(private readonly tasks: TaskStore, private readonly settings: SettingStore, private paused = false, taskKind = "canvas-h3-run") {
        for (let offset = 0; ; offset += 500) {
            const filter = { kind: taskKind, status: "awaiting_confirmation", limit: 500, offset } as const;
            const waiting = tasks.listSummaries?.(filter) ?? tasks.list(filter);
            for (const task of waiting) this.confirmationHolds.set(task.id, "local");
            if (waiting.length < 500) break;
        }
    }

    status() {
        const config = this.settings.get("runninghub.config") as { concurrency?: unknown } | undefined;
        const value = Number(config?.concurrency ?? 1);
        const limit = Number.isSafeInteger(value) && value > 0 ? value : 1;
        const stats = {
            local: { capacity: 1, active: 0, queued: 0 },
            runninghub: { capacity: limit, active: 0, queued: 0 },
        };
        for (const provider of this.active.values()) stats[provider].active++;
        for (const provider of this.confirmationHolds.values()) stats[provider].active++;
        for (const job of this.pending.values()) stats[job.provider].queued++;
        for (const provider of this.reserved.values()) stats[provider].queued++;
        return stats;
    }

    select(mode: H3ExecutionMode, remoteReady: boolean, localOnlyReason = "", reservationId?: string, localReady = true): H3Provider {
        const provider = this.choose(mode, remoteReady, localOnlyReason, localReady);
        if (reservationId) this.reserved.set(reservationId, provider);
        return provider;
    }

    unreserve(id: string) { this.reserved.delete(id); }

    holdForConfirmation(id: string, provider: H3Provider = "local") {
        this.confirmationHolds.set(id, provider);
    }

    releaseConfirmationHold(id: string) {
        if (this.confirmationHolds.delete(id)) this.drain();
    }

    private choose(mode: H3ExecutionMode, remoteReady: boolean, localOnlyReason: string, localReady: boolean): H3Provider {
        if (mode === "runninghub") {
            if (localOnlyReason) throw new Error(`${localOnlyReason}，请选择本地或自动分流`);
            if (!remoteReady) throw new Error("RunningHub 未配置 API Key、工作流 ID 或输入映射");
            return "runninghub";
        }
        if (mode === "local" || localOnlyReason || !remoteReady) return "local";
        const { local, runninghub } = this.status();
        if (!localReady) return "runninghub";
        if (local.active + local.queued < local.capacity) return "local";
        if (runninghub.active + runninghub.queued < runninghub.capacity) return "runninghub";
        // 满额时按已承诺的工作量选队列，选定后保持任务身份与执行器一致。
        return (local.active + local.queued) / local.capacity <= (runninghub.active + runninghub.queued) / runninghub.capacity ? "local" : "runninghub";
    }

    enqueue(task: RuntimeTask, provider: H3Provider, work: () => Promise<void>, detail: Record<string, unknown> = {}) {
        this.reserved.delete(task.id);
        if (this.pending.has(task.id) || this.active.has(task.id)) return;
        if (!this.tasks.events(task.id).some((event) => event.type === "h3_queued")) this.tasks.addEvent(task.id, "h3_queued", { provider, ...detail });
        const parentTaskId = String(task.params?.parentTaskId || "");
        const resumesConfirmation = parentTaskId && this.confirmationHolds.has(parentTaskId);
        if (resumesConfirmation) this.confirmationHolds.delete(parentTaskId);
        const job = { provider, work };
        if (resumesConfirmation) this.pending = new Map([[task.id, job], ...this.pending]);
        else this.pending.set(task.id, job);
        this.drain();
    }

    /** 远端已提交任务直接恢复观察，并占住槽位；不等待容量、也不重新提交。 */
    recover(task: RuntimeTask, provider: H3Provider, work: () => Promise<void>) {
        if (this.active.has(task.id)) return;
        this.pending.delete(task.id);
        this.launch(task.id, { provider, work }, false);
    }

    cancel(id: string) { this.pending.delete(id); this.reserved.delete(id); this.drain(); }
    activate() { this.paused = false; this.drain(); }
    refresh() { this.drain(); }

    private drain() {
        if (this.paused || !this.pending.size) return;
        // 一轮同步派发只读一次配置和槽位，不为每个候选反复扫描整张队列。
        // launch 只登记 active，异步 work 在本轮之后开始。
        const slots = this.status();
        const queued = this.tasks.queuedIds?.([...this.pending.keys()]);
        for (const [id, job] of this.pending) {
            const waiting = queued ? queued.has(id) : this.tasks.get(id)?.status === "queued";
            if (!waiting) { this.pending.delete(id); continue; }
            const stats = slots[job.provider];
            if (stats.active >= stats.capacity) continue;
            this.pending.delete(id);
            stats.active++;
            this.launch(id, job, true);
        }
    }

    private launch(id: string, job: Job, dispatched: boolean) {
        this.active.set(id, job.provider);
        if (dispatched) {
            this.tasks.addEvent(id, "h3_dispatching", { provider: job.provider });
            // 进入 work 之前先落下「提交意图 unknown」：此后到远端 ID 回执之间的窗口，
            // 恢复判据一律按 reconcile 处理，既不重提也不误判 failed。
            writeSubmission(this.tasks, id, { outcome: "unknown", retryClass: "reconcile_submission", provider: job.provider });
        }
        void Promise.resolve().then(() => {
            // enqueue 返回后到首个微任务之间也能取消。恢复观察仍进入原工作回调做清理。
            if (dispatched && readTaskState(this.tasks, id)?.status !== "queued") return;
            return job.work();
        }).finally(() => { this.active.delete(id); this.drain(); }).catch(() => {});
    }
}

export function h3CanResumeQueued(tasks: TaskStore, id: string) {
    return submissionCanResubmit(tasks.get(id), tasks.events(id));
}

export function h3LocalOnlyReason(params: Record<string, unknown>) {
    if (params.motionContextEnabled === true || params.continuationTask) return "Motion Context 潜变量连续生成需要本地 ComfyUI";
    if (params.latentConfirmationPhase || params.confirmSecondPass || params.latentUpscaleEnabled === true && params.latentUpscaleConfirmationMode === true || params.faceRefineEnabled === true && params.confirmationMode === true) return "分阶段确认需要本地 ComfyUI";
    return "";
}
