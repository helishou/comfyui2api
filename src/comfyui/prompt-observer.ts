import type { SettingStore, TaskStore } from "../contracts.js";
import { sharedLogger } from "../logger.js";
import { ComfyExecutionClock, comfyTimeoutMessage, readComfyQueueState } from "./execution-clock.js";
import { effectiveComfyOfflineGraceMs, effectiveComfyOfflinePollMs, observeComfyOfflineRecovery } from "./offline-recovery.js";
import { h3WatchdogState, isExecutionStalled } from "./progress-watchdog.js";
import { ComfyUnavailableError, exactHistoryEntry, findMatchingPrompt, lookupComfyPrompt, readComfyHistory, type ComfyPromptMatch } from "./prompt-client.js";
import { PromptEvents, type PromptCallbacks, type PromptNodeInfo } from "./prompt-events.js";
import { collectPromptResult, type PromptContext } from "./prompt-result.js";

/** 跟踪从提交前到取消回执结束的所有权。没有 promptId 时禁止中断整台实例。 */
export class ComfyExecution {
    cancellation?: Promise<void>;
    constructor(
        readonly url: string,
        readonly controller: AbortController,
        private readonly cancelRemote: (promptId: string) => Promise<void>,
        public promptId?: string,
    ) {}

    interrupt() {
        if (this.promptId) return this.cancellation ??= this.cancelRemote(this.promptId);
    }

    cancel() {
        this.controller.abort(new Error("任务已取消"));
        return this.interrupt();
    }
}

type Observation = Omit<PromptContext, "signal" | "comfyUrl"> & PromptCallbacks & {
    execution: ComfyExecution;
    settings?: Pick<SettingStore, "get">;
    stallMs?: number;
<<<<<<< HEAD
    /** 工作流图推导的节点信息：节点事件据此显示类型、标题和加载的模型。 */
    nodes?: Record<string, PromptNodeInfo>;
=======
    /** A normal workflow may detach into a bounded, GET-only receipt check. */
    recoverableWorkflow?: boolean;
    onQueuePhase?: (phase: "pending" | "quiet" | "executing", promptId: string) => void;
>>>>>>> bcf46dcc028c8db67d5b9cba835dd132f3f186e6
} & (
    | { submit: (connect: () => void) => Promise<string>; timeoutMs: number }
    | { submit?: never; timeoutMs?: never; initialItem?: ComfyPromptMatch["item"] }
);

const POLL_MS = 1500;
const RECOVERY_POLL_MS = 2000;
const MEDIA_GRACE_MS = 60_000;

/** 节点生命周期 → 执行记录 + 引擎日志：先记「第几步、什么节点、加载了什么模型」。 */
function promptActivity(tasks: Pick<TaskStore, "addEvent">, taskId: string, nodes?: Record<string, PromptNodeInfo>) {
    const log = sharedLogger("comfyui");
    let step = 0;
    return {
        started(promptId: string) {
            log.info(`开始执行 promptId=${promptId}`);
        },
        nodeStarted(nodeId: string, promptId: string) {
            const info = nodes?.[nodeId];
            const models = info?.models ?? [];
            step += 1;
            tasks.addEvent(taskId, "execution_node_started", {
                promptId, step, nodeId,
                ...(info?.type ? { nodeType: info.type } : {}),
                ...(info?.title ? { nodeName: info.title } : {}),
                ...(models.length ? { models } : {}),
            });
            log.info(`第 ${step} 步 · 节点 ${nodeId}${info?.type ? ` (${info.type})` : ""}${info?.title ? ` ${info.title}` : ""}${models.length ? ` · 模型 ${models.join("、")}` : ""}`);
        },
        cached(nodeIds: string[], promptId: string) {
            const models = [...new Set(nodeIds.flatMap(nodeId => nodes?.[nodeId]?.models ?? []))];
            tasks.addEvent(taskId, "execution_cached", {
                promptId, count: nodeIds.length, nodes: nodeIds.slice(0, 12),
                ...(models.length ? { models: models.slice(0, 8) } : {}),
            });
            log.info(`命中缓存 ${nodeIds.length} 个节点${models.length ? ` · 模型 ${models.join("、")}` : ""}`);
        },
    };
}

async function checkStall(context: PromptContext, promptId: string, events: PromptEvents, stallMs: number, execution: ComfyExecution) {
    const { comfyUrl, taskId, tasks, signal } = context;
    const queue = await readComfyQueueState(comfyUrl, promptId, signal);
    signal.throwIfAborted();
    // /queue 返回期间可能已收到新帧或完成事件，不能打断仍在推进的执行。
    const watchdog = h3WatchdogState(Date.now(), events.lastActivityAt, stallMs, events.progress);
    if (!watchdog.stalled || events.terminal) return;
    const queueState = !queue ? "unknown" : queue.running ? "running" : queue.queued ? "pending" : "not-found";
    const { progress, stagnantForMs } = watchdog;
    tasks.addEvent(taskId, "watchdog_stalled", { promptId, progress, stagnantForMs, queueState });
    await execution.interrupt();
    throw new Error(`ComfyUI 任务无进展超时：${Math.round(stagnantForMs / 1000)} 秒没有任何进度/预览/节点事件，当前进度 ${Math.round(progress * 100)}%，队列状态 ${queueState}；引擎已停止本次执行（可调大设置页 comfy.stallTimeoutMs 或环境变量 COMFY_STALL_TIMEOUT_MS 再重试）`);
}

