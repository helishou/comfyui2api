import { diagnosticText, eventLabel, type RunEvent } from "./run-diagnostics";

type Level = "info" | "error" | "warning";
export type EventFilter = "all" | Exclude<Level, "info">;

const problems = new Map<string, [Level, string]>([
    ["error", ["error", "执行报错"]], ["ws_execution_error", ["error", "上游执行报错"]],
    ["oom_retry_exhausted", ["error", "显存恢复未成功"]], ["watchdog_stalled", ["error", "执行长时间无进展"]],
    ["cancel_error", ["error", "取消请求出错"]], ["remote_cancel_failed", ["error", "上游取消失败"]],
    ["oom_retry", ["warning", "显存不足，开始恢复"]], ["submission_unknown", ["warning", "提交状态未确认"]],
    ["submission_not_submitted", ["warning", "请求未送出"]], ["comfy_offline", ["warning", "执行实例离线"]],
    ["progress_channel_unavailable", ["warning", "进度通道不可用"]], ["progress_channel_lookup_error", ["warning", "查找进度通道出错"]],
    ["progress_channel_lookup_timeout", ["warning", "查找进度通道超时"]], ["ws_message_unparsed", ["warning", "上游消息无法解析"]],
    ["intermediate_download_failed", ["warning", "中间产物下载失败"]], ["intermediate_download_retried", ["warning", "中间产物重试后已下载"]],
    ["output_node_fallback", ["warning", "已改用备选输出节点"]], ["output_nodes_unavailable", ["warning", "部分输出节点不可用"]],
    ["preview_node_missing", ["warning", "预览节点不存在"]], ["latent_slot_normalize_failed", ["warning", "续写槽位整理失败"]],
    ["workflow_graph_fallback_local", ["warning", "已回退到本地工作流"]],
]);
const names = new Map(Object.entries({
    sampling_started: "开始采样", progress: "执行进度", comfy_reclaimed: "已重新连接实例", execution_started: "开始执行",
    output_rescue_diagnostics: "检查可恢复产物", progress_channel_connecting: "正在连接进度通道",
    progress_channel_connected: "进度通道已连接", progress_channel_closed: "进度通道已关闭",
}));

