/**
 * 动态 LoRA（实验性）：按请求传入的 [{name, strength}] 现场补工作流图。
 *
 * 和「控制台 LoRA 链管理」的区别：那里把 LoRA 链持久写进工作流文件；这里只在
 * 本次执行的图副本上补 LoRA——同一个工作流可以为每次请求挂不同的 LoRA，
 * 不需要预置节点，也不会污染磁盘上的工作流。
 *
 * 语义是**追加**：工作流自带的 LoRA 链原样保留，请求里的 LoRA 按顺序接在链尾；
 * 图里没有 LoRA 链时才从模型源开始插入。
 *
 * 放在 workflows/ 而不是 server/：执行器和 server 层都要用，反向依赖会成环。
 */

import { findLoraChain, findNativeLoraNode, setLoraChain, type LoraSlot } from "./lora-chain.js";

export type DynamicLora = { name: string; strength: number };
export type DynamicLoraParse = { loras: DynamicLora[]; warnings: string[] };

/** 一次请求最多挂几个 LoRA：防止一次把显卡打满，也挡住误传的整本模型清单。 */
export const DYNAMIC_LORA_MAX = 12;
export const DYNAMIC_LORA_DEFAULT_STRENGTH = 0.8;
/** 强度上限放宽到 2：真实工作流（双舞蹈卡点）就会开到 1.35。 */
const STRENGTH_MIN = 0;
const STRENGTH_MAX = 2;

/**
 * 解析客户端传来的 LoRA 列表。
 * 兼容 `name` / `lora_name` / `file` 与 `strength` / `strength_model` / `weight` 两组写法，
 * multipart 场景下整个列表也可能是 JSON 字符串。坏项只告警并跳过，不让它拖垮整次生成。
 */
export function parseDynamicLoras(raw: unknown): DynamicLoraParse {
    const warnings: string[] = [];
    if (raw === undefined || raw === null || raw === "") return { loras: [], warnings };

    let input = raw;
    if (typeof input === "string") {
        const text = input.trim();
        if (!text) return { loras: [], warnings };
        try {
            input = JSON.parse(text);
        } catch {
            warnings.push("动态 LoRA 列表不是合法 JSON，已忽略");
            return { loras: [], warnings };
        }
    }
    if (!Array.isArray(input)) {
        if (input && typeof input === "object" && Array.isArray((input as Record<string, unknown>).loras)) {
            input = (input as Record<string, unknown>).loras as unknown[];
        } else {
            warnings.push("动态 LoRA 必须是数组，已忽略");
            return { loras: [], warnings };
        }
    }

    const loras: DynamicLora[] = [];
    for (const [index, item] of (input as unknown[]).entries()) {
        if (loras.length >= DYNAMIC_LORA_MAX) {
            warnings.push(`动态 LoRA 最多 ${DYNAMIC_LORA_MAX} 个，其余已忽略`);
            break;
        }
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            warnings.push(`第 ${index + 1} 项不是对象，已忽略`);
            continue;
        }
        const row = item as Record<string, unknown>;
        const name = String(row.name ?? row.lora_name ?? row.file ?? row.lora ?? "").trim();
        if (!name || name.length > 256 || /[\r\n\0]/.test(name)) {
            warnings.push(`第 ${index + 1} 项 LoRA 名称无效，已忽略`);
            continue;
        }
        const rawStrength = row.strength ?? row.strength_model ?? row.weight;
        let strength = typeof rawStrength === "number" ? rawStrength : Number(rawStrength);
        if (rawStrength === undefined || rawStrength === null || rawStrength === "" || !Number.isFinite(strength)) {
            strength = DYNAMIC_LORA_DEFAULT_STRENGTH;
            warnings.push(`第 ${index + 1} 项强度无效，按 ${DYNAMIC_LORA_DEFAULT_STRENGTH} 处理`);
        } else if (strength < STRENGTH_MIN || strength > STRENGTH_MAX) {
            const clamped = Math.min(STRENGTH_MAX, Math.max(STRENGTH_MIN, strength));
            warnings.push(`第 ${index + 1} 项强度 ${strength} 超出 ${STRENGTH_MIN}~${STRENGTH_MAX}，按 ${clamped} 处理`);
            strength = clamped;
        }
        loras.push({ name, strength });
    }
    return { loras, warnings };
}

type WfNode = { class_type?: string; inputs?: Record<string, unknown> };

function isLink(value: unknown): value is [string, number] {
    return Array.isArray(value) && typeof value[0] === "string";
}

