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
    progress: "执行进度", comfy_reclaimed: "已重新连接实例", execution_started: "开始执行",
    mock_dry_run: "工作流干跑校验",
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

export function describeEvent(event: RunEvent) {
    const p = event.payload ?? {};
    const known = problems.get(event.type);
    const fallbackLabel = eventLabel(event);
    const baseLabel = known?.[1] ?? names.get(event.type) ?? (typeof fallbackLabel === "string" ? fallbackLabel : event.type);
    // 调试模拟模式的记录会带 mock: true：标签明说（模拟），别让假提交看起来像真的提交到了 ComfyUI。
    const label = p.mock === true && baseLabel ? `${baseLabel}（模拟）` : baseLabel;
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
    if (event.type === "mock_dry_run") {
        if (typeof p.nodes === "number") facts.push("图 " + p.nodes + " 个节点");
        if (typeof p.inputs === "number") facts.push("输入 " + p.inputs + " 个");
        if (Array.isArray(p.outputs) && p.outputs.length) facts.push("输出节点 " + p.outputs.slice(0, 4).map(v => excerpt(v, 60)).filter(Boolean).join("、"));
    }
    const node = excerpt(p.nodeId ?? p.node ?? p.requestedNodeId, 100);
    if (event.type === "execution_node_started" && typeof p.step === "number" && Number.isFinite(p.step)) facts.push("第 " + p.step + " 步");
    if (node) facts.push("节点 " + node);
    const nodeName = excerpt(p.nodeName, 160), nodeType = excerpt(p.nodeType, 160);
    if (nodeName) facts.push(nodeName);
    if (nodeType && nodeType !== nodeName) facts.push(nodeType);
    const models = (value: unknown) => {
        if (!Array.isArray(value)) return;
        for (const item of value.slice(0, 4)) { const text = excerpt(item, 120); if (text) facts.push("模型 " + text); }
        if (value.length > 4) facts.push(`等 ${value.length} 个模型`);
    };
    if (event.type === "execution_node_started") models(p.models);
    if (event.type === "execution_cached") {
        if (typeof p.count === "number") facts.push("已缓存 " + p.count + " 个节点");
        models(p.models);
    }
    if (event.type === "tela.model") { const text = excerpt(p.model, 160); if (text) facts.push("模型 " + text); }
    if (event.type === "tela.progress") {
        if (typeof p.progress === "number") facts.push(p.progress + "%");
        if (typeof p.elapsedS === "number") facts.push("已用 " + p.elapsedS + " s");
        if (typeof p.frames === "number") facts.push(p.frames + " 帧");
    }
    if (event.type === "tela.preview_step" && typeof p.step === "number" && typeof p.steps === "number") facts.push(p.step + " / " + p.steps + " 步");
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
    return { event, level, label: safeLabel, facts, reason, searchText: [safeType, safeLabel, ...facts, reason].join(" ").toLowerCase() };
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