// This is an index of *displayed* fields. Do not serialize arbitrary payloads for search:
// some contain entire workflows, images, credentials, or unredacted request bodies.
function excerpt(value: unknown, max = 650): string {
    if (typeof value !== "string" && typeof value !== "number") return "";
    const clean = diagnosticText(String(value)).trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

/** Read only the documented WS envelope and compact/native node events. Unknown
 * packets (including truncated messages) must remain individually inspectable. */
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const steps = new Set(["executing", "node_started", "node_start", "execution_node_start", "节点开始"]);
function stepInfo(event: RunEvent) {
    const p = event.payload ?? {}, ws = event.type === "ws_message_received";
    const envelope = record(p.message), d = ws ? record(envelope.data) : p;
    const kind = ws ? envelope.type : event.type;
    const sample = kind === "progress";
    if (typeof kind !== "string" || (!steps.has(kind) && !sample) || p.truncated === true || d.error || d.exception_message) return;
    const node = excerpt(d.node_id ?? d.nodeId ?? d.node, 140);
    const value = d.value, total = d.total ?? d.max;
    if (sample && !(typeof value === "number" && Number.isFinite(value) && typeof total === "number" && Number.isFinite(total) && total > 0)) return;
    if (!node && !sample) return; // "executing" with node=null ends the run
    const name = excerpt(d.node_name ?? d.nodeName ?? d.node_type ?? d.nodeType, 140);
    const rawMs = d.durationMs ?? d.duration_ms;
    const duration = typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs >= 0 ? rawMs : undefined;
    const rawIndex = d.step ?? d.stepIndex;
    const index = typeof rawIndex === "number" && Number.isSafeInteger(rawIndex) ? rawIndex : undefined;
    const scope = JSON.stringify([event.taskId, excerpt(p.attempt ?? d.attempt), excerpt(d.prompt_id ?? p.promptId)]);
    return { node: node || "采样", name, duration, index, scope, sample, amount: sample ? `${value} / ${total}` : undefined };
}

export function describeEvent(event: RunEvent) {
    const p = event.payload ?? {};
    const envelope = event.type === "ws_message_received" ? record(p.message) : {};
    const wsError = envelope.type === "execution_error" ? record(envelope.data) : undefined;
    const known = wsError ? problems.get("ws_execution_error") : problems.get(event.type);
    const fallbackLabel = eventLabel(event);
    const step = stepInfo(event);
    const label = step ? (step.sample ? "执行进度" : "节点开始") : known?.[1] ?? names.get(event.type) ?? (typeof fallbackLabel === "string" ? fallbackLabel : event.type);
    let level: Level = known?.[0] ?? "info";
    const facts: string[] = [];
    let reason = "";
    if (event.type === "status" || event.type === "remote_status") {
        const status = excerpt(p.status, 60);
        if (/^(?:failed|fail|error)$/i.test(status)) level = "error";
        else if (status === "awaiting_confirmation") level = "warning";
        if (event.type === "remote_status" && status) facts.push(status);
    }
    if (event.type === "output_materialization" || event.type === "output_rescue_diagnostics") {
        const failures = Array.isArray(p.downloadFailures) ? p.downloadFailures.length : 0;
        if (failures) facts.push("下载失败 " + failures + " 项");
        reason = excerpt(p.outputEndpointError);
        if (failures || reason || p.fallbackToAllOutputs === true) level = "warning";
        if (p.fallbackToAllOutputs === true) facts.push("已改用全部输出节点");
    }
    const node = excerpt(wsError?.node_id ?? wsError?.node ?? p.nodeId ?? p.node ?? p.requestedNodeId, 100);
    if (node) facts.push("节点 " + node);
    const nodeName = excerpt(p.nodeName, 160), nodeType = excerpt(p.nodeType, 160);
    if (nodeName) facts.push(nodeName);
    if (nodeType && nodeType !== nodeName) facts.push(nodeType);
    if (event.type === "ws_execution_error" && typeof p.step === "number" && typeof p.total === "number") facts.push("采样 " + p.step + " / " + p.total);
    if (wsError) reason = excerpt(wsError.exception_message) || excerpt(wsError.exception_type);
    if (event.type === "ws_execution_error") {
        const kind = excerpt(p.exceptionType, 200);
        if (kind) facts.push(kind);
        reason = excerpt(p.exceptionMessage) || excerpt(p.exception);
        if (reason === kind) reason = "";
    }
    if (event.type === "progress" && typeof p.value === "number" && Number.isFinite(p.value)
        && typeof p.total === "number" && Number.isFinite(p.total) && p.total > 0) facts.push(p.value + " / " + p.total);
    if (level !== "info" && !reason) {
        reason = excerpt(p.error) || excerpt(p.originalError) || excerpt(p.reason);
        if (!reason && Array.isArray(p.errors)) reason = p.errors.slice(0, 3).map(v => excerpt(v, 180)).filter(Boolean).join("；");
    }
    const safeType = excerpt(event.type, 160), safeLabel = excerpt(label, 200);
    return { event, level, label: safeLabel, facts, reason, step, searchText: [safeType, safeLabel, ...facts, reason, ...(step ? [step.node, step.name, step.index == null ? "" : "第 " + step.index + " 步"] : [])].join(" ").toLowerCase() };
}
export type EventView = ReturnType<typeof describeEvent>;

/** Search and count over the entire recorded history before taking the most recent page. */
export function matchEvents(rows: EventView[], query: string) {
    const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matches = terms.length ? rows.filter(row => terms.every(term => row.searchText.includes(term))) : rows;
    const counts = { all: matches.length, error: 0, warning: 0 };
    for (const row of matches) if (row.level !== "info") counts[row.level]++;
    return { matches, counts };
}

/** Collapse *display* only. Only a replay of the same persisted task+event ID
 * is omitted; identical node names, same-second timestamps and retries are evidence. */
export function timelineRows(events: RunEvent[]) {
    const seen = new Set<string>();
    return events.filter(e => {
        if (!Number.isSafeInteger(e.id) || !e.taskId) return true;
        const key = JSON.stringify([e.taskId, e.id]);
        if (seen.has(key)) return false;
        seen.add(key); return true;
    }).map(describeEvent);
}

export type TimelineGroup = { steps: boolean; rows: EventView[] };
export function groupTimeline(rows: EventView[]): TimelineGroup[] {
    const groups: TimelineGroup[] = [];
    for (const row of rows) {
        const prev = groups.at(-1);
        if (row.step && row.level === "info" && prev?.steps && prev.rows[0].step?.scope === row.step.scope)
            prev.rows.push(row);
        else groups.push({ steps: Boolean(row.step) && row.level === "info", rows: [row] });
    }
    return groups;
}