/** 现成 LoRA 链的节点集合，以及链末端（不再被别的 LoRA 当作 model 上游的节点）。 */
function existingChain(graph: Record<string, unknown>): { ids: Set<string>; ends: string[] } {
    const ids = new Set(findLoraChain(graph as never).map((slot) => slot.id));
    const ends = [...ids].filter((id) => ![...ids].some((other) => {
        const model = (graph[other] as WfNode | undefined)?.inputs?.model;
        return isLink(model) && model[0] === id;
    }));
    return { ids, ends };
}

/** 选一个不与图里已有节点冲突的 id 前缀。 */
function uniquePrefix(graph: Record<string, unknown>, base: string): string {
    const keys = Object.keys(graph);
    let prefix = base;
    while (keys.some((key) => key.startsWith(prefix))) prefix = `_${prefix}`;
    return prefix;
}

export type DynamicLoraApply = {
    workflow: Record<string, unknown>;
    applied: DynamicLora[];
    nodeIds: string[];
    /** 追加到已有 LoRA 链的末端；空数组表示原本没有 LoRA，改从模型源插入。 */
    appendedTo: string[];
    /** 被保留下来的原有 LoRA 节点 id。 */
    existingLoraIds: string[];
};

/**
 * 在本次运行的图副本上**追加** LoRA：工作流自带的 LoRA 链原样保留，
 * 请求的 LoRA 按顺序接在链尾；没有现成链时才从模型源开始插入。
 * 不修改入参，不写磁盘。
 */
export function applyDynamicLoras(graph: Record<string, unknown>, loras: DynamicLora[]): DynamicLoraApply {
    if (!loras.length) return { workflow: graph, applied: [], nodeIds: [], appendedTo: [], existingLoraIds: [] };

    // 内置槽位模式（南风等整链节点）：追加进节点自己的 LoRA1~LoRA8，不插 LoraLoader 节点。
    const native = findNativeLoraNode(graph as never);
    if (native) {
        const existing = findLoraChain(graph as never);
        const room = Math.max(0, native.slots.length - existing.length);
        const extra = loras.slice(0, room);
        if (!extra.length) return { workflow: graph, applied: [], nodeIds: [], appendedTo: [], existingLoraIds: [...new Set(existing.map((slot) => slot.id))] };
        const workflow = setLoraChain(graph as never, [...existing, ...extra] as LoraSlot[]) as Record<string, unknown>;
        return { workflow, applied: extra, nodeIds: [], appendedTo: [native.id], existingLoraIds: [...new Set(existing.map((slot) => slot.id))] };
    }

    const prefix = uniquePrefix(graph, "dyn_lora_");
    const { ids: existingIds, ends } = existingChain(graph);
    const existingLoraIds = [...existingIds];

    // 没有现成 LoRA 链：复用控制台那套，从模型源插到下游。
    if (!ends.length) {
        const workflow = setLoraChain(graph as never, loras as LoraSlot[], prefix) as Record<string, unknown>;
        return { workflow, applied: loras, nodeIds: appendedIds(workflow, prefix), appendedTo: [], existingLoraIds };
    }

    // 已有链：每个链末端各接一条新链，并把原下游改接到新链末端。原 LoRA 节点一个都不删。
    const workflow: Record<string, unknown> = JSON.parse(JSON.stringify(graph));
    const nodeIds: string[] = [];
    ends.forEach((end, branch) => {
        const consumers: Array<{ id: string; input: string }> = [];
        for (const [id, node] of Object.entries(workflow)) {
            if (existingIds.has(id)) continue;
            for (const [input, value] of Object.entries((node as WfNode | null)?.inputs ?? {})) {
                if (isLink(value) && value[0] === end) consumers.push({ id, input });
            }
        }
        let tail: [string, number] = [end, 0];
        loras.forEach((slot, index) => {
            const base = ends.length === 1 ? `${prefix}${index + 1}` : `${prefix}b${branch + 1}_${index + 1}`;
            const id = base;
            workflow[id] = {
                class_type: "LoraLoaderModelOnly",
                inputs: { model: tail, lora_name: slot.name, strength_model: slot.strength },
                _meta: { title: `动态 LoRA ${index + 1}` },
            };
            nodeIds.push(id);
            tail = [id, 0];
        });
        for (const consumer of consumers) {
            const inputs = (workflow[consumer.id] as WfNode | undefined)?.inputs;
            if (inputs) inputs[consumer.input] = tail;
        }
    });
    nodeIds.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return { workflow, applied: loras, nodeIds, appendedTo: ends, existingLoraIds };
}

function appendedIds(workflow: Record<string, unknown>, prefix: string): string[] {
    return Object.keys(workflow)
        .filter((id) => id.startsWith(prefix))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}
