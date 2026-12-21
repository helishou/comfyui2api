import type { WorkflowField } from "../contracts.js";
import { applyWorkflowFieldDefaults, buildParams } from "./executor.js";

type Node = { class_type?: string; inputs?: Record<string, unknown> };
type Graph = Record<string, Node>;
export type TelaLora = { file: string; strength: number };
const bare = /^[^\\\/:\x00-\x1f\x7f=]+\.safetensors$/iu;
const loaders = new Set(["LoraLoader", "LoraLoaderModelOnly"]);
const baseModel = new Set(["UNETLoader", "UNETLoaderGGUF", "DiffusionModelLoader", "CheckpointLoader",
    "CheckpointLoaderSimple", "UnetLoaderGGUF", "NanFengH3ReleaseAtStartV15"]);
const modelWrappers = new Set(["BasicGuider", "CFGGuider", "DualCFGGuider", "BasicScheduler", "ModelSamplingSD3",
    "NanFengH3KJPreviewBridgeV15", "NanFengH3ReleaseBeforeSamplingV15", "MiniMaxH3MemoryEfficientSageAttentionPatch",
    "MiniMaxH3SigmaShift", "ModelAttentionBackend", "BlockSparseAttention"]);
const samplers = new Set(["SamplerCustomAdvanced", "SamplerCustom", "KSampler", "KSamplerAdvanced", "SelfLiftH3Sampler"]);
const literals = /^(?:Primitive(?:Int|Float|String|StringMultiline|Boolean)|INTConstant|FloatConstant|easy int|easy float|easy boolean)$/;
const fail = (id: string, reason: string): never => { throw new Error("无法迁移 LoRA（节点 " + id + "）：" + reason); };
function link(graph: Graph, value: unknown): [string, number] | undefined {
    if (!Array.isArray(value) || value.length !== 2 || !Number.isInteger(value[1]) || !Object.hasOwn(graph, String(value[0]))) return;
    return [String(value[0]), value[1]];
}

export function isTelaLoraFile(file: unknown): file is string {
    return typeof file === "string" && file.length <= 250 && file.trim() === file && !file.includes("..") && bare.test(file);
}
export function isTelaLoraStrength(strength: unknown): strength is number {
    return typeof strength === "number" && Number.isFinite(Math.fround(strength)) && Math.fround(strength) !== 0;
}

export function telaLoraOptions(loras: TelaLora[]) {
    // The first option clears server startup and default-preset LoRAs; omit nothing,
    // even for an explicitly empty stack. These are generated values, not user options.
    return ["lora=none", ...loras.map(({ file, strength }) => "lora=" + file + ":" + strength + ":branch")];
}

export function readTelaLoraStack(raw: unknown): TelaLora[] | undefined {
    if (!Array.isArray(raw)) return;
    const seen = new Set<string>();
    const result: TelaLora[] = [];
    for (const item of raw) {
        if (!item || !isTelaLoraFile(item.file) || !isTelaLoraStrength(item.strength)) return;
        const key = item.file.normalize("NFC").toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        result.push({file: item.file, strength: item.strength});
    }
    return result;
}

