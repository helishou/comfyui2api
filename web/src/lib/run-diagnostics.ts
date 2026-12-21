import type { RunDetail, RunStatus, TaskDetail } from "../api";
import { runStatusLabel } from "./run-history";

export type RunEvent = NonNullable<TaskDetail["events"]>[number];
const sensitive = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|^token$|authorization|password|secret|cookie|credential)/i;

/** Presentation only: never render/copy inline media or embedded credentials from diagnostic blobs. */
export function diagnosticText(value: string): string {
    return value.replace(/data:[\w.+/-]+;base64,[\w+/=_-]+/gi, "[内联媒体已省略]")
        .replace(/\b(bearer)\s+[\w.+/~=:-]+/gi, "$1 [已隐藏]")
        .replace(/([?&](?:[^=&#\s]*(?:token|key|signature|credential|secret)[^=&#\s]*)=)[^&#\s"'<>]+/gi, "$1[已隐藏]");
}
export function diagnosticJson(value: unknown): string {
    return JSON.stringify(value ?? {}, (key, item) => {
        if (key && sensitive.test(key)) return "[已隐藏]";
        return typeof item === "string" ? diagnosticText(item) : item;
    }, 2);
}

export function runAdvice(status: RunStatus, error: string | null) {
    if (/提交状态未确认|reconcile_submission/.test(error ?? ""))
        return "先用原任务 ID 核对上游是否已接收，避免重复提交。";
    if (status === "awaiting_confirmation") return "查看执行事件，核对任务正在等待哪一步确认。";
    if (status !== "failed" || !error) return null;
    if (/prompt outputs failed validation|value not in list|缺少 ComfyUI 节点|missing_node_type/i.test(error))
        return "在工作流里核对报错的节点和输入值，再检查对应节点或模型是否已安装。";
    if (/out of memory|显存不足|CUDA OOM/i.test(error))
        return "检查执行实例的可用显存，以及这次使用的分辨率、帧数和批量大小。";
    return null;
}

const eventNames: Record<string, string> = {
    status: "状态变化", h3_queued: "进入 H3 队列", h3_dispatching: "开始调度",
    submission_intent: "准备提交", submission_accepted: "上游已接收", submission_not_submitted: "请求未送出",
    submission_unknown: "提交状态未确认", submitted: "已提交到上游", actual_submission: "实际提交参数",
    result: "记录执行结果", error: "执行报错", cancelled: "取消执行", remote_status: "上游状态",
    remote_cancelled: "上游已取消", oom_retry: "显存不足，开始恢复", oom_retry_exhausted: "显存恢复未成功",
    generation_timing: "记录执行耗时", llm_preparse: "前置解析", output_materialization: "归档产物",
    ws_execution_error: "上游执行报错", intermediate: "收到中间产物",
};
export function eventLabel(event: RunEvent) {
    if (event.type === "status" && typeof event.payload?.status === "string")
        return "状态变更：" + runStatusLabel(event.payload.status);
    return eventNames[event.type] ?? event.type;
}

/** Use only records attached to this run; do not infer a log ID from its task ID. */
export function resolveRunLog(logs: RunDetail["logs"], requestedId: string | null) {
    const requested = requestedId ? logs.find(log => log.id === requestedId) : undefined;
    return { log: requested ?? logs[0], missing: Boolean(requestedId && !requested) };
}
