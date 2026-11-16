import type { WorkflowField } from "../contracts.js";

/**
 * 「补齐标准字段」：工作流只暴露了 Image 一个字段时，从 API 格式图里找**本来就能改、只是没露出来**的输入，
 * 生成字段并绑定标准角色。
 *
 * 纪律：
 * - 只挑字面量输入（不是连线），否则填了也注入不进去；
 * - 正/负面提示词靠 KSampler 的 `positive`/`negative` 连线区分，不靠节点名猜；
 * - 已经在字段里的 (node,input) 不重复加；同一角色只出一个字段；
 * - 拿不准就不加（宁缺毋滥，别往图里塞奇怪的参数）。
 */

export type ApiNode = { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
export type ApiGraph = Record<string, ApiNode>;

export type SuggestedField = {
    role: string;
    node: string;
    input: string;
    type: WorkflowField["type"];
    name: string;
    reason: string;
    confidence: number;
};

const TEXT_CLASS = /clip.?text.?encode|text.?encode|grounded.?encode|prompt.?enhancer|^string$|primitive.?string|^text$|CLIPTextEncodeSDXL/i;
const NEGATIVE_HINT = /negative|负面|反向|neg/i;
const LATENT_CLASS = /empty.*latent|emptysd|emptylatent/i;
const RESIZE_CLASS = /image.?resize|image.?scale|latent.?upscale|upscaler/i;
const SAMPLER_CLASS = /ksampler|sampler.?custom|samplercustom/i;
const VIDEO_COMBINE = /videocombine|savevideo|saveanimatedwebp/i;

function isLink(value: unknown): boolean {
    return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number";
}

function literalNumber(node: ApiNode, input: string): number | null {
    const value = node.inputs?.[input];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function literalText(node: ApiNode, input: string): string | null {
    const value = node.inputs?.[input];
    return typeof value === "string" ? value : null;
}

/** 采样器里的 positive/negative 连到哪个文本节点。 */
function samplerTextTargets(graph: ApiGraph) {
    const positive = new Set<string>();
    const negative = new Set<string>();
    for (const node of Object.values(graph)) {
        if (!SAMPLER_CLASS.test(node.class_type ?? "")) continue;
        for (const [key, value] of Object.entries(node.inputs ?? {})) {
            if (!isLink(value)) continue;
            const target = String((value as [string, number])[0]);
            if (NEGATIVE_HINT.test(key)) negative.add(target);
            else if (/positive|conditioning/i.test(key)) positive.add(target);
        }
    }
    return { positive, negative };
}

/** 分辨率/尺寸选择节点：值形如 "1:1 (Square)" 或 "1920x1080 (16:9)"。 */
const RESOLUTION_CLASS = /ResolutionSelector|ResolutionSelect|ImageSize|Resolution|AspectRatioSelector/i;
const RATIO_VALUE = /^\s*(\d{1,2}\s*:\s*\d{1,2}|\d{3,5}\s*[x×]\s*\d{3,5})/i;

const ROLE_LABELS: Record<string, string> = {
    prompt: "提示词",
    negative_prompt: "负面提示词",
    width: "宽度",
    height: "高度",
    seed: "随机种子",
    steps: "步数",
    cfg: "CFG",
    fps: "帧率",
    frames: "帧数",
    size_option: "尺寸",
};

export function suggestStandardFields(graph: ApiGraph, fields: WorkflowField[]): SuggestedField[] {
    const used = new Set(fields.map((field) => `${field.node}|${field.input}`));
    const bound = new Set(fields.map((field) => field.role).filter(Boolean) as string[]);
    const out: SuggestedField[] = [];
    const add = (item: SuggestedField) => {
        if (bound.has(item.role)) return;
        if (used.has(`${item.node}|${item.input}`)) return;
        if (out.some((existing) => existing.role === item.role)) return;
        used.add(`${item.node}|${item.input}`);
        out.push(item);
    };

    const { positive, negative } = samplerTextTargets(graph);

    // 1) 提示词：优先采样器 positive 连到的文本节点
    const textCandidates = Object.entries(graph)
        .filter(([, node]) => TEXT_CLASS.test(node.class_type ?? ""))
        .flatMap(([id, node]) =>
            Object.keys(node.inputs ?? {})
                .filter((input) => literalText(node, input) !== null && /^(prompt|text|text_g|text_l|value|system_prompt)$/i.test(input))
                .map((input) => ({ id, node, input })),
        );
    const positiveHit = textCandidates.find((item) => positive.has(item.id));
    if (positiveHit) {
        add({
            role: "prompt",
            node: positiveHit.id,
            input: positiveHit.input,
            type: "text",
            name: ROLE_LABELS.prompt,
            reason: `采样器 positive 连到 ${positiveHit.node.class_type}`,
            confidence: 0.9,
        });
    } else if (textCandidates.length) {
        const first = textCandidates[0];
        add({
            role: "prompt",
            node: first.id,
            input: first.input,
            type: "text",
            name: ROLE_LABELS.prompt,
            reason: `${first.node.class_type} 的 ${first.input} 是文本输入`,
            confidence: 0.65,
        });
    }
    const negativeHit = textCandidates.find((item) => negative.has(item.id) && !positive.has(item.id));
    if (negativeHit) {
        add({
            role: "negative_prompt",
            node: negativeHit.id,
            input: negativeHit.input,
            type: "text",
            name: ROLE_LABELS.negative_prompt,
            reason: `采样器 negative 连到 ${negativeHit.node.class_type}`,
            confidence: 0.9,
        });
    }

    // 2) 宽高：生成侧的 latent 优先（resize 的宽高往往是后处理，不是出图尺寸）
    const latent = Object.entries(graph).find(([, node]) => LATENT_CLASS.test(node.class_type ?? "")
        && literalNumber(node, "width") !== null && literalNumber(node, "height") !== null);
    const resize = Object.entries(graph).find(([, node]) => RESIZE_CLASS.test(node.class_type ?? "")
        && literalNumber(node, "width") !== null && literalNumber(node, "height") !== null);
    const sizeSource = latent ?? resize;
    if (sizeSource) {
        const [id, node] = sizeSource;
        const isLatent = LATENT_CLASS.test(node.class_type ?? "");
        for (const [role, input] of [["width", "width"], ["height", "height"]] as const) {
            add({
                role,
                node: id,
                input,
                type: "number",
                name: ROLE_LABELS[role],
                reason: `${node.class_type} 的 ${input}${isLatent ? "（出图尺寸）" : "（后处理缩放）"}`,
                confidence: isLatent ? 0.9 : 0.6,
            });
        }
    }

    // 3) 采样参数：seed / steps / cfg
    const sampler = Object.entries(graph).find(([, node]) => SAMPLER_CLASS.test(node.class_type ?? ""));
    if (sampler) {
        const [id, node] = sampler;
        const seedKey = literalNumber(node, "seed") !== null ? "seed" : literalNumber(node, "noise_seed") !== null ? "noise_seed" : null;
        if (seedKey) {
            add({ role: "seed", node: id, input: seedKey, type: "number", name: ROLE_LABELS.seed, reason: `${node.class_type}.${seedKey}`, confidence: 0.85 });
        }
        if (literalNumber(node, "steps") !== null) {
            add({ role: "steps", node: id, input: "steps", type: "number", name: ROLE_LABELS.steps, reason: `${node.class_type}.steps`, confidence: 0.85 });
        }
        if (literalNumber(node, "cfg") !== null) {
            add({ role: "cfg", node: id, input: "cfg", type: "number", name: ROLE_LABELS.cfg, reason: `${node.class_type}.cfg`, confidence: 0.85 });
        }
    }

    // 3.5) 尺寸下拉（ResolutionSelector 这类）：值形如 "1:1 (Square)" / "1920x1080 (16:9)"
    const resolutionNode = Object.entries(graph).find(([, node]) => RESOLUTION_CLASS.test(node.class_type ?? "")
        && Object.values(node.inputs ?? {}).some((value) => typeof value === "string" && RATIO_VALUE.test(value)));
    if (resolutionNode) {
        const [nodeId, node] = resolutionNode;
        const input = Object.entries(node.inputs ?? {}).find(([, value]) => typeof value === "string" && RATIO_VALUE.test(String(value)))?.[0];
        if (input) {
            add({ role: "size_option", node: nodeId, input, type: "dropdown", name: ROLE_LABELS.size_option, reason: `${node.class_type}.${input}`, confidence: 0.8 });
        }
    }

    // 4) 视频帧率：只在合成/保存节点上找，避免把后处理参数当出图参数
    const combine = Object.entries(graph).find(([, node]) => VIDEO_COMBINE.test(node.class_type ?? "")
        && literalNumber(node, "frame_rate") !== null);
    if (combine) {
        const [id, node] = combine;
        add({ role: "fps", node: id, input: "frame_rate", type: "number", name: ROLE_LABELS.fps, reason: `${node.class_type}.frame_rate`, confidence: 0.6 });
    }

    return out;
}

/** 生成字段 id：`std_prompt` 这种稳定可读的名字，冲突时加序号。 */
export function fieldIdFor(role: string, existing: WorkflowField[]): string {
    const taken = new Set(existing.map((field) => field.id));
    const base = `std_${role}`;
    if (!taken.has(base)) return base;
    let index = 2;
    while (taken.has(`${base}_${index}`)) index += 1;
    return `${base}_${index}`;
}
