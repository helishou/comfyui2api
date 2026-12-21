import type { RunSummary } from "../api";

const LABELS: Record<string, [string, string]> = {
    awaiting_confirmation: ["待确认", "gold"], active: ["进行中", "processing"], running: ["运行中", "processing"], queued: ["排队中", "blue"],
    succeeded: ["成功", "green"], success: ["成功", "green"], failed: ["失败", "red"], cancelled: ["已取消", "default"],
};
export const runStatusLabel = (status: string) => LABELS[status]?.[0] ?? status;
export const runStatusColor = (status: string) => LABELS[status]?.[1] ?? "default";
export const RUN_STATUS_OPTIONS = [
    { value: "", label: "全部状态" },
    ...["active", "queued", "running", "succeeded", "failed", "cancelled", "awaiting_confirmation"].map((value) => ({ value, label: runStatusLabel(value) })),
];
export const canClearRunLogs = (run: Pick<RunSummary, "logCount" | "status">) =>
    run.logCount > 0 && ["succeeded", "failed", "cancelled"].includes(run.status);
export const runName = (run: Pick<RunSummary, "model" | "workflow" | "kind">) => run.model || run.workflow || run.kind || "未命名";
export const shortName = (name: string) => name.replace(/^custom\//, "").replace(/\.json$/i, "");

/** Archived logs can contain old or incomplete media shapes. Only display their matching,
 * normalized run outputs; raw archived records remain untouched in the JSON export. */
export function outputsForLog(raw: unknown, outputs: import("../api").RunOutput[]) {
    if (!Array.isArray(raw)) return [];
    const keys = new Set<string>(), urls = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        for (const key of [item.storageKey, item.storage_key]) if (typeof key === "string") keys.add(key);
        if (typeof item.url === "string") urls.add(item.url);
    }
    return outputs.filter((output) => (output.storageKey && keys.has(output.storageKey)) || urls.has(output.url));
}
