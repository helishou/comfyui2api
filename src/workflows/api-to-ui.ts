/**
 * API 格式（{"1": {"class_type", "inputs"}}）→ ComfyUI UI 格式（nodes/links/last_node_id）。
 *
 * 引擎里大部分工作流是按 API 格式导入的，而 ComfyUI 的 File→Load 只吃 UI 格式。
 * 导出时要能给出"拖进 ComfyUI 就能打开"的 JSON，所以需要这个反向转换。
 *
 * 精确度说明：
 * - 连线（links）与节点类型是精确还原的；
 * - 控件值顺序用 ComfyUI 的 /object_info 定义排（连不上时退回 API 里的字面量顺序）；
 * - 节点坐标按拓扑层级自动排版，不还原原作者的手工摆位。
 */

export type ApiGraph = Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: Record<string, unknown> }>;

export type ObjectInfoMap = Record<string, {
    input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> };
    input_order?: { required?: string[]; optional?: string[] };
    output_node?: boolean;
    output?: unknown[];
    output_name?: string[];
}>;

const WIDGET_TYPES = new Set(["INT", "FLOAT", "STRING", "BOOLEAN"]);
const SEED_NAMES = new Set(["seed", "noise_seed", "rand_seed"]);
const CONTROL_VALUES = new Set(["fixed", "increment", "decrement", "randomize"]);

function isLink(value: unknown): value is [string | number, number] {
    return Array.isArray(value) && value.length === 2 && (typeof value[0] === "string" || typeof value[0] === "number") && typeof value[1] === "number";
}

function isWidgetSpec(spec: unknown): boolean {
    if (!Array.isArray(spec) || !spec.length) return false;
    const type = spec[0];
    if (Array.isArray(type)) return true; // COMBO：选项数组
    return typeof type === "string" && WIDGET_TYPES.has(type);
}

/** 一个节点的控件顺序（object_info 里的 required → optional，按定义顺序）。 */
function widgetOrder(info: ObjectInfoMap[string] | undefined): string[] {
    if (!info?.input) return [];
    const names: string[] = [];
    for (const group of [info.input.required, info.input.optional]) {
        for (const [name, spec] of Object.entries(group ?? {})) {
            if (isWidgetSpec(spec)) names.push(name);
        }
    }
    return names;
}

/** 一个节点的连线输入顺序（非控件类型），决定 target_slot。 */
function socketOrder(info: ObjectInfoMap[string] | undefined): string[] {
    if (!info?.input) return [];
    const names: string[] = [];
    for (const group of [info.input.required, info.input.optional]) {
        for (const [name, spec] of Object.entries(group ?? {})) {
            if (!isWidgetSpec(spec)) names.push(name);
        }
    }
    return names;
}

export type ConvertOptions = {
    /** 拉 ComfyUI 的 /object_info；拿不到时返回 null，转换会退回字面量顺序。 */
    objectInfo?: ObjectInfoMap | null;
};

