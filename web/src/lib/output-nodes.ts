/**
 * 输出节点 / 预览节点的默认值推导（与画布同一套判定）。
 *
 * 为什么要有这层：一张图常有好几个输出节点（多个 PreviewImage + 一个 SaveImage），
 * 「没配置」时如果不过滤，引擎会把所有预览都当产物，"跑一次"的产物集合就和画布对不上。
 * 画布的规则是：从未配置 → 默认勾「链路末端」那一个；用户清空过（存了 []）→ 保持空。
 * 预览节点同理：只有**恰好一个**逐帧预览桥时才自动采用，多个则不猜（归属有歧义）。
 *
 * 纯函数、只吃 API 格式图（`id → {class_type, inputs, _meta}`），便于单测。
 */

export type ApiGraph = Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>;
export type OutputCandidate = { nodeId: string; classType: string; label: string };

const OUTPUT_HINTS = /Save|Preview|VideoCombine|VHS_Video|ImageSave|Export/i;
const PREVIEW_HINTS = /Preview|Save|VideoCombine|VHS_Video|ImageSave|Export/i;
const KJ_BRIDGE_HINTS = /ModelPreviewOverride|PreviewBridge|KJPreview|PreviewOverride|PreviewImageKJ/i;

/** 连线来源节点：API 格式里就是 `[nodeId, slot]`。 */
function linkSource(value: unknown): string {
    return Array.isArray(value) && typeof value[0] === "string" ? value[0] : "";
}

/** 这个节点有没有下游（被别的节点当成输入）。 */
function hasDownstream(graph: ApiGraph): Set<string> {
    const used = new Set<string>();
    for (const node of Object.values(graph)) {
        for (const value of Object.values(node.inputs ?? {})) {
            const source = linkSource(value);
            if (source) used.add(source);
        }
    }
    return used;
}

export function outputCandidates(graph: ApiGraph): OutputCandidate[] {
    return Object.entries(graph)
        .map(([nodeId, node]) => ({
            nodeId,
            classType: String(node?.class_type ?? ""),
            label: String(node?._meta?.title ?? node?.class_type ?? nodeId),
        }))
        .filter((item) => OUTPUT_HINTS.test(item.classType) || OUTPUT_HINTS.test(item.label));
}

/** 每个节点到根的最长路径长度，用来判「链路末端」。 */
function outputDepths(graph: ApiGraph): Map<string, number> {
    const depths = new Map<string, number>();
    const visiting = new Set<string>();
    const depthOf = (nodeId: string): number => {
        if (depths.has(nodeId)) return depths.get(nodeId) ?? 0;
        if (visiting.has(nodeId)) return 0; // 环保护
        visiting.add(nodeId);
        let best = 0;
        for (const value of Object.values(graph[nodeId]?.inputs ?? {})) {
            const source = linkSource(value);
            if (source && graph[source]) best = Math.max(best, depthOf(source) + 1);
        }
        visiting.delete(nodeId);
        depths.set(nodeId, best);
        return best;
    };
    for (const nodeId of Object.keys(graph)) depthOf(nodeId);
    return depths;
}

function compareNodeId(left: string, right: string): number {
    const a = Number(left);
    const b = Number(right);
    if (Number.isFinite(a) && Number.isFinite(b)) return a - b;
    return left.localeCompare(right);
}

/** 链路末端（深度最大）的输出节点；同深度时取编号大的那个。 */
export function lastOutputNodeId(graph: ApiGraph): string {
    const candidates = outputCandidates(graph);
    if (!candidates.length) return "";
    const depths = outputDepths(graph);
    return [...candidates].sort(
        (left, right) => (depths.get(right.nodeId) ?? 0) - (depths.get(left.nodeId) ?? 0) || compareNodeId(right.nodeId, left.nodeId),
    )[0].nodeId;
}

/** 过滤掉图里已经不存在、或者根本不是输出节点的选择。 */
export function normalizeOutputNodeSelection(value: string[], graph: ApiGraph): string[] {
    const available = new Set(outputCandidates(graph).map((item) => item.nodeId));
    return value.filter((nodeId) => available.has(nodeId));
}

/**
 * 选择器要显示的勾选值：
 *  - 用户确实动过（touched）或已有有效选择 → 用他的；
 *  - 从未配置 → 默认勾链路末端那一个。
 */
export function pickerOutputNodeSelection(value: string[], graph: ApiGraph, touched = false): string[] {
    const normalized = normalizeOutputNodeSelection(value, graph);
    if (touched || normalized.length) return normalized;
    const last = lastOutputNodeId(graph);
    return last ? [last] : [];
}

/** 会发 `kj_preview_override` 的逐帧预览桥。 */
export function isStepPreviewBridge(classType: string, label = ""): boolean {
    return KJ_BRIDGE_HINTS.test(classType) || KJ_BRIDGE_HINTS.test(label);
}

export function previewNodeCandidates(graph: ApiGraph): OutputCandidate[] {
    return Object.entries(graph)
        .map(([nodeId, node]) => ({
            nodeId,
            classType: String(node?.class_type ?? ""),
            label: String(node?._meta?.title ?? node?.class_type ?? nodeId),
        }))
        .filter((item) => PREVIEW_HINTS.test(item.classType) || PREVIEW_HINTS.test(item.label));
}

/** 只在流里恰好有一个逐帧预览桥时自动选中；多个不猜。 */
export function preferredPreviewNodeId(graph: ApiGraph): string {
    const bridges = previewNodeCandidates(graph).filter((item) => isStepPreviewBridge(item.classType, item.label));
    return bridges.length === 1 ? bridges[0].nodeId : "";
}

/**
 * 详情载入时的配置归一化：把「从未配置」补成画布的默认值。
 * 返回需要落盘（PUT config）时的补丁；已经是显式配置的（含空数组/空串）不动。
 */
export function derivedConfigDefaults(
    config: { outputNodes?: string[]; previewNodeId?: string },
    graph: ApiGraph,
): { outputNodes?: string[]; previewNodeId?: string; persistPreview: boolean } {
    const patch: { outputNodes?: string[]; previewNodeId?: string; persistPreview: boolean } = { persistPreview: false };
    if (config.outputNodes === undefined) {
        const last = lastOutputNodeId(graph);
        patch.outputNodes = last ? [last] : [];
    } else {
        const normalized = normalizeOutputNodeSelection(config.outputNodes, graph);
        if (normalized.length !== config.outputNodes.length) patch.outputNodes = normalized;
    }
    if (config.previewNodeId === undefined) {
        const preferred = preferredPreviewNodeId(graph);
        if (preferred) {
            patch.previewNodeId = preferred;
            patch.persistPreview = true;
        }
    }
    return patch;
}
