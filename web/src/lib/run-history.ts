import type { RunOutput, RunSummary } from "../api";

const LABELS: Record<string, [string, string]> = {
    reconciling: ["待核对", "warning"], archive_failed: ["归档待恢复", "warning"], execution_failed: ["确认失败", "red"],
    awaiting_confirmation: ["待确认", "gold"], active: ["进行中", "processing"], running: ["运行中", "processing"], queued: ["排队中", "blue"],
    succeeded: ["成功", "green"], success: ["成功", "green"], failed: ["失败", "red"], cancelled: ["已取消", "default"],
};
export const runStatusLabel = (status: string) => LABELS[status]?.[0] ?? status;
export const runStatusColor = (status: string) => LABELS[status]?.[1] ?? "default";
/** An ended gateway wait is not evidence the upstream generation failed. */
export function observedRunStatus(run: Pick<RunSummary, "status" | "kind" | "error" | "telaObservation" | "workflowPhase" | "lifecyclePhase">) {
    const live = run.status === "running" || run.status === "queued";
    const stages: Record<string,[string,string]> = {
        waiting_batch:["等待前序批次","blue"], waiting_dispatch:["等待调度","blue"], waiting_resource:["等待资源","blue"], switching_engine:["引擎切换","blue"],
        startup_protection:["等待启动保护期","blue"], starting_engine:["启动引擎","processing"], submitting:["正在提交","processing"],
        accepted:["引擎已接收","processing"], executing:["执行中","processing"], archiving:["归档中","processing"],
        reconciling:["待核对原任务","warning"], archive_failed:["归档待恢复","warning"],
    };
    const phase = run.lifecyclePhase && stages[run.lifecyclePhase];
    // Provider observation has more precise sampling/quiet semantics after acceptance.
    const workflowObserved = run.kind === "workflow" && ["sampling","quiet","executing","pending","accepted"].includes(run.workflowPhase ?? "");
    if (phase && (live || run.status === "failed") && (!workflowObserved || !["accepted","executing"].includes(run.lifecyclePhase ?? "")))
        return {label:phase[0],color:phase[1]};
    const labels: Record<string, string> = { preparing: "准备中", submitting: "等待提交回执", accepted: "引擎已接收", pending: "引擎排队中", quiet: "引擎仍在执行 · 进度未更新", executing: "引擎执行中", sampling: "采样中", checking: "核对原任务", archived: "结果未核实" };
    if (run.kind === "workflow" && run.workflowPhase && (live || (run.status === "failed" && run.workflowPhase === "archived"))) {
        return { label: labels[run.workflowPhase] || runStatusLabel(run.status), color: ["checking","archived"].includes(run.workflowPhase) ? "warning" : runStatusColor(run.status) };
    }
    const observation = run.telaObservation === "checking" ? "后台复查"
        : run.telaObservation === "archived" ? "结果未核实"
        : run.status === "running" && run.kind === "tela:video" && run.error ? "核对中" : undefined;
    return { label: observation ?? runStatusLabel(run.status), color: observation ? "warning" : runStatusColor(run.status) };
}
export const RUN_STATUS_OPTIONS = [
    { value: "", label: "全部状态" },
    ...["active", "queued", "running", "succeeded", "failed", "cancelled", "awaiting_confirmation", "reconciling", "archive_failed", "execution_failed"].map((value) => ({ value, label: runStatusLabel(value) })),
];
export const canClearRunLogs = (run: Pick<RunSummary, "logCount" | "status">) =>
    run.logCount > 0 && ["succeeded", "failed", "cancelled"].includes(run.status);