export function convertApiWorkflowToUi(api: ApiGraph, options: ConvertOptions = {}): Record<string, unknown> {
    const info = options.objectInfo ?? null;
    const ids = Object.keys(api).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));

    // 1) 拓扑层级：用于自动排版（同层横排，越依赖越靠右）
    const depth = new Map<string, number>();
    const depthOf = (id: string, seen = new Set<string>()): number => {
        if (depth.has(id)) return depth.get(id)!;
        if (seen.has(id)) return 0;
        seen.add(id);
        const inputs = api[id]?.inputs ?? {};
        let value = 0;
        for (const input of Object.values(inputs)) {
            if (!isLink(input)) continue;
            value = Math.max(value, depthOf(String(input[0]), seen) + 1);
        }
        depth.set(id, value);
        return value;
    };
    for (const id of ids) depthOf(id);

    const perDepth = new Map<number, number>();
    const positionOf = (id: string): [number, number] => {
        const level = depth.get(id) ?? 0;
        const row = perDepth.get(level) ?? 0;
        perDepth.set(level, row + 1);
        return [level * 380, row * 220];
    };

    const links: Array<[number, number, number, number, number, string]> = [];
    const nodes: Array<Record<string, unknown>> = [];
    const nextSlot = new Map<string, number>();
    let linkId = 1;

    for (const [order, id] of ids.entries()) {
        const source = api[id] ?? {};
        const classType = String(source.class_type ?? source._meta?.type ?? "Unknown");
        const meta = info?.[classType];
        const widgets = widgetOrder(meta);
        const sockets = socketOrder(meta);
        const inputs: Array<Record<string, unknown>> = [];
        const widgetsValues: unknown[] = [];

        const literalInputs = Object.entries(source.inputs ?? {}).filter(([, value]) => !isLink(value));
        const linkInputs = Object.entries(source.inputs ?? {}).filter(([, value]) => isLink(value)) as Array<[string, [string | number, number]]>;

        // 控件值：优先按 object_info 的定义顺序，取不到就用 API 里的字面量顺序
        const order2 = widgets.length ? widgets : literalInputs.map(([name]) => name);
        for (const name of order2) {
            const hit = literalInputs.find(([key]) => key === name);
            if (hit) {
                widgetsValues.push(hit[1]);
                // seed 类控件在 UI 里还带一个 control_after_generate 下拉
                if (SEED_NAMES.has(name)) widgetsValues.push("fixed");
            }
        }

        // 连线输入：名字按 object_info 顺序，缺失的按 API 出现顺序补齐
        const socketNames = [...sockets, ...linkInputs.map(([name]) => name).filter((name) => !sockets.includes(name))];
        let targetSlot = 0;
        for (const name of socketNames) {
            const link = linkInputs.find(([key]) => key === name)?.[1];
            if (!link) continue;
            const originId = Number(link[0]);
            const originSlot = Number(link[1]);
            const id2 = linkId++;
            links.push([id2, originId, originSlot, Number(id), targetSlot, ""]);
            inputs.push({ name, type: "", link: id2 });
            targetSlot += 1;
        }

        const outputNames = Array.isArray(meta?.output_name) ? meta!.output_name! : [];
        const outputs = (Array.isArray(meta?.output) ? meta!.output! : []).map((type, index) => ({
            name: outputNames[index] ?? String(type),
            type: String(type),
            links: [] as number[],
            slot_index: index,
        }));

        nodes.push({
            id: Number(id),
            type: classType,
            pos: positionOf(id),
            size: [320, 120],
            flags: {},
            order,
            mode: 0,
            inputs,
            outputs,
            properties: { "Node name for S&R": classType },
            widgets_values: widgetsValues,
            widgets_values_named: Object.fromEntries(literalInputs),
        });
        nextSlot.set(id, targetSlot);
    }

    // 补 link 的 type 与来源 slot 的 links 列表
    for (const link of links) {
        const [, originId, originSlot, , , ] = link;
        const origin = nodes.find((node) => Number(node.id) === originId);
        const outputs = (origin?.outputs as Array<{ links: number[]; type: string }> | undefined) ?? [];
        const output = outputs[originSlot];
        if (output) {
            output.links.push(link[0]);
            link[5] = output.type;
        }
    }
    for (const node of nodes) {
        for (const input of (node.inputs as Array<{ type: string; link: number }>)) {
            const link = links.find((item) => item[0] === input.link);
            if (link) input.type = link[5];
        }
    }

    const maxNode = ids.reduce((max, id) => Math.max(max, Number(id) || 0), 0);
    return {
        last_node_id: maxNode,
        last_link_id: linkId - 1,
        nodes,
        links,
        groups: [],
        config: {},
        extra: {},
        version: 0.4,
    };
}

/** Limit decoded bytes too: Content-Length may be compressed, absent or understated. Never use a partial catalog. */
async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
    if (!response.body || Number(response.headers.get("content-length")) > limit) {
        void response.body?.cancel().catch(() => {});
        return null;
    }
    const reader = response.body.getReader(), decoder = new TextDecoder();
    const parts: string[] = [];
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > limit) { void reader.cancel().catch(() => {}); return null; }
            parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        return JSON.parse(parts.join(""));
    } finally { reader.releaseLock(); }
}

/** 从 ComfyUI 拉一次全量 object_info；失败返回 null（转换会退回顺序猜测）。 */
export async function loadObjectInfo(comfyUrl: string, timeoutMs = 5000, signal?: AbortSignal, maxBytes?: number): Promise<ObjectInfoMap | null> {
    try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const response = await fetch(`${comfyUrl.replace(/\/+$/, "")}/object_info`, {
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout, ...(signal ? { redirect: "error" as const } : {}),
        });
        if (!response.ok) { await response.body?.cancel().catch(() => {}); return null; }
        const body = (maxBytes === undefined ? await response.json() : await readBoundedJson(response, maxBytes)) as ObjectInfoMap | null;
        return body && typeof body === "object" ? body : null;
    } catch {
        return null;
    }
}
