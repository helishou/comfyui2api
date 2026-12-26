import type { ExecutionRoute, GenerationLog, InputMedia, InputScenario, OmniPreview, RunDetail } from "../api";

export const emptyMedia: InputMedia = { images: 0, videos: 0, audios: 0, firstFrame: 0, lastFrame: 0 };
export const mediaLabels = { images: "参考图", videos: "视频", audios: "音频", firstFrame: "首帧", lastFrame: "尾帧" };
export const mediaKeys = Object.keys(mediaLabels) as (keyof InputMedia)[];
export function validMedia(m: InputMedia | undefined): m is InputMedia {
    return !!m && mediaKeys.every(k => Number.isSafeInteger(m[k]) && m[k] >= 0) && m.firstFrame <= 1 && m.lastFrame <= 1;
}
export function mediaScenario(m: InputMedia): InputScenario {
    const count = mediaKeys.reduce((n, k) => n + m[k], 0);
    return count === 0 ? "text" : count === 1 ? "single" : "multi";
}
export function mediaText(m: InputMedia): string {
    return mediaKeys.filter(k => m[k] > 0).map(k => k === "firstFrame" || k === "lastFrame" ? mediaLabels[k] : `${mediaLabels[k]} ${m[k]}`).join(" · ") || "纯文本（无输入素材）";
}
export const matchLabels: Record<ExecutionRoute["match"], string> = { llm: "大模型分析", direct: "直接指定", scene: "场景路由", literal: "字面命中（旧规则）", soft: "弱命中（旧规则）", rule: "模型规则", default: "场景默认" };
export const confidenceLabels: Record<NonNullable<ExecutionRoute["confidence"]>, string> = { high: "高", medium: "中", low: "低" };
export const scenarioLabels = { text: "纯文本", single: "单参考", multi: "多参考" };
type Ref = NonNullable<GenerationLog["references"]>[number];
// Use the task submission or a single identified log for this run; do not sum attempts or selected history tabs.
function evidence(detail: Pick<RunDetail, "logs" | "logId" | "submittedReferences">): Ref[] {
    const exact = detail.logs.find(l => l.id === detail.logId) ?? (detail.logs.length === 1 ? detail.logs[0] : undefined);
    const groups = [detail.submittedReferences, exact?.references].filter(Array.isArray) as Ref[][];
    return groups.map(group => group.filter(r => r && typeof r === "object")).sort((a,b) => b.length - a.length)[0] ?? [];
}
export function routeInputs(route: ExecutionRoute, detail: Pick<RunDetail, "logs" | "logId" | "submittedReferences">) {
    const refs = evidence(detail);
    const recorded = Number.isSafeInteger(route.referenceCount) && route.referenceCount >= 0;
    const allImages = (items: Ref[]) => items.every(r => r.type === "image" || (!r.type && /\.(?:png|jpe?g|webp|gif|avif|bmp)(?:$|[?#])/i.test(r.file || r.url || r.name || "")));
    const archive = refs.length ? (allImages(refs) ? `提交记录有 ${refs.length} 张输入图` : `提交记录有 ${refs.length} 项输入素材`) : "";
    if (validMedia(route.inputMedia)) {
        const m = route.inputMedia;
        const total = mediaKeys.reduce((n,k) => n + m[k], 0);
        if (total < refs.length) return archive + "；与路由回执不一致";
        return mediaText(m);
    }
    if (recorded && route.referenceCount === 0 && refs.length) return archive + "；与旧路由计数不一致";
    if (recorded && refs.length > route.referenceCount) return archive + "；与旧路由计数不一致";
    if (recorded && route.referenceCount > 0) return `旧路由计数 ${route.referenceCount}（未区分素材类型）`;
    if (archive) return archive + "；未记录选路时的素材分类";
    return recorded ? "旧路由计数 0（未记录素材明细）" : "未记录输入素材";
}
export function previewEvidence(r: OmniPreview) {
    if (r.workflow && r.match !== "llm" && r.match !== "default") return { success: false, legacy: true, label: "旧版网关结果：未核实大模型选路" };
    if (!r.workflow) return { success: false, legacy: false, label: "未选择工作流" };
    // 低置信度回退场景默认是正常结果：即使大模型返回的名没对上也不影响已确定的默认流。
    if (r.match === "default") return { success: true, legacy: false, label: "置信度不足 · 走场景默认" };
    if (r.llm.error) return { success: false, legacy: false, label: "未选择工作流" };
    return { success: true, legacy: false, label: "大模型选择" };
}
