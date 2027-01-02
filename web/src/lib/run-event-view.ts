import { diagnosticText, eventLabel, type RunEvent } from "./run-diagnostics";

type Level = "info" | "error" | "warning";
export type EventFilter = "all" | Exclude<Level, "info">;

const problems = new Map<string, [Level, string]>([
    ["tela.status_unreachable", ["warning","原任务状态暂不可读"]],
    ["tela.window_rejected", ["warning","多窗口任务已拦截"]],
    ["tela.observation_archived", ["warning","本地等待结束，保留回执"]],
    ["tela.observation_recheck_pending", ["warning","原任务结果仍未核实"]],
    ["tela.archive_recheck_failed", ["warning","归档恢复未完成"]],
    ["engine_model_incompatible", ["error","模型格式不兼容"]],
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
    custom_http_call: "自定义 HTTP 调用",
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
const steps = new Set(["executing", "node_started", "node_start", "execution_node_start", "execution_node_started", "节点开始"]);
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
    if (["engine_handoff_wait", "engine_autostart", "engine_spawned", "engine_ready"].includes(event.type)) {
        if (typeof p.driver === "string") facts.push(excerpt(p.driver, 40));
        if (typeof p.reason === "string") {
            const waitReasons: Record<string,string> = {canvas_batch_queue:"前序多段批次保留队列",admission_queue:"前方任务等待调度",peer_work:"另一引擎仍有任务",startup_protection:"等待新进程保护期结束",peer_startup_guard:"等待另一引擎启动保护期结束，随后重新核对队列",peer_starting:"等待已有引擎启动",engine_stopping:"等待原引擎安全退出",handoff_settle:"重新核对引擎队列"};
            facts.push(waitReasons[p.reason] || excerpt(p.reason, 160));
        }
        if (typeof p.phase === "string") facts.push(excerpt(p.phase, 80));
        if (typeof p.pid === "number" && Number.isFinite(p.pid)) facts.push(`PID ${p.pid}`);
        if (typeof p.timeoutMs === "number" && Number.isFinite(p.timeoutMs)) facts.push(`超时 ${Math.round(p.timeoutMs)} ms`);
    }
    if (event.type === "engine_model_profile" || event.type === "engine_model_incompatible") {
        const models = Array.isArray(p.model) ? p.model : [p.model];
        facts.push(...models.filter((m):m is string=>typeof m==="string").map(m=>excerpt(m,120)));
        if (typeof p.weightBytes==="number") facts.push((p.weightBytes/2**30).toFixed(1)+" GiB");
        if (typeof p.quantization==="string") facts.push(excerpt(p.quantization,80));
        if(p.vram==="low") facts.push("低显存建议");
        if(p.evidence==="unknown") facts.push("文件未核实");
        if(event.type==="engine_model_incompatible") facts.push("原加载错误已证实，未重投");
    }
    if (event.type === "llm_preparse") {
        const model = excerpt(p.model, 160), format = excerpt(p.promptFormat,80);
        if (model) facts.push(model);
        if (format) facts.push(format);
        if (typeof p.ms==="number" && Number.isFinite(p.ms)) facts.push(`${Math.round(p.ms)} ms`);
        if(p.cached===true) facts.push("缓存");
        if (p.error) { level="warning"; reason=excerpt(p.error); facts.push("解析降级"); }
    }
    if (event.type === "custom_http_call") {
        const phase = p.phase === "before" ? "before" : p.phase === "after" ? "after" : "HTTP";
        const method = excerpt(p.method, 8), url = excerpt(p.url, 240);
        if (method || url) facts.push(`${phase} · ${[method, url].filter(Boolean).join(" ")}`);
        if (typeof p.status === "number" && Number.isFinite(p.status)) facts.push(`HTTP ${p.status}`);
        if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs)) facts.push(`${Math.round(p.durationMs)} ms`);
        const detail = excerpt(p.detail, 240);
        if (detail && detail !== `HTTP ${p.status}`) facts.push(`结果 ${detail}`);
        if (p.outcome === "unknown") { level = "warning"; reason = "HTTP 请求结果未确认"; }
        else if (p.outcome === "rejected") { level = "warning"; reason = "对端拒绝 HTTP 请求"; }
    }
    if (event.type === "tela.progress") {
        if (typeof p.steps === "number" && Number.isFinite(p.steps) && p.steps > 0) facts.push(`${p.steps} 步`);
        const percent = excerpt(p.progress, 12);
        if (percent) facts.push(`${percent}%`);
        if (typeof p.elapsedS === "number" && Number.isFinite(p.elapsedS)) facts.push(`已用 ${Math.round(p.elapsedS)}s`);
        if (typeof p.frames === "number" && Number.isFinite(p.frames)) facts.push(`${p.frames} 帧`);
    }
    if (event.type === "tela.window_plan" && typeof p.windows === "number" && Number.isSafeInteger(p.windows) && p.windows > 0) {
        facts.push(p.windows === 1 ? "单窗" : `${p.windows} 窗`);
        if (typeof p.totalT === "number" && typeof p.windowT === "number") facts.push(`内部窗口 ${p.windowT} / ${p.totalT}`);
    }
    if (event.type === "tela.window_unverified") reason = excerpt(p.reason, 240);
    if (event.type === "tela.window_rejected") {
        const windows = excerpt(p.windows, 12);
        if (windows) facts.push(`${windows} 窗`);
        reason = excerpt(p.reason, 240);
    }
    if (event.type === "tela.schedule" && typeof p.steps === "number" && Number.isFinite(p.steps) && p.steps > 0) {
        facts.push(`${p.steps} 步`);
        const source = p.source === "request" ? "请求指定" : p.source === "launch" ? "启动参数" : p.source === "preset" ? "预设" : undefined;
        if (source) facts.push(source);
    }
    if (event.type === "tela.preview_step" && typeof p.step === "number" && typeof p.steps === "number"
        && Number.isFinite(p.steps) && p.steps > 0) facts.push(`第 ${p.step} / ${p.steps} 步`);
    if (event.type === "tela.model") {
        const model = excerpt(p.model, 120);
        if (model) facts.push(model);
    }
    if (level !== "info" && !reason) {
        reason = excerpt(p.error) || excerpt(p.originalError) || excerpt(p.reason) || excerpt(p.message) || excerpt(p.detail);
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

// 关键里程碑保持独立成行，不参与同类型折叠；错误/提醒本身也不会折叠。
const atomicTypes = new Set([
    "status", "remote_status", "submitted", "result", "error", "cancelled", "remote_cancelled",
    "custom_http_call", "engine_handoff_wait", "engine_autostart", "engine_spawned", "engine_ready", "engine_model_profile", "engine_model_incompatible",
    "local_engine.bound", "tela.model", "tela.output_ready", "tela.cancel", "generation_timing",
]);
const repeatable = (row: EventView) => row.level === "info" && !row.step && !atomicTypes.has(row.event.type);

/** 同类型连续事件组的区间摘要：只展示首末发生变化的 facts，并合并「已用 0s → 52s」这类共同前缀。 */
export function repeatSummary(rows: EventView[]): string[] {
    const first = rows[0]?.facts ?? [], last = rows.at(-1)?.facts ?? [];
    const summary: string[] = [];
    let changes = 0;
    for (let i = 0; i < Math.min(first.length, last.length); i++) {
        const a = first[i], b = last[i];
        if (a === b) {
            // 组内恒定的关键事实（例如「6 步」）不能因没有变化而从组头消失。
            if (/^\d+\s*步$/.test(a) && !summary.includes(a)) summary.push(a);
            continue;
        }
        if (changes >= 2) continue;
        changes++;
        const space = a.indexOf(" "), shared = space > 0 ? a.slice(0, space + 1) : "";
        summary.push(shared && shared !== a && shared !== b && b.startsWith(shared)
            ? `${shared}${a.slice(shared.length)} → ${b.slice(shared.length)}` : `${a} → ${b}`);
    }
    return summary;
}

export type TimelineGroup = { steps: boolean; repeat: boolean; rows: EventView[] };
export function groupTimeline(rows: EventView[]): TimelineGroup[] {
    const groups: TimelineGroup[] = [];
    for (const row of rows) {
        const prev = groups.at(-1);
        if (row.step && row.level === "info" && prev?.steps && prev.rows[0].step?.scope === row.step.scope)
            prev.rows.push(row);
        else if (repeatable(row) && prev?.repeat && prev.rows[0].event.type === row.event.type)
            prev.rows.push(row);
        else groups.push({ steps: Boolean(row.step) && row.level === "info", repeat: repeatable(row), rows: [row] });
    }
    for (const group of groups) if (group.repeat && group.rows.length < 2) group.repeat = false;
    return groups;
}
