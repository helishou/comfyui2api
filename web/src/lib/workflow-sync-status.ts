import type { SyncCheckRow } from "../api";

export const syncStatusMeta: Record<SyncCheckRow["state"], { color: string; label: string }> = {
    changed: { color: "orange", label: "原文件已改动" },
    current: { color: "green", label: "原文件未改动" },
    missing: { color: "red", label: "原文件未找到" },
    unavailable: { color: "red", label: "原文件无法读取" },
    no_source: { color: "default", label: "无可用原文件关联" },
    workflow_error: { color: "red", label: "库内工作流读取失败" },
    ignored: { color: "default", label: "已忽略" },
};
