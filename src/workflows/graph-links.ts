/**
 * 节点图连线编辑：API 图改 inputs[名]=[来源id,槽位]，UI 图改 links[] + 节点 inputs[].link。
 * 放在 workflows/ 中性层，不依赖 server，控制面与执行器都可复用。
 * 只做连线增删，不碰节点位置（位置在 .layout.json 旁挂）。
 */

type Row = Record<string, any>;

export type GraphLinkEdit = {
    op: "add" | "remove";
    from: string;
    to: string;
    /** API 图：目标节点的 input 名（必填）；UI 图：目标 input 的 name 或 slot_index */
    inputName?: string;
    fromSlot?: number;
    toSlot?: number;
};

/** 节点上可直接改的 widget/标量输入：和 ComfyUI 节点面板里那些控件对应。 */
export type GraphNodeValueInput = {
    name: string;
    /** text=Input / number=InputNumber / boolean=Switch / combo=Select（下拉无选项时退回 text） */
    kind: "text" | "number" | "boolean" | "combo";
    value: string | number | boolean;
    options?: string[];
};

function row(value: unknown): Row | null {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

function isApiGraph(value: unknown): boolean {
    const graph = row(value);
    if (!graph) return false;
    const entries = Object.values(graph);
    return entries.length > 0 && entries.every((node) => {
        const item = row(node);
        return typeof item?.class_type === "string" && row(item.inputs) !== null;
    });
}

/** 返回目标节点「可接收连线的 input 名」列表（API 图：值是 [节点id, 槽位] 或 null 的槽）。 */
export function linkableInputs(workflow: Record<string, unknown>, nodeId: string): string[] {
    if (isApiGraph(workflow)) {
        const node = row(workflow[nodeId]);
        const inputs = row(node?.inputs) ?? {};
        return Object.keys(inputs).filter((name) => {
            const value = inputs[name];
            return value === null || (Array.isArray(value) && typeof value[0] === "string");
        });
    }
    const node = (Array.isArray(workflow.nodes) ? (workflow.nodes as Row[]) : []).find((item) => String(item?.id) === nodeId);
    if (!node || !Array.isArray(node.inputs)) return [];
    return (node.inputs as Row[]).filter((input) => input && input.name && (input.type !== undefined)).map((input) => String(input.name));
}

/** 把连线编辑应用到 workflow 原对象（就地修改某个节点/数组），返回是否真的改了。 */
export function applyGraphLinkEdit(workflow: Record<string, unknown>, edit: GraphLinkEdit): { changed: boolean; error?: string } {
    const from = String(edit.from ?? "").trim();
    const to = String(edit.to ?? "").trim();
    const inputName = String(edit.inputName ?? "").trim();
    if (!from || !to) return { changed: false, error: "连线两端节点不能为空" };
    if (from === to) return { changed: false, error: "不能把节点连到自身" };
    if (!inputName) return { changed: false, error: "请选择目标节点的输入槽" };

    if (isApiGraph(workflow)) {
        const target = row(workflow[to]);
        if (!target) return { changed: false, error: `目标节点 ${to} 不存在` };
        const inputs = row(target.inputs) ?? {};
        if (edit.op === "add") {
            if (!Object.hasOwn(inputs, inputName)) return { changed: false, error: `节点 ${to} 没有输入 ${inputName}` };
            inputs[inputName] = [from, Number.isFinite(edit.fromSlot) ? edit.fromSlot : 0];
            target.inputs = inputs;
            return { changed: true };
        }
        if (!Object.hasOwn(inputs, inputName)) return { changed: false, error: `节点 ${to} 没有输入 ${inputName}` };
        // 保留槽位、只把连线值置 null（ComfyUI 的语义），这样还能再加回来。
        inputs[inputName] = null;
        target.inputs = inputs;
        return { changed: true };
    }

    if (!Array.isArray(workflow.nodes)) return { changed: false, error: "工作流既不是 UI 图也不是 API 图" };
    const nodes = workflow.nodes as Row[];
    const target = nodes.find((node) => String(node?.id) === to);
    if (!target) return { changed: false, error: `目标节点 ${to} 不存在` };
    const targetInputs = Array.isArray(target.inputs) ? target.inputs as Row[] : [];
    const slotIndex = targetInputs.findIndex((input) => String(input?.name) === inputName);
    if (slotIndex < 0) return { changed: false, error: `节点 ${to} 没有输入 ${inputName}` };
    const links = Array.isArray(workflow.links) ? workflow.links as unknown[] : [];

    if (edit.op === "add") {
        const existing = row(targetInputs[slotIndex])?.link;
        if (existing !== null && existing !== undefined) return { changed: false, error: `输入 ${inputName} 已经有连线，请先删除` };
        const maxLinkId = (links: unknown[], nodes: Row[]): number => {
            let max: number = (links as Array<unknown>).reduce<number>((best: number, link: unknown) => {
                const first: number = Number(Array.isArray(link) ? link[0] : row(link)?.id);
                return Number.isFinite(first) ? Math.max(best, first) : best;
            }, 0);
            for (const node of nodes) {
                for (const input of (Array.isArray(node?.inputs) ? node.inputs : []) as Row[]) {
                    const id: number = Number(input?.link);
                    if (Number.isFinite(id)) max = Math.max(max, id);
                }
            }
            return max;
        };
        const newId: number = maxLinkId(links, nodes) + 1;
        const linkType = String(row(targetInputs[slotIndex])?.type ?? "*");
        links.push([newId, Number(from), Number.isFinite(edit.fromSlot) ? edit.fromSlot : 0, Number(to), slotIndex, linkType]);
        targetInputs[slotIndex].link = newId;
        target.inputs = targetInputs;
        workflow.links = links;
        return { changed: true };
    }

    const linkId = row(targetInputs[slotIndex])?.link;
    if (linkId === null || linkId === undefined) return { changed: false, error: `输入 ${inputName} 没有连线` };
    const nextLinks = links.filter((link) => {
        const id = Array.isArray(link) ? Number(link[0]) : Number(row(link)?.id);
        return id !== Number(linkId);
    });
    targetInputs[slotIndex].link = null;
    target.inputs = targetInputs;
    workflow.links = nextLinks;
    return { changed: true };
}

/** 列出当前所有连线（用于前端渲染与删除）：{ key, from, to, inputName } */
export function listGraphLinks(workflow: Record<string, unknown>): Array<{ key: string; from: string; to: string; inputName: string }> {
    const out: Array<{ key: string; from: string; to: string; inputName: string }> = [];
    if (isApiGraph(workflow)) {
        for (const [to, node] of Object.entries(workflow)) {
            const inputs = row(node)?.inputs;
            if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
            for (const [inputName, value] of Object.entries(inputs)) {
                if (Array.isArray(value) && typeof value[0] === "string") {
                    out.push({ key: `${to}:${inputName}`, from: value[0], to, inputName });
                }
            }
        }
        return out;
    }
    const nodes = Array.isArray(workflow.nodes) ? workflow.nodes as Row[] : [];
    const byId = new Map(nodes.map((node) => [String(node?.id), node]));
    const links = Array.isArray(workflow.links) ? workflow.links as unknown[] : [];
    for (const link of links) {
        const id = Number(Array.isArray(link) ? link[0] : row(link)?.id);
        const originId = String(Array.isArray(link) ? link[1] : row(link)?.origin_id ?? row(link)?.originId ?? "");
        const targetId = String(Array.isArray(link) ? link[3] : row(link)?.target_id ?? row(link)?.targetId ?? "");
        const targetSlot = Number(Array.isArray(link) ? link[4] : row(link)?.target_slot ?? row(link)?.targetSlot ?? 0);
        const target = byId.get(targetId);
        const inputName = Array.isArray(target?.inputs) ? String((target.inputs as Row[])[targetSlot]?.name ?? `槽${targetSlot}`) : `槽${targetSlot}`;
        if (originId && targetId) out.push({ key: `link:${id}`, from: originId, to: targetId, inputName });
    }
    return out;
}

// ---------------------------------------------------------------------------
// 节点 widget 值：节点图上直接改值（像 ComfyUI 节点面板），与连线同一落盘通道。
// UI 图定位规则与 convertComfyWorkflowToApi 一致：node.inputs 里带 widget 的槽
// 按顺序吃 widgets_values（widgets_values_named 有同名键时优先它），seed/noise_seed
// 后跟 control_after_generate 占位要跳过；有连线的槽不算 widget 输入（只读不给控件）。
// ---------------------------------------------------------------------------

const SEED_CONTROL_VALUES = new Set(["fixed", "increment", "decrement", "randomize"]);

/** UI 节点某个输入的 widget 值下标；定位不到（无 widget 槽或越界）返回 -1。 */
function uiWidgetIndex(node: Row, inputName: string): { index: number; widgetIndex: number } | null {
    const inputs = Array.isArray(node.inputs) ? node.inputs as Row[] : [];
    const named = row(node.widgets_values_named) || row(node.widgets_values);
    const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
    let widgetIndex = 0;
    for (let slot = 0; slot < inputs.length; slot++) {
        const input = inputs[slot];
        if (!input?.widget) continue;
        const widget = row(input.widget);
        const widgetName = typeof widget?.name === "string" ? widget.name : String(input.name ?? "");
        const current = widgetIndex;
        widgetIndex += 1;
        if ((widgetName === "seed" || widgetName === "noise_seed") && SEED_CONTROL_VALUES.has(String(values[widgetIndex]))) widgetIndex += 1;
        if (String(input.name ?? "") === inputName) {
            const hasNamed = Boolean(named) && Object.hasOwn(named as Row, widgetName);
            return { index: hasNamed ? -1 : current, widgetIndex: current };
        }
    }
    return null;
}

function valueKind(value: unknown, options?: string[]): GraphNodeValueInput["kind"] | null {
    if (typeof value === "boolean") return "boolean";
    if (typeof value === "number" && Number.isFinite(value)) return "number";
    if (typeof value === "string") return options && options.length ? "combo" : "text";
    return null;
}

function isLinkValue(value: unknown): boolean {
    return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number";
}

/** 列出工作流里每个节点可直接改的标量 widget 输入。options: nodeId -> inputName -> 枚举选项（来自 ComfyUI object_info）。 */
export function listGraphNodeValues(
    workflow: Record<string, unknown>,
    comboOptions?: Record<string, Record<string, string[]>>,
): Record<string, GraphNodeValueInput[]> {
    const out: Record<string, GraphNodeValueInput[]> = {};
    if (isApiGraph(workflow)) {
        for (const [id, node] of Object.entries(workflow)) {
            const inputs = row(row(node)?.inputs) ?? {};
            const list: GraphNodeValueInput[] = [];
            for (const [name, value] of Object.entries(inputs)) {
                if (isLinkValue(value)) continue;
                const options = comboOptions?.[id]?.[name];
                const kind = valueKind(value, options);
                if (!kind) continue;
                list.push({ name, kind, value: value as string | number | boolean, ...(options?.length ? { options } : {}) });
            }
            if (list.length) out[id] = list;
        }
        return out;
    }
    const nodes = Array.isArray(workflow.nodes) ? workflow.nodes as Row[] : [];
    for (const node of nodes) {
        const id = String(node?.id ?? "");
        if (!id || !Array.isArray(node.inputs)) continue;
        const named = row(node.widgets_values_named) || row(node.widgets_values);
        const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
        const list: GraphNodeValueInput[] = [];
        let widgetIndex = 0;
        for (const input of node.inputs as Row[]) {
            if (!input?.widget) continue;
            const widget = row(input.widget);
            const widgetName = typeof widget?.name === "string" ? widget.name : String(input.name ?? "");
            const value = named && Object.hasOwn(named, widgetName) ? named[widgetName] : values[widgetIndex];
            widgetIndex += 1;
            if ((widgetName === "seed" || widgetName === "noise_seed") && SEED_CONTROL_VALUES.has(String(values[widgetIndex]))) widgetIndex += 1;
            if (input.link !== null && input.link !== undefined) continue;
            if (value === undefined) continue;
            const options = comboOptions?.[id]?.[String(input.name ?? "")];
            const kind = valueKind(value, options);
            if (!kind || !input.name) continue;
            list.push({ name: String(input.name), kind, value: value as string | number | boolean, ...(options?.length ? { options } : {}) });
        }
        if (list.length) out[id] = list;
    }
    return out;
}

/** 把单个节点标量 widget 值写回工作流原对象（就地修改）。连线槽 / 定位不到的输入一律拒绝。 */
export function applyGraphNodeValueEdit(
    workflow: Record<string, unknown>,
    edit: { nodeId: string; inputName: string; value: unknown },
): { changed: boolean; error?: string } {
    const nodeId = String(edit.nodeId ?? "").trim();
    const inputName = String(edit.inputName ?? "").trim();
    if (!nodeId) return { changed: false, error: "节点 id 不能为空" };
    if (!inputName) return { changed: false, error: "输入名不能为空" };
    const value = edit.value;
    if (!(typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))) {
        return { changed: false, error: "只能把标量值（文本/数字/开关）写回节点；连线输入不能改成文本" };
    }

    if (isApiGraph(workflow)) {
        const target = row(workflow[nodeId]);
        if (!target) return { changed: false, error: `节点 ${nodeId} 不存在` };
        const inputs = row(target.inputs) ?? {};
        if (!Object.hasOwn(inputs, inputName)) return { changed: false, error: `节点 ${nodeId} 没有输入 ${inputName}` };
        if (isLinkValue(inputs[inputName])) return { changed: false, error: `输入 ${inputName} 是连线槽，不能直接改值（先删连线）` };
        inputs[inputName] = value;
        target.inputs = inputs;
        return { changed: true };
    }

    const nodes = Array.isArray(workflow.nodes) ? workflow.nodes as Row[] : [];
    const target = nodes.find((node) => String(node?.id) === nodeId);
    if (!target) return { changed: false, error: `节点 ${nodeId} 不存在` };
    const inputs = Array.isArray(target.inputs) ? target.inputs as Row[] : [];
    const slot = inputs.find((input) => String(input?.name) === inputName);
    if (!slot) return { changed: false, error: `节点 ${nodeId} 没有输入 ${inputName}` };
    if (slot.link !== null && slot.link !== undefined) return { changed: false, error: `输入 ${inputName} 已连线，不能直接改值（先删连线）` };
    if (!slot.widget) return { changed: false, error: `输入 ${inputName} 不是可编辑的 widget 输入` };
    const located = uiWidgetIndex(target, inputName);
    if (!located) return { changed: false, error: `在 UI 图中定位不到 ${nodeId}.${inputName} 的 widget 值，已拒绝写入` };
    const widget = row(slot.widget);
    const widgetName = typeof widget?.name === "string" ? widget.name : inputName;
    if (located.index >= 0) {
        const values = Array.isArray(target.widgets_values) ? [...target.widgets_values] : [];
        values[located.index] = value;
        target.widgets_values = values;
    } else {
        const named = { ...(row(target.widgets_values_named) ?? {}) };
        named[widgetName] = value;
        target.widgets_values_named = named;
    }
    return { changed: true };
}