/** 提交策略由调用方选择。恢复只接收既有回执，绝不重提或重开 WS。 */
export async function observePrompt(options: Observation) {
    const { execution, taskId, submit } = options;
    const signal = execution.controller.signal;
    signal.throwIfAborted();
    const activity = promptActivity(options.tasks, taskId, options.nodes);
    const events = new PromptEvents(signal, options.outputNodes === undefined, {
        ...options,
        onExecutionStart: promptId => {
            activity.started(promptId);
            options.onExecutionStart?.(promptId);
        },
        onNodeStart: (node, promptId) => {
            activity.nodeStarted(node, promptId);
            options.onNodeStart?.(node, promptId);
        },
        onNodesCached: (nodes, promptId) => {
            activity.cached(nodes, promptId);
            options.onNodesCached?.(nodes, promptId);
        },
        onProgress: (progress, value, total, promptId, node) => {
            options.tasks.addEvent(taskId, "progress", { promptId, value, total, progress, ...(node ? { nodeId: node } : {}) });
            options.onProgress?.(progress, value, total, promptId, node);
        },
    });
    try {
        if (submit) {
            // OOM 重试/分段不能沿用上一段的取消目标。WS 必须先于 /prompt 建立。
            execution.promptId = undefined;
            let connected = false;
            execution.promptId = await submit(() => {
                if (connected) return;
                connected = true;
                events.connect(execution.url, taskId);
            });
            if (signal.aborted) await execution.interrupt();
        }
        signal.throwIfAborted();
        const promptId = execution.promptId;
        if (!promptId) throw new Error("ComfyUI did not return prompt_id");
        const clock = new ComfyExecutionClock(Date.now(), options.timeoutMs);
        if (submit) events.bind(promptId, clock);
        else if (!options.initialItem) await events.wait(RECOVERY_POLL_MS);
        return await poll({ ...options, signal, comfyUrl: execution.url }, promptId, clock, events);
    } finally {
        events.close();
    }
}

