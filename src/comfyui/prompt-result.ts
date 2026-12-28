/** /history 与 WS 的终态在这里汇合。先判定，再归档；只有观察者能提交结果。 */
import type { MediaStore, TaskStore } from "../contracts.js";
import { persistableComfyEndpoint } from "../workflows/long-video-recovery.js";
import { collectOutputMedia, extractComfyErrorMessage, outputFiles } from "./prompt-client.js";

export type Outputs = Record<string, unknown>;
export type PromptEvidence = {
    source: "socket" | "history";
    outputs?: Outputs;
    status?: { status_str?: string; completed?: boolean };
    failure?: Error;
};

/** 未指定时原样返回；指定了但一个都没命中时返回空对象。 */
export function selectOutputNodes(outputs: Outputs, outputNodes?: string[]): Outputs {
    if (!Array.isArray(outputNodes) || !outputNodes.length) return outputs;
    const wanted = new Set(outputNodes.map(String));
    return Object.fromEntries(Object.entries(outputs || {}).filter(([nodeId]) => wanted.has(nodeId)));
}

/**
 * undefined 表示还没有足以归档的证据。outputNodes 未传是预设，[] 是不过滤的自定义流：
 * 后者可能包含没有 executed 消息的缓存节点，必须等完整 history。
 */
export function planPromptResult(evidence: PromptEvidence, outputNodes?: string[]) {
    const { status, source } = evidence;
    const success = status?.status_str === "success" || status?.completed === true;
    const outputs = evidence.outputs && typeof evidence.outputs === "object" ? evidence.outputs : {};
    let failure = evidence.failure;
    if (status?.status_str === "error" || status?.status_str === "failed") {
        const message = extractComfyErrorMessage(status);
        failure = new Error(outputNodes ? `ComfyUI 执行失败：${status.status_str}：${message}` : message);
    }
    if (failure) {
        // 失败只抢救显式选中的节点；绝不能回退到未选中的预览或辅助产物。
        const selected = outputNodes?.length ? selectOutputNodes(outputs, outputNodes) : {};
        if (!Object.keys(selected).length) throw failure;
        return {
            outputs: selected, failure, fallback: false,
            warning: `工作流整体失败（${status?.status_str || failure.message}），已采用指定输出节点的产物`,
        };
    }
    // 兼容只返回 outputs 的旧版预设 history，但显式运行态绝不等于完成。
    if (!success && (source === "socket" || outputNodes || status?.status_str || status?.completed === false)) return;
    if (!Object.keys(outputs).length) {
        if (source === "socket" || !success) return;
        throw new Error(outputNodes ? "ComfyUI 执行结束但无输出" : `ComfyUI 执行结束但未产出任何输出，节点可能执行失败：${extractComfyErrorMessage(status)}`);
    }
    if (source === "socket" && outputNodes && (!outputNodes.length || !outputNodes.every(id => Object.hasOwn(outputs, id)))) return;
    const selected = selectOutputNodes(outputs, outputNodes);
    if (outputNodes?.length && !Object.keys(selected).length) {
        // A completed history containing auxiliary outputs does not prove
        // the explicitly requested branch was executed. Never substitute them.
        return;
    }
    return { outputs: selected, fallback: false };
}

export type PromptContext = {
    taskId: string;
    comfyUrl: string;
    signal: AbortSignal;
    outputNodes?: string[];
    media: MediaStore;
    tasks: Pick<TaskStore, "addEvent"> & Partial<Pick<TaskStore, "events">>;
};

export async function collectPromptResult(
    context: PromptContext, promptId: string, evidence: PromptEvidence, waitingForMedia: boolean,
) {
    const { signal, taskId, outputNodes, comfyUrl } = context;
    signal.throwIfAborted();
    // 预设 WS 先报告完成、history 尚未写完（包括空对象）时沿用落盘宽限。
    if (waitingForMedia && !outputNodes && evidence.source === "history"
        && evidence.status?.status_str === "success" && !Object.keys(evidence.outputs || {}).length) return;
    const plan = planPromptResult(evidence, outputNodes);
    if (!plan) return;
    const { outputs, warning, failure } = plan;
    const files = outputFiles(outputs);
    if (outputNodes?.length && !failure && !outputNodes.every(id => outputFiles({ [id]: outputs[id] }).length > 0)) return;
    // Persist only the selected output file descriptors, never arbitrary history,
    // workflow input or data URIs. This receipt survives output download failures.
    if (!failure && files.length && (evidence.status?.status_str === "success" || evidence.status?.completed === true)
        && persistableComfyEndpoint(comfyUrl) && context.tasks.events && !context.tasks.events(taskId).some(e => e.type === "comfy.output_ready" && e.payload.promptId === promptId)) {
        context.tasks.addEvent(taskId,"comfy.output_ready",{promptId,comfyUrl,files,...(warning?{warning}:{})});
    }
    const media = await collectOutputMedia(outputs, comfyUrl, context.media, signal);
    signal.throwIfAborted();
    if (!media.length) {
        if (failure) throw failure;
        // WS 可能先发出完成事件，稍后 VHS 才把真实产物写进 history。
        if (waitingForMedia) return;
        throw new Error(`ComfyUI 执行完成但未取回媒体输出，promptId ${promptId}`);
    }
    if (plan.fallback) context.tasks.addEvent(taskId, "output_node_fallback", {
        selectedNodeIds: outputNodes, availableNodeIds: Object.keys(outputs),
    });
    const status = { status_str: "success", completed: true, ...(!failure && evidence.status) };
    return { promptId, outputs, media, status, ...(warning ? { warning } : {}) };
}
