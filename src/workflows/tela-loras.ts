import type { WorkflowField } from "../contracts.js";
import { inspectTelaGraph, type TelaGraph as Graph } from "./tela-graph.js";

export type TelaLora = { file: string; strength: number };
const bare = /^[^\\\/:\x00-\x1f\x7f=]+\.safetensors$/iu;
const loaders = new Set(["LoraLoader", "LoraLoaderModelOnly"]);
const modelFileInput = new Map([
    ...["UNETLoader", "DiffusionModelLoader", "UnetLoaderGGUF", "UnetLoaderGGUFAdvanced",
        "UNETLoaderGGUF"].map((type): [string, string] => [type, "unet_name"]),
    ...["CheckpointLoader", "CheckpointLoaderSimple"].map((type): [string, string] => [type, "ckpt_name"]),
]);
const modelWrappers = new Set(["BasicGuider", "CFGGuider", "DualCFGGuider", "BasicScheduler", "ModelSamplingSD3",
    "NanFengH3KJPreviewBridgeV15", "NanFengH3ReleaseBeforeSamplingV15", "NanFengH3KJPreviewBridgeV17", "NanFengH3ReleaseBeforeSamplingV17",
    "MiniMaxH3MemoryEfficientSageAttentionPatch", "MiniMaxH3SigmaShift", "ModelAttentionBackend", "BlockSparseAttention"]);
const samplers = new Set(["SamplerCustomAdvanced", "SamplerCustom", "KSampler", "KSamplerAdvanced", "SelfLiftH3Sampler"]);
const fail = (id: string, reason: string): never => { throw new Error("无法迁移 LoRA（节点 " + id + "）：" + reason); };
export function isTelaLoraFile(file: unknown): file is string {
    return typeof file === "string" && file.length <= 250 && file.trim() === file && !file.includes("..") && bare.test(file);
}
export function isTelaLoraStrength(strength: unknown): strength is number {
    return typeof strength === "number" && Number.isFinite(Math.fround(strength)) && (strength === 0 || Math.fround(strength) !== 0);
}

export function telaLoraOptions(loras: TelaLora[]) {
    // The first option clears server startup and default-preset LoRAs; omit nothing,
    // even for an explicitly empty stack. These are generated values, not user options.
    return ["lora=none", ...loras.filter(({ strength }) => strength !== 0).map(({ file, strength }) => "lora=" + file + ":" + strength + ":branch")];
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

export function extractTelaLoras(graph: Graph, roots: string[], nativeTypes: Set<string>, fields: WorkflowField[], inspected = inspectTelaGraph(graph, roots, fields)) {
    const { input, scalar, switchKey, branches, collect, active, link } = inspected;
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

    // Follow filename passthroughs on the MODEL loader's exact widget. In the
    // expanded H3 presets the release signal is *also* connected to the graph,
    // but isn't necessarily the filename selected by the consumer.
    function checkpointFile(value: unknown, seen = new Set<string>()): unknown {
        const ref = link(value);
        if (!ref) return value;
        const [id, port] = ref, key = id + ":" + port;
        if (seen.has(key)) return;
        seen.add(key);
        const type = graph[id].class_type;
        if (type === "ImpactExecutionOrderController" && port === 1) return checkpointFile(input(id, "value"), seen);
        if ((type === "NanFengH3ReleaseAtStartV15" || type === "NanFengH3ReleaseAtStartV17") && port === 0) return checkpointFile(input(id, "unet_name"), seen);
        const branch = port === 0 && switchKey(id);
        if (typeof branch === "string") return checkpointFile(input(id, branch), seen);
        return scalar(value);
    }
    const checkpointValues: unknown[] = [];
    function modelStack(start: unknown, stage: {checkpoint?: unknown}, chain = new Set<string>()): TelaLora[] {
        const ref = link(start);
        if (!ref) return [];
        const [id, port] = ref;
        if (chain.has(id)) return fail(id, "模型连线循环。");
        chain.add(id);
        const type = graph[id].class_type ?? "";
        const next = (value: unknown) => modelStack(value, stage, chain);
        let result: TelaLora[] = [];
        if (loaders.has(type) && port === 0) {
            const parent = input(id, "model");
            if (!link(parent)) fail(id, "LoRA 加载器没有可识别的模型输入。");
            result = next(parent);
            included.add(id);
            const item = make(id, scalar(input(id, "lora_name")), scalar(input(id, "strength_model")));
            if (item) result = [...result, item];
        } else if (port === 0 && modelWrappers.has(type)) {
            result = next(input(id, "model"));
        } else if (port === 0 && typeof switchKey(id) === "string") {
            result = next(input(id, switchKey(id)!));
        } else if (port === 1 && type === "ImpactExecutionOrderController") {
            result = next(input(id, "value"));
        } else if (port === 0 && modelFileInput.has(type)) {
            stage.checkpoint = checkpointFile(input(id, modelFileInput.get(type)!));
        } else {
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
            const inactive = weight === 0 || (typeof weight === "string" && weight.trim() !== "" && Number(weight) === 0);
            if (!inactive) fail(id, "Tela 不能等价迁移正在使用的 CLIP LoRA 强度；请关闭该 CLIP LoRA 或继续使用原工作流。");
        }
        if (samplers.has(type)) {
            // Advanced sampler consumes the guider; simpler samplers consume MODEL directly.
            const start = type === "SamplerCustomAdvanced" ? input(id, "guider") : input(id, "model");
            const stage: {checkpoint?: unknown} = {};
            paths.push([id, modelStack(start, stage)]);
            checkpointValues.push(stage.checkpoint);
        }
        if (nativeTypes.has(type)) {
            const gate = scalar(input(id, "启用LoRA"));
            const slotKeys = Object.keys(node.inputs ?? {}).filter(k => /^LoRA\d+$/.test(k));
            const hasSlots = slotKeys.length || fields.some(f => f.node.split(",").includes(id) && /^LoRA\d+$/.test(f.input));
            if (hasSlots && gate !== true && gate !== false) fail(id, "无法确定原生 H3 的启用 LoRA 开关。");
            for (const [gateKey, modeKey] of [["全局修复", "全局修复LoRA模式"], ["启用H3潜空间放大二采", "H3二采LoRA模式"]]) {
                const binding = input(id, gateKey);
                if (binding === undefined && !Object.hasOwn(node.inputs ?? {}, gateKey)) continue;
                const enabled = scalar(binding);
                if (enabled === false || scalar(input(id, modeKey)) === "继承一采LoRA") continue;
                if (enabled !== true) fail(id, "原生 H3 二采或全局修复的开关不确定，不能忽略可能启用的独立 LoRA。");
                fail(id, "存在原生 H3 二采或全局修复使用的独立 LoRA，Tela 不能无损迁移。");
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
            checkpointValues.push(checkpointFile(input(id, "模型")));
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
    return { stack, warnings, checkpointValues, sourceLoraPaths: [...mapping.values()] };
}
