/**
 * 「最近产物」封面：从生成日志里给一个模型/工作流找出最近一张可展示的产物。
 *
 * 与画布同一判定：按 模型名 或 它绑定的工作流 匹配日志；视频模型优先取视频，其它优先取图。
 * 只做纯计算，URL 拼装交给调用方（要带 token），这样能直接单测。
 */

export type Cover = { url: string; kind: "image" | "video" };

export type LogLike = {
    model?: string | null;
    workflow?: string | null;
    outputs?: Array<{ url?: string; mimeType?: string; type?: string }> | null;
    previewOutputs?: LogLike["outputs"];
    createdAt?: string;
};

export type ModelLike = {
    name: string;
    alias?: string;
    workflows?: string[];
    capability?: string;
    capability_resolved?: string;
};

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif|bmp)(\?|#|$)/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i;

export function readCover(output: { url?: string; mimeType?: string; type?: string } | null | undefined): Cover | null {
    const url = String(output?.url ?? "");
    if (!url) return null;
    const type = String(output?.mimeType ?? output?.type ?? "").toLowerCase();
    if (type.startsWith("video") || VIDEO_EXT.test(url)) return { url, kind: "video" };
    if (type.startsWith("image") || IMAGE_EXT.test(url)) return { url, kind: "image" };
    return null;
}

/** 日志是否属于这个模型（名字/别名/绑定的工作流任一命中）。 */
export function logMatchesModel(log: LogLike, model: ModelLike): boolean {
    const names = new Set([model.name, model.alias ?? "", ...(model.workflows ?? [])].filter(Boolean));
    const candidates = [String(log.model ?? ""), String(log.workflow ?? "")];
    for (const candidate of candidates) {
        if (!candidate) continue;
        if (names.has(candidate)) return true;
        // 日志里可能带 `channel::model` 前缀或 `custom/xxx.json` 全名，按末段再比一次
        const tail = candidate.includes("::") ? candidate.split("::").pop() ?? "" : candidate;
        if (names.has(tail)) return true;
        const base = tail.split("/").pop() ?? tail;
        // 画布里的工作流名有时带 .json、模型名不带（反之亦然），两种形态都比一次
        const stem = base.replace(/\.json$/i, "");
        if (names.has(base) || names.has(stem) || names.has(`custom/${base}`) || names.has(`custom/${base}`.replace(/\.json$/i, ""))) return true;
    }
    return false;
}

/** 最近一张产物封面；没有则 null。 */
export function findModelCover(logs: LogLike[], model: ModelLike): Cover | null {
    const wanted = (model.capability_resolved ?? model.capability ?? "") === "video" ? "video" : "image";
    let fallback: Cover | null = null;
    for (const log of logs) {
        if (!logMatchesModel(log, model)) continue;
        const covers = (log.previewOutputs ?? log.outputs ?? []).map((output) => readCover(output)).filter((cover): cover is Cover => Boolean(cover));
        if (!covers.length) continue;
        const preferred = covers.find((cover) => cover.kind === wanted);
        if (preferred) return preferred;
        if (!fallback) fallback = covers[0];
    }
    return fallback;
}
