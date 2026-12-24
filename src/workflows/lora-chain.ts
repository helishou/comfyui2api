/**
 * 工作流 LoRA 链管理（引擎控制台节点图用）。
 *
 * API 格式工作流里 LoRA 是 `LoraLoaderModelOnly` 节点串在模型链上：
 *   模型源(UNETLoader/...) → LoraLoaderModelOnly → LoraLoaderModelOnly → ... → 下游(attention/sampler)
 *
 * 这里提供：
 *  - listLoras：从 ComfyUI 拿可用 lora 文件名
 *  - findLoraChain：读出当前图的 LoRA 槽位（顺序 + 文件 + 权重）
 *  - setLoraChain：按给定槽位重建 LoRA 链（增/删/改权重都走它）
 *
 * 设计要点：不硬编码节点 id。找到模型源（现有 LoRA 链的上游，或 UNETLoader 的下游消费者），
 * 把新链接在它和原下游之间，保证任意工作流都能用。
 */

type ApiGraph = Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>;
export type LoraSlot = { name: string; strength: number };

const LORA_TYPES = new Set(["LoraLoaderModelOnly", "LoraLoader"]);
const MODEL_SOURCES = new Set(["UNETLoader", "CheckpointLoaderSimple", "CheckpointLoader", "DiffusionModelLoader"]);

/** 内置 LoRA 槽位：像 NanFengH3MultiReferenceGeneratorV17 这种「一个节点包整条生成链」的，
 * 模型加载和 LoRA 都在节点内部，顶层图里没有 UNETLoader / CheckpointLoader。 */
type NativeLoraSlot = { index: number; file: string; strength: string; enabled: string };
function nativeLoraSlots(inputs: Record<string, unknown> | undefined): NativeLoraSlot[] {
    if (!inputs) return [];
    const slots: NativeLoraSlot[] = [];
    for (const key of Object.keys(inputs)) {
        const match = /^LoRA(\d+)$/.exec(key);
        if (match) slots.push({ index: Number(match[1]), file: key, strength: `${key}强度`, enabled: `${key}启用` });
    }
    return slots.sort((a, b) => a.index - b.index);
}

export function findNativeLoraNode(graph: ApiGraph): { id: string; slots: NativeLoraSlot[] } | null {
    for (const [id, node] of Object.entries(graph)) {
        const slots = nativeLoraSlots(node?.inputs);
        if (slots.length) return { id, slots };
    }
    return null;
}

/** 节点内置槽位里的「空」占位：未选时是 '未选择'（或空串）。 */
function isEmptyLoraValue(value: unknown): boolean {
    const text = String(value ?? "").trim();
    return !text || text.startsWith("未选择");
}

function isLink(value: unknown): value is [string, number] {
    return Array.isArray(value) && typeof value[0] === "string";
}

/** 从 ComfyUI 的 object_info 拿 LoraLoaderModelOnly 可选文件。失败返回空数组。 */
export async function listLoras(comfyUrl: string, timeoutMs = 8000): Promise<string[]> {
    try {
        const base = String(comfyUrl || "").replace(/\/+$/, "");
        const response = await fetch(`${base}/object_info/LoraLoaderModelOnly`, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) return [];
        const info = await response.json() as Record<string, { input?: { required?: { lora_name?: unknown } } }>;
        const field = info?.LoraLoaderModelOnly?.input?.required?.lora_name;
        const options = Array.isArray(field) && Array.isArray(field[0]) ? field[0] : [];
        return options.map(String).filter(Boolean);
    } catch {
        return [];
    }
}

/** 读出图里的 LoRA 槽位，按模型链顺序。 */
export function findLoraChain(graph: ApiGraph): Array<{ id: string; name: string; strength: number }> {
    // 内置槽位模式（南风等整链节点）：直接读节点输入，不走 LoraLoader 链。
    const native = findNativeLoraNode(graph);
    if (native) {
        const inputs = graph[native.id]?.inputs ?? {};
        const slots: Array<{ id: string; name: string; strength: number }> = [];
        for (const slot of native.slots) {
            const name = String(inputs[slot.file] ?? "");
            if (isEmptyLoraValue(name)) continue;
            const strength = Number(inputs[slot.strength]);
            slots.push({ id: native.id, name, strength: Number.isFinite(strength) ? strength : 1 });
        }
        return slots;
    }
    const slots: Array<{ id: string; name: string; strength: number; depth: number }> = [];
    for (const [id, node] of Object.entries(graph)) {
        if (!LORA_TYPES.has(String(node?.class_type))) continue;
        const name = String(node.inputs?.lora_name ?? "");
        if (!name) continue;
        // 判断在链上的位置：顺着 model 输入往上游数深度
        let depth = 0;
        let ref = node.inputs?.model;
        const seen = new Set<string>([id]);
        while (isLink(ref) && LORA_TYPES.has(String(graph[ref[0]]?.class_type)) && !seen.has(ref[0])) {
            seen.add(ref[0]);
            depth += 1;
            ref = graph[ref[0]]?.inputs?.model;
        }
        slots.push({ id, name, strength: Number(node.inputs?.strength_model ?? 1), depth });
    }
    slots.sort((a, b) => a.depth - b.depth);
    return slots.map(({ id, name, strength }) => ({ id, name, strength }));
}