export const runName = (run: Pick<RunSummary, "model" | "workflow" | "kind">) => run.model || run.workflow || run.kind || "未命名";
export const shortName = (name: string) => name.replace(/^custom\//, "").replace(/\.json$/i, "");

export type TelaPresetName = { title: string; sourceWorkflow: string };
const TELA_PRESET_ID_RE = /^tela-(?:h3|magi2)-preset-/;
const telaTitleOf = (title: string) => title.replace(/\s*·\s*Tela\s*$/, "");
/** Tela preset IDs are opaque hashes (`tela-h3-preset-<hash>`); resolve them to the preset's
 * readable title so task rows and the detail drawer show a name. The raw ID stays reachable
 * through tooltips and through `model` for filtering. */
export function runTitle(run: Pick<RunSummary, "model" | "workflow" | "kind" | "executionRoute">, presets?: Map<string, TelaPresetName>) {
    const route = run.executionRoute;
    if (route) {
        const isPreset = TELA_PRESET_ID_RE.test(route.requestedModel);
        const presetTitle = isPreset ? presets?.get(route.requestedModel)?.title : undefined;
        const readable = telaTitleOf(route.workflowTitle || presetTitle || "");
        const name = isPreset && readable ? readable : route.requestedModel;
        const workflow = route.workflowTitle || route.workflowId;
        return {
            name,
            source: workflow && workflow !== name && !(name === route.workflowId && route.match === "direct") ? workflow : undefined,
            raw: route.workflowId,
            model: route.nativeModel || route.observedModel,
        };
    }
    const preset = presets && typeof run.model === "string" && TELA_PRESET_ID_RE.test(run.model) ? presets.get(run.model) : undefined;
    return {
        name: preset ? telaTitleOf(preset.title) : runName(run),
        source: preset ? preset.sourceWorkflow.startsWith("native/tela/") ? undefined : shortName(preset.sourceWorkflow) : run.workflow && run.workflow !== run.model ? shortName(run.workflow) : undefined,
        raw: run.model ?? undefined,
        model: undefined,
    };
}
export const telaPresetLabel = (presets: Map<string, TelaPresetName> | undefined, id: string) => {
    const preset = presets?.get(id);
    return preset ? telaTitleOf(preset.title) : id;
};

/** Return the archive key only for our engine's /media route. Foreign paths with the same
 * basename (or different signed URLs) are not evidence that two files are the same. */
function localMediaKey(raw: string, origin?: string): string | undefined {
    if (!raw || /[\\\u0000-\u001f\u007f]/.test(raw) || raw.startsWith("//")) return;
    const relative = raw.startsWith("/media/");
    if (!relative && (!origin || !/^https?:\/\//i.test(raw))) return;
    try {
        const url = new URL(raw, origin ?? "https://engine.invalid");
        if (url.username || url.password || (!relative && url.origin !== origin) || !url.pathname.startsWith("/media/")) return;
        return decodeURIComponent(url.pathname.slice(7)) || undefined;
    } catch { return; }
}

/** The server's actionable output list is run-wide. Match each historical reference back to
 * that list, in snapshot order; never navigate to a URL copied directly from a raw record. */
export function outputsForLog(raw: unknown, outputs: RunOutput[], origin?: string): RunOutput[] {
    const byKey = new Map<string, RunOutput>(), byUrl = new Map<string, RunOutput>();
    for (const output of outputs) {
        const key = output.storageKey || localMediaKey(output.url, origin);
        if (key) byKey.set(key, output);
        byUrl.set(output.url, output);
    }
    const matches = new Set<RunOutput>();
    for (const value of Array.isArray(raw) ? raw : [raw]) {
        if (!value || typeof value !== "object") continue;
        const item = value as Record<string, unknown>;
        const explicit = [item.storageKey, item.storage_key].find((key): key is string => typeof key === "string" && key.length > 0);
        const url = typeof item.url === "string" ? item.url : "";
        // A recorded storage key is authoritative even if a stale URL points to a different file.
        let output: RunOutput | undefined;
        if (explicit) output = byKey.get(explicit);
        else if (url) {
            const key = localMediaKey(url, origin);
            const exact = byUrl.get(url);
            output = exact && (!key || !exact.storageKey || exact.storageKey === key) ? exact : key ? byKey.get(key) : undefined;
        }
        if (output) {
            // New logs retain measured pixels even after the archive is removed.
            const width = item.width, height = item.height;
            if ((!output.width || !output.height) && typeof width === "number" && typeof height === "number" &&
                Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width < 100000 && height < 100000)
                matches.add({...output,width,height});
            else matches.add(output);
        }
    }
    return [...matches];
}
