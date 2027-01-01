/** Read-only presentation of the continuation summary saved on a run.
 *  Only allowlisted scalar fields reach this view; no media bytes or paths. */

const modeLabels: Record<string, string> = { video: "视频续接", latent: "潜空间续接", auto: "自动选择" };

/** Consecutive-submission format observed when this task was accepted, shown on every canvas video. */
export function canvasStreamText(value: { consecutive?: boolean; mode?: string } | undefined): string {
    if (!value || !["latent", "video"].includes(String(value.mode))) return "";
    const mode = String(value.mode);
    return `连续提交识别 · ${value.consecutive ? "连续批次" : "单条提交"} → ${mode === "latent" ? "latent 续接" : "video 续接"}`;
}

export function continuationText(value: Record<string, unknown> | undefined): string {
    if (!value || typeof value !== "object") return "";
    const mode = typeof value.resolvedMode === "string" ? value.resolvedMode
        : typeof value.mode === "string" ? value.mode : "";
    const requested = typeof value.requestedMode === "string" ? value.requestedMode : "";
    const parts: string[] = [];
    const prefixFrames = Number(value.prefixFrames);
    if (Number.isFinite(prefixFrames) && prefixFrames > 0) {
        parts.push(`Tela 原生视频续接 · ${modeLabels[mode] || mode || "video"}`);
        if (requested === "auto" && mode) parts.push("（auto 自动选择）");
        parts.push(`${prefixFrames} 帧前缀裁切`);
        const sha = typeof value.sourceSha256 === "string" ? value.sourceSha256 : "";
        if (/^[a-f0-9]{64}$/i.test(sha)) parts.push(`源 SHA ${sha.slice(0, 12)}…`);
        const generated = Number(value.generatedFrames);
        if (Number.isFinite(generated) && generated > 0) parts.push(`生成 ${generated} 帧`);
        return parts.join(" · ");
    }
    parts.push(modeLabels[mode] || mode || "视频续接");
    if (mode) parts.push(`格式 ${mode}`);
    if (requested === "auto" || value.consecutive === true) parts.push("连续提交自动选择");
    const source = typeof value.latentSource === "string" ? value.latentSource
        : typeof value.sourceTaskId === "string" ? value.sourceTaskId : "";
    if (source && /^[a-zA-Z0-9_-]{1,128}$/.test(source)) parts.push(`来源任务 ${source}`);
    return parts.join(" · ");
}