/**
 * 找 LoRA 链的注入点：返回 { source, consumers }。
 *  - source：新链第一个 LoRA 的 model 输入该指向谁（模型源）
 *  - consumers：原来消费链末端 model 的下游节点 id 列表（要把它们的 model 输入改指向新链末端）
 */
function findInsertion(graph: ApiGraph): { source: [string, number]; consumers: Array<{ id: string; input: string }> } {
    const loraIds = new Set(findLoraChain(graph).map((slot) => slot.id));
    const chainEnd = new Set<string>();
    // 链末端 = 不被任何其他 LoRA 当作 model 上游的 LoRA
    for (const id of loraIds) {
        const usedByOtherLora = Object.entries(graph).some(([otherId, node]) =>
            otherId !== id && loraIds.has(otherId) && isLink(node.inputs?.model) && node.inputs.model[0] === id,
        );
        if (!usedByOtherLora) chainEnd.add(id);
    }

    if (loraIds.size) {
        // 已有链：source = 链首的 model 上游；consumers = 链末的下游
        const chainHead = findLoraChain(graph)[0].id;
        const headModel = graph[chainHead]?.inputs?.model;
        const source: [string, number] = isLink(headModel) ? [headModel[0], headModel[1]] : ["", 0];
        const consumers: Array<{ id: string; input: string }> = [];
        for (const [id, node] of Object.entries(graph)) {
            if (loraIds.has(id)) continue;
            for (const [input, value] of Object.entries(node.inputs ?? {})) {
                if (isLink(value) && chainEnd.has(value[0])) consumers.push({ id, input });
            }
        }
        return { source, consumers };
    }

    // 无 LoRA：source = UNETLoader(或模型源)；consumers = 它唯一的 model 下游
    const modelSource = Object.entries(graph).find(([, node]) => MODEL_SOURCES.has(String(node?.class_type)));
    if (!modelSource) return { source: ["", 0], consumers: [] };
    const [sourceId] = modelSource;
    const consumers: Array<{ id: string; input: string }> = [];
    for (const [id, node] of Object.entries(graph)) {
        if (id === sourceId) continue;
        for (const [input, value] of Object.entries(node.inputs ?? {})) {
            if (isLink(value) && value[0] === sourceId) consumers.push({ id, input });
        }
    }
    return { source: [sourceId, 0], consumers };
}

/**
 * 按槽位重建 LoRA 链。返回新图（不改入参）。
 * 槽位为空 = 删除全部 LoRA，把下游接回模型源。
 *
 * `idPrefix` 供按请求动态注入 LoRA 时用：给每次运行一条独立的节点 id 命名空间，
 * 避免和工作流里已有节点（或并发请求）撞 id。默认前缀保持控制台行为不变。
 */
export function setLoraChain(graph: ApiGraph, slots: LoraSlot[], idPrefix = "lora_mgr_"): ApiGraph {
    const next: ApiGraph = JSON.parse(JSON.stringify(graph));
    const valid = slots.filter((slot) => slot && String(slot.name || "").trim());

    // 内置槽位模式：写进生成节点自己的 LoRA1~LoRA8 输入，不插 LoraLoader 节点。
    const native = findNativeLoraNode(next);
    if (native) {
        if (valid.length > native.slots.length) {
            throw new Error(`该工作流的生成节点内置 LoRA 槽位只有 ${native.slots.length} 个（LoRA1~LoRA${native.slots.length}），一次最多加 ${native.slots.length} 个`);
        }
        const inputs = next[native.id].inputs ?? (next[native.id].inputs = {});
        native.slots.forEach((slot, position) => {
            const picked = valid[position];
            if (picked) {
                inputs[slot.file] = String(picked.name).trim();
                if (slot.strength in inputs) inputs[slot.strength] = Number(picked.strength ?? 1);
                if (slot.enabled in inputs) inputs[slot.enabled] = true;
            } else if (!isEmptyLoraValue(inputs[slot.file])) {
                // 曾经填过、现在删掉的槽位：退回空占位并关掉开关；本来就空的不动。
                inputs[slot.file] = "未选择";
                if (slot.enabled in inputs) inputs[slot.enabled] = false;
            }
        });
        if ("启用LoRA" in inputs) inputs["启用LoRA"] = valid.length > 0;
        return next;
    }

    const { source, consumers } = findInsertion(next);
    if (!source[0]) throw new Error("找不到模型源节点（UNETLoader / CheckpointLoader），无法加 LoRA");

    // 删掉旧 LoRA 节点
    for (const id of findLoraChain(next).map((slot) => slot.id)) delete next[id];

    let tail: [string, number] = source;
    valid.forEach((slot, index) => {
        const base = `${idPrefix}${index + 1}`;
        let id = base;
        let suffix = 2;
        while (id in next) id = `${base}_${suffix++}`;
        next[id] = {
            class_type: "LoraLoaderModelOnly",
            inputs: { model: tail, lora_name: String(slot.name).trim(), strength_model: Number(slot.strength ?? 1) },
            _meta: { title: `LoRA ${index + 1}` },
        };
        tail = [id, 0];
    });
    // 把原下游接回链末端
    for (const consumer of consumers) {
        const node = next[consumer.id];
        if (node?.inputs) node.inputs[consumer.input] = tail;
    }
    return next;
}
