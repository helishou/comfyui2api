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
    if (/Tela (?:提交结果未知|未返回任务 ID)|未保存 Tela 任务回执|Tela 等待超时/.test(error ?? ""))
        return "先在原 Tela 服务核对任务是否仍在执行，避免重复提交。";
    if (/Tela 服务地址已变更/.test(error ?? "")) return "恢复提交时使用的 Tela 地址，再查询原任务。";
    if (status === "awaiting_confirmation") return "查看执行事件，核对任务正在等待哪一步确认。";
    if (status !== "failed" || !error) return null;
    if (/成片.*(?:下载|读取|归档)|已生成.*失败/.test(error)) return "优先恢复原任务的下载或归档，不要重新生成。";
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
    mock_dry_run: "工作流干跑校验",
    custom_http_call: "自定义 HTTP 调用",
    engine_handoff_wait: "等待引擎交接", engine_autostart: "自动启动本机引擎",
    engine_model_profile: "模型启动档位", engine_model_incompatible: "模型格式不兼容", engine_spawned: "已启动引擎进程", engine_ready: "本机引擎就绪", cancelled_before_submission:"提交前已取消", "tela.output_ready":"上游已完成，等待归档",
    ws_execution_error: "上游执行报错", intermediate: "收到中间产物",
    execution_node_started: "节点开始", execution_cached: "命中缓存",
    "tela.status_unreachable":"原任务状态暂不可读", "tela.status_reachable":"原任务状态已恢复", "tela.observation_archived":"本地等待结束，保留回执",
    "tela.observation_recheck_started":"重新核对原任务", "tela.observation_recheck_pending":"原任务结果仍未核实", "tela.observation_resumed":"原任务进度恢复",
    "tela.model": "加载模型", "tela.progress": "Tela 进度", "tela.window_plan": "Tela 分窗", "tela.window_unverified": "分窗情况未核实", "tela.window_rejected": "多窗口任务拦截", "tela.preview_step": "采样进度", "tela.schedule": "采样步数",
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

/** The task submission and its logs are independent records. An explicit log deep link
 * always wins when it exists; default to the Tela request when viewing the whole run. */
export function contentSource(detail: Pick<RunDetail, "task" | "logs">, requested: string | null) {
    const tela = detail.task?.kind === "tela:video";
    const selected = resolveRunLog(detail.logs, requested);
    const log = tela && (!requested || selected.missing) ? undefined : selected.log;
    return { tela, log, missing: selected.missing };
}

export function telaInputNote(detail: Pick<RunDetail, "submittedReferences" | "taskParameters">) {
    if (detail.submittedReferences?.length) return undefined;
    const p = detail.taskParameters;
    const noMedia = p?.reference_count === 0 && p.video_reference_count === 0
        && p.audio_reference_count === 0 && p.first_frame === false && p.last_frame === false;
    // An empty descriptor set can also result from a corrupt or partial archive. If the
    // recorded counts disagree, report the gap instead of presenting text-only generation.
    if (noMedia) return "本次请求未使用输入素材。";
    return "这条任务未保存可核对的输入素材记录。";
}