export function extractTelaLoras(graph: Graph, roots: string[], nativeTypes: Set<string>, fields: WorkflowField[]) {
    const overrides = buildParams(fields, applyWorkflowFieldDefaults(fields, {}), graph);
    const multi = new Map<string, Record<string, unknown>>();
    for (const field of fields) {
        if (!field.node.includes(",") || field.default === undefined) continue;
        for (const id of field.node.split(",")) multi.set(id, { ...multi.get(id), [field.input]: field.default });
    }
    const input = (id: string, name: string): unknown => {
        if (fields.some(f => f.derive && f.input === name && f.node.split(",").includes(id))) return undefined;
        const values = overrides[id] as Record<string, unknown> | undefined;
        return Object.hasOwn(multi.get(id) ?? {}, name) ? multi.get(id)![name]
            : Object.hasOwn(values ?? {}, name) ? values![name] : graph[id]?.inputs?.[name];
    };
    const scalar = (value: unknown) => {
        if (!Array.isArray(value)) return value;
        const at = link(graph, value);
        if (at?.[1] === 0 && literals.test(graph[at[0]].class_type ?? "")) {
            const result = input(at[0], "value");
            if (!Array.isArray(result)) return result;
        }
    };
    const switchKey = (id: string): string | null | undefined => {
        const type = graph[id].class_type;
        if (type === "easy anythingIndexSwitch") {
            const x = scalar(input(id, "index"));
            return typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 9 ? "value" + x : null;
        }
        if (type === "ComfySwitchNode") {
            const x = scalar(input(id, "switch"));
            return typeof x === "boolean" ? x ? "on_true" : "on_false" : null;
        }
    };
    const branches = (id: string) => {
        const key = switchKey(id);
        if (typeof key === "string") return [input(id, key)];
        return Object.keys(graph[id].inputs ?? {}).map(name => input(id, name));
    };
    const collect = (values: unknown[]) => {
        const used = new Map<string, Set<number>>();
        const pending = [...values];
        while (pending.length) {
            const hit = link(graph, pending.pop());
            if (!hit) continue;
            const [id, port] = hit;
            const ports = used.get(id) ?? new Set<number>();
            if (ports.has(port)) continue;
            ports.add(port); used.set(id, ports);
            pending.push(...branches(id));
        }
        return used;
    };
    const active = collect(roots.map(id => [id, 0]));
    const candidate = (id: string) => {
        const node = graph[id];
        return loaders.has(node.class_type ?? "") || /lora|lycoris|lokr/i.test(node.class_type ?? "")
            || Object.keys(node.inputs ?? {}).some(k => /lora|lycoris|lokr/i.test(k));
    };
    const haveLora = [...active.keys()].some(candidate);
    for (const id of active.keys()) {
        if (switchKey(id) === null && [...collect(branches(id)).keys()].some(candidate)) {
            fail(id, "开关无法由保存值确定，不能猜选哪个 LoRA 分支。");
        }
        if (candidate(id) && !loaders.has(graph[id].class_type ?? "") && !nativeTypes.has(graph[id].class_type ?? "")) {
            fail(id, "不支持的 LoRA 节点 " + graph[id].class_type + "；请改用标准 LoRA 加载器。");
        }
    }

    const mapping = new Map<string,string>();
    const included = new Set<string>();
    function make(id: string, source: unknown, raw: unknown): TelaLora | undefined {
        if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim()) || typeof raw === "boolean") fail(id, "缺少静态 LoRA 强度。");
        const strength = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
        if (strength === 0) return;
        if (!isTelaLoraStrength(strength)) fail(id, "LoRA 强度不是可表示的 Tela 数值。");
        if (typeof source !== "string") return fail(id, "缺少静态 LoRA 文件名。");
        const parts = source.split(/[\\/]/);
        const file = parts.at(-1)!;
        if (!isTelaLoraFile(file) || parts.some(p => !p || p !== p.trim() || p === "." || p === ".." || /[:\x00-\x1f\x7f]/.test(p))) {
            fail(id, "Tela 仅支持裸 .safetensors 文件名；请选择受信任的 LoRA 模型文件。");
        }
        const key = file.normalize("NFC").toLowerCase();
        const original = parts.join("/");
        if (mapping.has(key) && mapping.get(key) !== original) fail(id, "不同 LoRA 源文件在 Tela 中对应同一个文件名，无法无损映射。");
        mapping.set(key, original);
        return { file, strength };
    }

    function modelStack(start: unknown, chain = new Set<string>()): TelaLora[] {
        const ref = link(graph, start);
        if (!ref) return [];
        const [id, port] = ref;
        if (chain.has(id)) return fail(id, "模型连线循环。");
        chain.add(id);
        const type = graph[id].class_type ?? "";
        const next = (value: unknown) => modelStack(value, chain);
        let result: TelaLora[] = [];
        if (loaders.has(type) && port === 0) {
            const parent = input(id, "model");
            if (!link(graph, parent)) fail(id, "LoRA 加载器没有可识别的模型输入。");
            result = next(parent);
            included.add(id);
            const item = make(id, scalar(input(id, "lora_name")), scalar(input(id, "strength_model")));
            if (item) result = [...result, item];
        } else if (port === 0 && modelWrappers.has(type)) {
            result = next(input(id, "model"));
        } else if (port === 0 && typeof switchKey(id) === "string") {
            result = next(input(id, switchKey(id)!));
        } else if (port !== 0 || !baseModel.has(type)) {
            if ([...collect([start]).keys()].some(candidate)) fail(id, "包含 LoRA 的模型链经过无法等价解释的节点 " + type + "。");
        }
        chain.delete(id);
        return result;
    }

    const paths: Array<[string, TelaLora[]]> = [];
    for (const [id, ports] of active) {
        const node = graph[id], type = node.class_type ?? "";
        if (type === "LoraLoader" && ports.has(1)) {
            const weight = scalar(input(id, "strength_clip"));
            if (weight !== 0 && weight !== "0") fail(id, "Tela 不能等价迁移正在使用的 CLIP LoRA 强度；请关闭该 CLIP LoRA 或继续使用原工作流。");
        }
        if (samplers.has(type)) {
            // Advanced sampler consumes the guider; simpler samplers consume MODEL directly.
            const start = type === "SamplerCustomAdvanced" ? input(id, "guider") : input(id, "model");
            paths.push([id, modelStack(start)]);
        }
        if (nativeTypes.has(type)) {
            const gate = scalar(input(id, "启用LoRA"));
            const slotKeys = Object.keys(node.inputs ?? {}).filter(k => /^LoRA\d+$/.test(k));
            const hasSlots = slotKeys.length || fields.some(f => f.node.split(",").includes(id) && /^LoRA\d+$/.test(f.input));
            if (hasSlots && gate !== true && gate !== false) fail(id, "无法确定原生 H3 的启用 LoRA 开关。");
            if (scalar(input(id, "全局修复")) === true || scalar(input(id, "启用H3潜空间放大二采")) === true) {
                for (const k of ["全局修复", "启用H3潜空间放大二采"]) {
                    const modeKey = k === "全局修复" ? "全局修复LoRA模式" : "H3二采LoRA模式";
                    const mode = scalar(input(id, modeKey));
                    if (scalar(input(id, k)) === true && mode !== "继承一采LoRA") fail(id, "存在原生 H3 二采或全局修复使用的独立 LoRA，Tela 不能无损迁移。");
                }
            }
            const native: TelaLora[] = [];
            if (gate === true) {
                for (let slot = 1; slot <= 8; slot++) {
                    const name = "LoRA" + slot;
                    const enable = scalar(input(id, name + "启用"));
                    if (enable === false) continue;
                    const file = scalar(input(id, name));
                    if (file === "" || file === "未选择" || (enable === undefined && !Object.hasOwn(node.inputs ?? {}, name) && file === undefined)) continue;
                    if (enable !== true) fail(id, "无法解析 " + name + " 的启用状态。");
                    const item = make(id + "/" + name, file, scalar(input(id, name + "强度")));
                    if (item) native.push(item);
                }
                if (slotKeys.some(k => !/^LoRA[1-8]$/.test(k))) fail(id, "存在不支持的原生 H3 LoRA 插槽。");
            }
            paths.push([id, native]);
        }
    }
    if (haveLora) for (const [id, ports] of active) {
        const type = graph[id].class_type ?? "";
        if (loaders.has(type) && ports.has(0) && !included.has(id)) fail(id, "出片路径上的 LoRA 不在已识别的采样模型链上。");
    }
    const stack = paths[0]?.[1] ?? [];
    for (const [id, other] of paths) {
        if (JSON.stringify(other) !== JSON.stringify(stack)) fail(id, "不同出片采样链使用不同 LoRA 栈，Tela 不能以一个请求等价表示。");
    }
    if (!readTelaLoraStack(stack)) fail(paths[0]?.[0] ?? "", "同一 LoRA 在原链重复叠加；Tela 对同一文件仅保留最后一项，请在原工作流合并后重转。");
    const warnings = stack.filter(({file}) => mapping.get(file.normalize("NFC").toLowerCase())?.includes("/"))
        .map(({file}) => "原工作流子目录中的 LoRA 将按 Tela 裸文件名「" + file + "」查找；请将同一文件放入 Tela 的 loras 模型搜索目录，勿使用同名异文件。");
    return { stack, warnings };
}
