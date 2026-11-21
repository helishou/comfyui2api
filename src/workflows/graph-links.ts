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