/** 预设、自定义流和重启观察共享唯一轮询器：每轮最多一次目标 history，只有一个归档出口。 */
async function poll(context: Observation & PromptContext, promptId: string, clock: ComfyExecutionClock, events: PromptEvents) {
    const { comfyUrl, taskId, tasks, signal, execution, settings, outputNodes, stallMs = 0 } = context;
    const recovered = !context.submit;
    const probe = (id: string, probeSignal: AbortSignal) => findMatchingPrompt(comfyUrl, id, probeSignal, promptId);
    const gone = () => new Error(`ComfyUI 已重启，队列与 history 中都找不到本任务（clientId=${taskId}，promptId=${promptId}）；本次未产出任何媒体，可直接重跑。`);
    let initialItem = context.submit ? undefined : context.initialItem;
    let unknownQueuePolls = 0;
    let unconfirmedPolls = 0;
    let lastQueueCheck = 0;
    let lastQueuePhase: "pending" | "quiet" | "executing" | undefined;
    let successObservedAt: number | undefined;
    for (;;) {
        signal.throwIfAborted();
        let pending = false;
        if (context.recoverableWorkflow) {
            // Node progress is not a whole-graph deadline. A slow, positively identified
            // pending/running job stays live. If its observer loses both sources of
            // evidence, switch to durable reconciliation instead of killing a render.
            const now = Date.now();
            if (!initialItem && (!lastQueueCheck || clock.phase === "queued" || now - lastQueueCheck >= 5000)) {
                lastQueueCheck = now;
                const q = await readComfyQueueState(comfyUrl, promptId, signal);
                signal.throwIfAborted();
                if (q?.queued) {
                    unconfirmedPolls = 0;
                    const phase = !q.running ? "pending" : now - events.lastActivityAt >= 60_000 ? "quiet" : "executing";
                    if (q.running) events.markExecuting(promptId);
                    else pending = true;
                    if (phase !== lastQueuePhase) context.onQueuePhase?.(phase, promptId);
                    lastQueuePhase = phase;
                } else if (!events.terminal && now - events.lastActivityAt >= 5000) {
                    unconfirmedPolls++;
                }
            }
        } else if (recovered) {
            if (Date.now() - clock.submittedAt > 3600_000) throw new Error(`恢复观察超时（1 小时）：目标 promptId ${promptId} 的 history 与 WebSocket 输出均不可用；未写入任何媒体，可从 ComfyUI 输出目录按 promptId 手动恢复。`);
        } else {
            if (clock.phase === "queued") {
                const queue = await readComfyQueueState(comfyUrl, promptId, signal);
                signal.throwIfAborted();
                unknownQueuePolls = queue ? 0 : unknownQueuePolls + 1;
                if (queue?.running || unknownQueuePolls >= 3) {
                    clock.markRunning();
                    if (queue?.running) {
                        events.markExecuting(promptId);
                        tasks.addEvent(taskId, "execution_started", { promptId, queuedForMs: Date.now() - clock.submittedAt });
                    }
                }
                pending = !!queue?.queued && clock.phase === "queued";
                events.lastActivityAt = Date.now();
            }
            const timeout = clock.timeout();
            if (timeout) throw new Error(comfyTimeoutMessage(timeout, promptId));
            if (clock.phase === "running" && !events.terminal && isExecutionStalled(Date.now(), events.lastActivityAt, stallMs)) {
                await checkStall(context, promptId, events, stallMs, execution);
            }
        }

        // 只有 /queue 明确确认「仍在等待」才跳过本轮 history，探测不明时不能漏掉终态。
        if (pending) { await events.wait(POLL_MS); continue; }
        const socket = events.evidence();
        if (socket) {
            const result = await collectPromptResult(context, promptId, socket, true);
            if (result) return result;
        }
        // 启动扫描已拿到的历史只用一次，未完成时下一轮仍拉取新状态。
        const read = initialItem
            ? { kind: "history" as const, history: { [promptId]: initialItem } }
            : await readComfyHistory(comfyUrl, promptId, signal);
        initialItem = undefined;
        signal.throwIfAborted();
        if (read.kind === "unavailable") {
            // 可能是最后一条 WS 回执先到，紧接着服务离线；先消费真实回执。
            if (!socket && events.terminal) continue;
            const outcome = await observeComfyOfflineRecovery({
                clientId: taskId, promptId, signal, probe,
                graceMs: effectiveComfyOfflineGraceMs(settings), pollMs: effectiveComfyOfflinePollMs(settings),
                onOffline: ({ graceMs }) => tasks.addEvent(taskId, "comfy_offline", { promptId, comfyUrl, graceMs }),
                onReclaimed: ({ waitedMs }) => tasks.addEvent(taskId, "comfy_reclaimed", { promptId, waitedMs }),
            });
            signal.throwIfAborted();
            if (!socket && events.terminal) continue;
            if (outcome.kind === "gone") throw context.recoverableWorkflow ? new ComfyUnavailableError(promptId, "RECEIPT_MISSING") : gone();
            if (outcome.kind === "unavailable") throw new ComfyUnavailableError(promptId, read.code);
            events.lastActivityAt = Date.now();
        }
        let item = read.kind === "history" ? exactHistoryEntry(read.history, promptId) : undefined;
        // 已查过的 404 不再重查。仅消费同时命中 clientId 与本段回执的列表记录，仍走统一归档出口。
        if (recovered && !context.recoverableWorkflow && !item && (read.kind === "missing" || isExecutionStalled(Date.now(), events.lastActivityAt, stallMs))) {
            const found = await lookupComfyPrompt(comfyUrl, taskId, signal, {
                promptId, detailMissing: read.kind === "missing",
            }).catch(() => null);
            signal.throwIfAborted();
            if (found === undefined) throw gone();
            item = found?.item;
            events.lastActivityAt = Date.now();
        }
        if (item) {
            unconfirmedPolls = 0;
            const status = item.status;
            if (status?.status_str === "success" || status?.completed === true) successObservedAt ??= Date.now();
            const result = await collectPromptResult(context, promptId,
                { source: "history", outputs: item.outputs, status }, !!outputNodes || events.terminal);
            if (result) return result;
        }
        if (context.recoverableWorkflow && unconfirmedPolls >= 3 && !item && !events.terminal) {
            throw new ComfyUnavailableError(promptId, "UNCONFIRMED_RECEIPT");
        }
        // 完成信号和 history 落盘有时间差。宽限从首次完成起算，重复消息不能延长期限。
        if (!socket && events.terminal) continue;
        if (events.completedAt !== undefined && Date.now() - events.completedAt > MEDIA_GRACE_MS) {
            throw new Error(`ComfyUI 已在 WebSocket 报告完成但仍未取回结果（promptId: ${promptId}；输出节点: ${outputNodes?.join("、") || "全部"}）`);
        }
        if (successObservedAt !== undefined && Date.now() - successObservedAt > MEDIA_GRACE_MS) {
            throw new Error("ComfyUI 执行结束但输出中没有可用媒体");
        }
        await events.wait(recovered ? RECOVERY_POLL_MS : POLL_MS);
    }
}
