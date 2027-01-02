import { createHash, randomUUID } from "node:crypto";
import type { SettingStore, WorkflowField, WorkflowLlmConfig } from "../contracts.js";
import { inspectTelaGraph } from "./tela-graph.js";
import { telaFrameSlots, telaSampling } from "./tela-sampling.js";
import type { TelaFrame } from "../runtime/tela-options.js";
import { normalizeTelaRefImageSize } from "../runtime/tela-media.js";
import { bareTelaCheckpoint, telaH3Input, telaInput, TELA_H3_MODEL, TELA_MAGI_MODEL, type TelaFamily } from "../runtime/tela-h3.js";
import { estimateH3Dimensions } from "../vendor/h3/runtime-params.js";
import { extractTelaLoras, readTelaLoraStack, type TelaLora } from "./tela-loras.js";
import { isMagi2Format } from "../server/magi2-prompts.js";
import type { WorkflowDetail } from "./store.js";

const SETTINGS_KEY = "tela.presets.v1";
const MAGI_UNIPC_MIGRATION_KEY = "tela.magi2.unipc_sampler_migration.v1";
const PREFIX = "tela-h3-preset-";
const MAGI_PREFIX = "tela-magi2-preset-";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const telaPresetId = (workflow: string) => PREFIX + hash(workflow).slice(0, 24);
const telaCopyId = (source: string, copyKey: string, family: TelaFamily = "h3") => (family === "magi2" ? MAGI_PREFIX : PREFIX) + hash(JSON.stringify([source, copyKey])).slice(0, 24);
export const telaPresetFamily = (id: string): TelaFamily | undefined =>
    /^tela-magi2-preset-[a-f0-9]{24}$/.test(id) ? "magi2" : /^tela-h3-preset-[a-f0-9]{24}$/.test(id) ? "h3" : undefined;
export const isTelaPresetId = (id: string) => telaPresetFamily(id) !== undefined;
/** 所有可能的 Tela 执行目标：H3 / MAGI-2 裸模型 id 与两族预设。 */
export const isTelaTargetId = (id: string) => isTelaPresetId(id) || id === TELA_H3_MODEL || id === TELA_MAGI_MODEL;
export const telaTargetFamily = (id: string): TelaFamily | undefined =>
    telaPresetFamily(id) ?? (id === TELA_MAGI_MODEL ? "magi2" : id === TELA_H3_MODEL ? "h3" : undefined);

type Param = "negative_prompt" | "size" | "seconds" | "frames" | "fps" | "seed" | "steps" | "cfg" | "audio" | "sampler" | "knots" | "preview" | "ref_image_size";
export type TelaPresetDefaults = Partial<Record<Param, string | number>>;
type Snapshot = { id: string; title: string; sourceWorkflow: string; copyKey?: string; family?: TelaFamily; defaults: TelaPresetDefaults; frameSlots?: TelaFrame[]; sourceCheckpoints?: string[]; sourceCheckpointKey?: string; sourceLoraKey?: string; checkpoint?: string; loras?: TelaLora[]; llm?: WorkflowLlmConfig };
export type TelaPreset = Snapshot & { createdAt: string; updatedAt: string };
type GraphNode = { class_type?: string; inputs?: Record<string, unknown> };
type Graph = Record<string, GraphNode>;
export const TELA_NATIVE_H3_TYPES = new Set(["NanFengH3MultiReferenceGeneratorV15", "NanFengH3MultiReferenceGeneratorV17", "InfiniteCanvasH3ConfirmedGeneratorV15"]);
const nativeTypes = TELA_NATIVE_H3_TYPES;
const expandedTypes = new Set(["MiniMaxH3ReferenceToVideo", "MiniMaxH3ReferenceToVideo2", "MiniMaxH3ImageToVideo", "MiniMaxH3AudioConditioningT8", "JZL_MiniMaxH3ReferenceToVideo2"]);
const videoOutput = /^(?:SaveVideo.*|PreviewVideo.*|NanFengSaveVideo.*|CreateVideo|VHS_VideoCombine.*|.*VideoCombine)$/i;
const sameValues = (values: unknown[]) => {
    const found = values.filter(value => value !== undefined && value !== null && value !== "");
    return found.length && found.every(value => String(value) === String(found[0])) ? found[0] : undefined;
};

/** Detect an H3 video output by executable graph structure, not by workflow file name. */
function videoRoots(graph: Graph, declared?: string[]) {
    const roots = (declared?.length ? declared.map(String) : Object.keys(graph))
        .filter(id => videoOutput.test(graph[id]?.class_type ?? ""));
    // A selected native output is also valid; save/output nodes are not required around it.
    const direct = (declared?.length ? declared.map(String) : Object.keys(graph))
        .filter(id => nativeTypes.has(graph[id]?.class_type ?? ""));
    if (declared?.length) return [...roots, ...direct];
    // CreateVideo only packages frames; when a terminal output exists, an unrelated
    // or unselected CreateVideo branch must not be mistaken for a second render.
    const outputs = roots.filter(id => graph[id].class_type !== "CreateVideo");
    return outputs.length ? outputs : roots.length ? roots : direct;
}

// Non-video operations can contain a temporary SaveVideo on the way to a
// selected still (for example the bundled R2I workflow). Preserve metadata-free
// imports and other custom labels: only an explicit conflicting purpose vetoes.
const nonVideoOperation = (operation?: string) => new Set(["image", "image-edit", "image-generation", "text-to-image", "image-to-image",
    "tts", "text-to-speech"]).has((operation ?? "").trim().toLowerCase().replace(/_/g, "-"));

export function isH3VideoWorkflow(graph: Record<string, unknown>, declared?: string[], fields: WorkflowField[] = [], operation?: string) {
    if (nonVideoOperation(operation)) return false;
    const api = graph as Graph;
    const used = inspectTelaGraph(api, videoRoots(api,declared),fields).active;
    return [...used.keys()].some(id => expandedTypes.has(api[id]?.class_type ?? "") || nativeTypes.has(api[id]?.class_type ?? ""));
}

function validDefault(key: Param, value: unknown, family: TelaFamily = "h3"): string | number | undefined {
    if (value === undefined || value === null || value === "") return;
    try {
        // One source of truth: presets go through the same validation as a video request.
        if (key === "ref_image_size") return normalizeTelaRefImageSize(value);
        const validated = telaInput({ prompt: "(validation)", [key]: value }, [], [], undefined, undefined, family)[key === "negative_prompt" ? "prompt-neg" : key];
        if (key === "audio" && validated === "forced") return; // A forced audio reference must be provided again on use.
        if (key === "preview" && typeof validated === "boolean") return validated ? "on" : "off";
        if (typeof validated === "number" || typeof validated === "string") return validated;
    } catch { /* Unsupported local settings never become a saved Tela default. */ }
}

const weightName = (value: unknown): string | undefined => {
    if (typeof value !== "string") return;
    const name = value.trim().split(/[\\/]/).pop();
    return name && /^[^\x00-\x1f]{1,250}\.(safetensors|ckpt|pt|gguf)$/i.test(name) ? name : undefined;
};
const weightStem = (value: string) => (weightName(value) ?? value).replace(/\.safetensors$/i, "").toLowerCase();
export function matchTelaCheckpoint(sources: string[], candidates: string[]) {
    const names = new Set(sources.map(weightStem));
    if (names.size !== 1) return;
    const matches = candidates.filter(id => names.has(weightStem(id)));
    return matches.length === 1 ? matches[0] : undefined;
}

/** The preset owns its parser configuration, independently of the source graph. */
export function normalizeTelaLlm(raw: unknown): WorkflowLlmConfig {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("LLM 配置必须是对象");
    const value = raw as Record<string, unknown>;
    if (typeof value.enabled !== "boolean") throw new Error("LLM 开关必须为布尔值");
    const result: WorkflowLlmConfig = { enabled: value.enabled };
    for (const key of ["model", "instructions"] as const) {
        if (value[key] === undefined || value[key] === "") continue;
        if (typeof value[key] !== "string" || value[key].length > (key === "model" ? 512 : 5000)) throw new Error("LLM " + key + " 格式无效");
        result[key] = value[key];
    }
    for (const [key, min, max] of [["timeoutMs", 1000, 600000], ["maxOutputTokens", 1, 32768]] as const) {
        const n = value[key];
        if (n === undefined) continue;
        if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw new Error("LLM " + key + " 超出范围");
        result[key] = n;
    }
    if (value.reasoningEffort !== undefined && value.reasoningEffort !== "") {
        if (typeof value.reasoningEffort !== "string" || !["off","minimal","low","medium","high"].includes(value.reasoningEffort)) throw new Error("LLM 思考等级无效");
        result.reasoningEffort = value.reasoningEffort;
    }
    if (value.promptFormat !== undefined && value.promptFormat !== "") {
        if (!["ref2va","t2va","i2va","fl2va","l2va"].includes(String(value.promptFormat)) && !isMagi2Format(value.promptFormat)) throw new Error("LLM 提示词格式无效");
        result.promptFormat = value.promptFormat as WorkflowLlmConfig["promptFormat"];
    }
    return result;
}
function readTelaLlm(raw: unknown): WorkflowLlmConfig | undefined {
    if (raw === undefined || raw === null) return;
    try { return normalizeTelaLlm(raw); } catch { return; }
}

const NEVER_COPIED = "提示词及参考素材文件、文本编码器与 VAE、二采、超分及其他 ComfyUI 节点设置不迁移；需要时在 Tela 请求中重选参考素材。";

export function previewTelaPreset(detail: WorkflowDetail, workflow: Record<string, unknown>, current?: TelaPreset) {
    if (nonVideoOperation(detail.config.operation)) throw new Error("当前工作流声明的输出不是视频，不能转为 Tela 视频预设。");
    const graph = workflow as Graph;
    const roots = videoRoots(graph, detail.config.outputNodes);
    const view = inspectTelaGraph(graph, roots, detail.config.fields);
    const active = new Set(view.active.keys());
    for (const id of active) {
        const key = view.switchKey(id);
        if (key === null) throw new Error("节点 " + id + " 的开关无法由保存值确定，不能猜测活动分支。");
        if (key && !Object.hasOwn(graph[id]?.inputs ?? {}, key)) throw new Error("节点 " + id + " 的活动开关分支 " + key + " 没有输入。");
    }
    const h3 = [...active].filter(id => expandedTypes.has(graph[id]?.class_type ?? "") || nativeTypes.has(graph[id]?.class_type ?? ""));
    if (!h3.length) throw new Error("仅支持已保存的 H3 视频工作流。");
    const literal = view.scalar;
    const nodeValue = (id: string, input: string) => literal(view.input(id, input));
    // Only scalar fields on the output path may supply defaults. No heuristics on
    // unrelated/custom inputs and no execution of derived expressions.
    const fields = detail.config.fields.filter(field => active.has(String(field.node))
        && !!graph[String(field.node)]?.inputs && Object.hasOwn(graph[String(field.node)].inputs!, field.input)
        && !field.derive && ["number", "slider", "dropdown"].includes(field.type));
    const fieldValue = (field: WorkflowField) => field.default ?? nodeValue(String(field.node), field.input);
    const role = (key: string) => sameValues(fields.filter(field => field.role === key).map(fieldValue));
    const fromH3 = (...keys: string[]) => sameValues(h3.map(id => keys.map(key => nodeValue(id, key)).find(value => value !== undefined)));
    const fromType = (classType: string, input: string) =>
        sameValues([...active].filter(id => graph[id]?.class_type === classType).map(id => nodeValue(id, input)));
    const nativeSize = estimateH3Dimensions({ aspectRatio: fromH3("画面比例"), megapixels: fromH3("百万像素") });
    const width = role("width") ?? fromH3("width") ?? nativeSize?.width;
    const height = role("height") ?? fromH3("height") ?? nativeSize?.height;
    const chosenSize = role("size_option");
    const size = typeof chosenSize === "string"
        ? /^\s*(\d{2,4})\s*[x×]\s*(\d{2,4})(?!\d)/i.exec(chosenSize)?.slice(1, 3).join("x") ?? chosenSize
        : width != null && height != null ? `${width}x${height}` : undefined;

    const duration = detail.config.durationTarget;
    const targetValue = duration && active.has(duration.nodeId)
        ? fields.find(field => String(field.node) === duration.nodeId && field.input === duration.input)?.default
            ?? nodeValue(duration.nodeId, duration.input)
        : undefined;
    // The built-in expanded graph wires a recognized H3 duration-to-frame widget into length.
    const builtInSeconds = sameValues(h3.map(id => {
        const link = graph[id]?.inputs?.length;
        const node = Array.isArray(link) && Object.hasOwn(graph, String(link[0])) ? graph[String(link[0])] : undefined;
        const expression = node?.inputs?.expression;
        return node?.class_type === "ComfyMathExpression" && typeof expression === "string"
            && /^max\(5,round\(a\*24\)\)\+\(5-\(max\(5,round\(a\*24\)\)%17\)\)%17$/.test(expression.replace(/\s/g, ""))
            ? nodeValue(String((link as unknown[])[0]), "values.a") : undefined;
    }));
    const seconds = duration?.unit === "seconds" && targetValue !== undefined ? targetValue
        : duration?.unit === "frames" && targetValue !== undefined ? undefined
        : role("duration") ?? fromH3("时长秒", "seconds", "duration") ?? builtInSeconds;
    const frames = duration?.unit === "frames" && targetValue !== undefined ? targetValue : role("frames") ?? fromH3("length", "frames", "num_frames");
    const nativeSeedMode = fromH3("固定随机种子");
    const defaults: TelaPresetDefaults = {};
    // Preview is a Tela-only choice, not a parameter derived from the ComfyUI graph.
    if (current?.defaults.preview !== undefined) defaults.preview = current.defaults.preview;
    const warnings: string[] = [];
    function add(key: Param, input: unknown, label: string) {
        const value = validDefault(key, input);
        if (value !== undefined) defaults[key] = value;
        else if (input !== undefined && input !== null && input !== "") warnings.push(`${label}不符合 Tela 要求，使用 Tela 默认值。`);
    }
    add("size", size, "原尺寸");
    if (size === undefined && (width !== undefined || height !== undefined || fromH3("画面比例") !== undefined)) {
        warnings.push("原尺寸依赖输入素材或未完整指定，使用 Tela 默认尺寸。");
    }
    if (seconds !== undefined) add("seconds", seconds, "原时长");
    if (defaults.seconds === undefined) add("frames", frames, "原帧数");
    add("seed", role("seed") ?? (nativeSeedMode === false ? -1 : fromH3("随机种子", "seed") ?? fromType("RandomNoise", "noise_seed")), "原种子");
    add("steps", role("steps") ?? fromH3("采样步数", "steps") ?? fromType("BasicScheduler", "steps"), "原采样步数");
    // A saved manual choice is a Tela preset override. Otherwise inherit a
    // single unambiguous mode from active H3 consumers, never inactive branches.
    const refModes = h3.map(id => {
        const keys = ["ref_image_size", "参考图尺寸"];
        return fields.find(field => String(field.node) === id && keys.includes(field.input))?.default
            ?? keys.map(key => nodeValue(id, key)).find(value => value !== undefined);
    }).filter(value => value !== undefined && value !== null && value !== "");
    if (current?.defaults.ref_image_size !== undefined) {
        add("ref_image_size", current.defaults.ref_image_size, "参考图尺寸模式");
    } else if (refModes.length && new Set(refModes).size > 1) {
        warnings.push("活动 H3 节点的参考图尺寸模式不一致，未迁移；请在 Tela 预设中选择。");
    } else {
        add("ref_image_size", refModes[0], "原参考图尺寸模式");
    }
    add("audio", role("audio") ?? fromH3("audio", "音频模式"), "原音频模式");
    const fps = role("fps") ?? fromType("CreateVideo", "fps") ?? fromType("VHS_VideoCombine", "frame_rate");
    if (fps !== undefined && Number(fps) !== 24) warnings.push("Tela 固定使用 24 fps；原帧率未迁移。");
    if (fromH3("启用锁音频") === true || fromH3("开启音频驱动模式") === true) warnings.push("锁音频/音频驱动不迁移；如需音频条件，请在生成请求中提供。");
    // Audio used for conditioning is not necessarily the output soundtrack. Only
    // report a lost mux when the video packer's *audio* socket uses an input file.
    const externallyMuxed = [...active].some(id => {
        if (!/^(?:CreateVideo|VHS_VideoCombine.*)$/.test(graph[id].class_type ?? "")) return false;
        const at = view.source(view.input(id, "audio"));
        if (!at) return false;
        const type = graph[at[0]].class_type;
        if (type === "LoadAudio" && at[1] === 0) return true;
        if (type !== "GetVideoComponents" || at[1] !== 1) return false;
        const video = view.source(view.input(at[0], "video"));
        return !!video && video[1] === 0 && graph[video[0]].class_type === "LoadVideo";
    });
    if (externallyMuxed) warnings.push("原工作流把输入素材的原音轨直接合入成片。Tela 预设不会保留这条音轨；需要原声时，请在生成后重新合并原音轨。");
    const frameSlots = telaFrameSlots(graph, h3, view, nativeTypes);
    const sampling = telaSampling(graph, view, nativeTypes, warnings);
    add("cfg", sampling.cfg, "原提示词引导强度");
    if (Number(defaults.cfg) > 1) warnings.push("原 CFG 大于 1。负面提示词不会从源工作流复制，请在请求中提供或确认 Tela 已配置。");
    if (sampling.sampler) add("sampler", sampling.sampler, "原采样器");
    if (sampling.knots) { delete defaults.steps; add("knots", sampling.knots, "原 Sigma 序列"); }
    const loras = extractTelaLoras(graph, roots, nativeTypes, detail.config.fields, view);
    warnings.push(...loras.warnings, NEVER_COPIED);
    const paths = loras.checkpointValues.map(value => typeof value === "string" && weightName(value)
        ? value.trim().replace(/\\/g, "/") : undefined);
    const knownPaths = [...new Set(paths.filter((p): p is string => p !== undefined))];
    if (knownPaths.length > 1) throw new Error("不同出片分支使用不同采样模型，不能转为一个 Tela 预设。");
    const knownModel = paths.length && paths.every(p => p !== undefined) ? knownPaths[0] : undefined;
    if (!knownModel) warnings.push("无法从采样模型输入确定原 checkpoint；绑定前请手动核对 Tela 模型。");
    const sourceCheckpoints = knownModel ? [weightName(knownModel)!] : [];
    // A changed subdirectory can point to different weights under the very same
    // basename. Bind previous selections and preview revisions to source identity
    // without publishing ComfyUI's private directory paths.
    // An opaque/custom model source still permits an explicit manual mapping.
    // Reuse it while the source is identical, but don't assume changes to the
    // source graph or its saved parameters are unrelated to that opaque model.
    const sourceCheckpointKey = knownModel ? hash(JSON.stringify(["file", knownModel]))
        : hash(JSON.stringify(["unresolved", roots, graph, detail.config.fields]));
    const sourceLoraKey = loras.sourceLoraPaths.length ? hash(JSON.stringify(loras.sourceLoraPaths)) : undefined;
    const llm = current?.llm ?? readTelaLlm(detail.config.llm);
    const preset: Snapshot = { ...(llm ? { llm } : {}), frameSlots, sourceCheckpointKey, ...(sourceLoraKey ? {sourceLoraKey} : {}), ...(sourceCheckpoints.length ? { sourceCheckpoints } : {}), id: telaPresetId(detail.name), title: `${detail.config.title || detail.name} · Tela`, sourceWorkflow: detail.name, defaults, loras: loras.stack };
    return { preset, warnings, current, revision: hash(JSON.stringify([preset, warnings, current ?? null])) };
}

/** Never merge preset parameters that conflict with a request's alternative form. */
export function withTelaPresetDefaults(body: Record<string, unknown>, defaults: TelaPresetDefaults = {}) {
    const merged = { ...defaults };
    if (body.steps !== undefined || body.knots !== undefined) { delete merged.steps; delete merged.knots; }
    if (body.width !== undefined || body.height !== undefined) delete merged.size;
    if (body.seconds !== undefined || body.frames !== undefined) {
        delete merged.seconds;
        delete merged.frames;
    }
    if (["negative_prompt","prompt_neg","prompt-neg"].some(key => body[key] !== undefined)) delete merged.negative_prompt;
    const result = { ...merged, ...body };
    // Empty model-field selection is the absence of a request override. Explicit
    // false remains meaningful; null explicitly inherits the service setting.
    if (body.preview === "") { if (defaults.preview === undefined) delete result.preview; else result.preview = defaults.preview; }
    if (body.ref_image_size === "") {
        if (defaults.ref_image_size === undefined) delete result.ref_image_size;
        else result.ref_image_size = defaults.ref_image_size;
    }
    return result;
}

export function listTelaPresets(settings: SettingStore): TelaPreset[] {
    const value = settings.get(SETTINGS_KEY);
    if (!Array.isArray(value)) return [];
    const keys = ALL_PARAMS;
    return value.flatMap((row): TelaPreset[] => {
        if (!row || typeof row.id !== "string" || typeof row.sourceWorkflow !== "string"
            || typeof row.title !== "string" || typeof row.createdAt !== "string" || typeof row.updatedAt !== "string"
            || !row.defaults || typeof row.defaults !== "object" || Array.isArray(row.defaults)) return [];
        const family: TelaFamily = row.family === "magi2" || row.id.startsWith(MAGI_PREFIX) ? "magi2" : "h3";
        if (family === "magi2") {
            if (telaPresetFamily(row.id) !== "magi2") return [];
        } else if (row.id !== (typeof row.copyKey === "string" && /^[a-f0-9-]{36}$/.test(row.copyKey)
                ? telaCopyId(row.sourceWorkflow, row.copyKey) : telaPresetId(row.sourceWorkflow))) return [];
        const defaults: TelaPresetDefaults = {};
        for (const key of keys) {
            // Historical presets may contain a sampler accepted by the former global
            // allowlist. Keep it visible until the user explicitly replaces it.
            // Native submission / saving still rejects incompatible samplers.
            const normalized = validDefault(key, row.defaults[key], key === "sampler" ? "h3" : family);
            if (normalized !== undefined && (key !== "frames" || defaults.seconds === undefined)) defaults[key] = normalized;
        }
        if (defaults.knots !== undefined) delete defaults.steps;
        const frameSlots: TelaFrame[] | undefined = Array.isArray(row.frameSlots) && row.frameSlots.every((k:unknown) => k === "first_frame" || k === "last_frame")
            ? (["first_frame","last_frame"] as const).filter(k => row.frameSlots.includes(k)) : undefined;
        const loras = readTelaLoraStack(row.loras);
        const checkpoint = bareTelaCheckpoint(row.checkpoint);
        const llm = readTelaLlm(row.llm);
        return [{ id: row.id, title: row.title, sourceWorkflow: row.sourceWorkflow, ...(row.copyKey ? { copyKey: row.copyKey } : {}), ...(family === "magi2" ? { family } : {}), defaults, ...(frameSlots ? {frameSlots} : {}), ...(loras === undefined ? {} : { loras }),
            ...(Array.isArray(row.sourceCheckpoints) ? { sourceCheckpoints: [...new Set<string>(row.sourceCheckpoints.map(weightName).filter(Boolean))] } : {}),
            ...(typeof row.sourceCheckpointKey === "string" && /^[a-f0-9]{64}$/.test(row.sourceCheckpointKey) ? {sourceCheckpointKey: row.sourceCheckpointKey} : {}),
            ...(typeof row.sourceLoraKey === "string" && /^[a-f0-9]{64}$/.test(row.sourceLoraKey) ? {sourceLoraKey: row.sourceLoraKey} : {}),
            ...(checkpoint ? { checkpoint } : {}), ...(llm ? { llm } : {}),
            createdAt: row.createdAt, updatedAt: row.updatedAt }];
    });
}

/** One-time, field-scoped update for existing MAGI-2 presets. */
export function migrateMagi2PresetSamplersToUniPc(settings: SettingStore): number {
    if (settings.get(MAGI_UNIPC_MIGRATION_KEY) === true) return 0;
    const value = settings.get(SETTINGS_KEY);
    let changed = 0;
    if (Array.isArray(value)) {
        const updatedAt = new Date().toISOString();
        const rows = value.map(raw => {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
            const row = raw as Record<string, unknown>;
            const magi2 = row.family === "magi2" || typeof row.id === "string" && row.id.startsWith(MAGI_PREFIX);
            if (!magi2 || !row.defaults || typeof row.defaults !== "object" || Array.isArray(row.defaults)) return raw;
            const defaults = row.defaults as Record<string, unknown>;
            if (defaults.sampler === "unipc") return raw;
            changed++;
            return { ...row, defaults: { ...defaults, sampler: "unipc" }, updatedAt };
        });
        if (changed) settings.set(SETTINGS_KEY, rows);
    }
    settings.set(MAGI_UNIPC_MIGRATION_KEY, true);
    return changed;
}

export function saveTelaPreset(settings: SettingStore, snapshot: Snapshot, rows: TelaPreset[]) {
    const existing = rows.find(row => row.id === snapshot.id);
    if (existing && hash(JSON.stringify([existing.defaults, existing.frameSlots, existing.title, existing.sourceCheckpoints, existing.sourceCheckpointKey, existing.sourceLoraKey, existing.checkpoint, existing.loras, existing.family, existing.llm])) === hash(JSON.stringify([snapshot.defaults, snapshot.frameSlots, snapshot.title, snapshot.sourceCheckpoints, snapshot.sourceCheckpointKey, snapshot.sourceLoraKey, snapshot.checkpoint, snapshot.loras, snapshot.family, snapshot.llm]))) return existing;
    const now = new Date().toISOString();
    const saved = { ...snapshot, createdAt: existing?.createdAt ?? now, updatedAt: now };
    settings.set(SETTINGS_KEY, [...rows.filter(row => row.id !== snapshot.id), saved]);
    return saved;
}

/** A native workflow has no ComfyUI graph. Its synthetic source identity is
 * immutable and is only used to derive a stable, independent preset ID. */
export function createNativeTelaPreset(settings: SettingStore, raw: Record<string, unknown>, checkpoints: readonly string[], reservedIds: ReadonlySet<string> = new Set()): TelaPreset {
    const family = raw.family;
    if (family !== "h3" && family !== "magi2") throw new Error("选择 H3 或 MAGI-2 模型家族");
    if (typeof raw.title !== "string" || !raw.title.trim() || raw.title.trim().length > 200) throw new Error("预设名称必须是 1–200 个字符");
    const checkpoint = typeof raw.checkpoint === "string" ? bareTelaCheckpoint(raw.checkpoint) : undefined;
    if (!checkpoint || !checkpoints.includes(checkpoint)) throw new Error("请选择已核验的当前家族模型");
    const rows = listTelaPresets(settings);
    let sourceWorkflow: string, id: string;
    do {
        sourceWorkflow = "native/tela/" + family + "/" + randomUUID();
        id = (family === "magi2" ? MAGI_PREFIX : PREFIX) + hash(sourceWorkflow).slice(0,24);
    } while (reservedIds.has(id) || rows.some(row => row.id === id));
    const defaults = normalizeTelaPresetDefaults(raw.defaults ?? (family === "magi2"
        ? {size:"608x352", seconds:1, fps:12.5,steps:8,audio:"none",sampler:"unipc"}
        : {size:"1280x704",seconds:6}), family);
    const llm = raw.llm === undefined ? {enabled:false} : normalizeTelaLlm(raw.llm);
    const loras = raw.loras === undefined ? [] : readTelaLoraStack(raw.loras);
    if (!loras) throw new Error("LoRA 栈格式无效");
    return saveTelaPreset(settings, {id,title:raw.title.trim(),sourceWorkflow,...(family==="magi2"?{family}:{}),checkpoint,defaults,frameSlots:[],loras,llm}, rows);
}

/** Clone a saved native Tela preset, preserving its actual ComfyUI provenance.
 * A fresh independent model ID must not overwrite the source conversion or its routes. */
export function duplicateTelaPreset(settings: SettingStore, id: string, title: unknown, reservedIds: ReadonlySet<string> = new Set()): TelaPreset | undefined {
    const rows = listTelaPresets(settings);
    const source = rows.find(row => row.id === id);
    if (!source) return;
    if (title !== undefined && (typeof title !== "string" || title.trim().length > 200)) throw new Error("预设名称必须是 1–200 个字符");
    const base = (typeof title === "string" && title.trim()) || source.title.slice(0, 197) + " 副本";
    let uniqueTitle = base;
    for (let i = 2; rows.some(row => row.title === uniqueTitle); i++) {
        const suffix = ` (${i})`;
        uniqueTitle = base.slice(0, 200 - suffix.length) + suffix;
    }
    const family: TelaFamily = source.family === "magi2" ? "magi2" : "h3";
    let copyKey: string, copyId: string;
    do { copyKey = randomUUID(); copyId = telaCopyId(source.sourceWorkflow, copyKey, family); }
    while (reservedIds.has(copyId) || rows.some(row => row.id === copyId));
    const { createdAt: _created, updatedAt: _updated, ...snapshot } = source;
    return saveTelaPreset(settings, { ...structuredClone(snapshot), id: copyId, copyKey, title: uniqueTitle }, rows);
}

export function removeTelaPreset(settings: SettingStore, id: string) {
    const rows = listTelaPresets(settings);
    const next = rows.filter(preset => preset.id !== id);
    if (next.length === rows.length) return false;
    settings.set(SETTINGS_KEY, next);
    return true;
}

const PARAM_LABELS: Record<Param, string> = {
    negative_prompt: "负面提示词",
    size: "尺寸", seconds: "时长（秒）", frames: "帧数", fps: "帧率", seed: "种子", steps: "采样步数",
    cfg: "提示词引导强度（CFG）", audio: "音频模式", sampler: "采样器", knots: "Sigma 序列", preview: "生成中预览", ref_image_size: "参考图尺寸模式",
};
const ALL_PARAMS: Param[] = ["negative_prompt","size", "seconds", "frames", "fps", "seed", "steps", "cfg", "audio", "sampler", "knots", "preview", "ref_image_size"];

/** 手动编辑默认参数时同样走请求级校验，避免保存后生成才发现无效值。 */
export function normalizeTelaPresetDefaults(raw: unknown, family: TelaFamily = "h3"): TelaPresetDefaults {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("默认参数必须是对象");
    const source = raw as Record<string, unknown>;
    for (const key of Object.keys(source)) {
        if (!ALL_PARAMS.includes(key as Param)) throw new Error("不支持的默认参数：" + key);
    }
    const normalized: TelaPresetDefaults = {};
    for (const key of ALL_PARAMS) {
        const value = source[key];
        if (value === undefined || value === null || value === "") continue;
        const valid = validDefault(key, value, family);
        if (valid === undefined) throw new Error(`${PARAM_LABELS[key]}不符合 Tela 要求（${String(value)}）`);
        normalized[key] = valid;
    }
    if (normalized.seconds !== undefined && normalized.frames !== undefined) throw new Error("时长（秒）和帧数只能指定一项");
    if (normalized.steps !== undefined && normalized.knots !== undefined) throw new Error("采样步数和 Sigma 序列只能指定一项");
    telaInput({ prompt: "(validation)", ...normalized }, [], [], undefined, undefined, family);
    return normalized;
}

export type TelaPresetPatch = {
    title?: unknown;
    checkpoint?: unknown;
    defaults?: unknown;
    loras?: unknown;
    llm?: unknown;
};

/** 编辑已有 Tela 预设。返回 undefined 表示 ID 不存在；校验失败抛 Error。 */
export function editTelaPreset(settings: SettingStore, id: string, patch: TelaPresetPatch, checkpoints?: string[]): TelaPreset | undefined {
    const rows = listTelaPresets(settings);
    const current = rows.find(row => row.id === id);
    if (!current) return undefined;
    const family: TelaFamily = current.family === "magi2" ? "magi2" : "h3";
    const next: TelaPreset = { ...current };
    if (patch.title !== undefined) {
        if (typeof patch.title !== "string" || !patch.title.trim() || patch.title.trim().length > 200) {
            throw new Error("预设名称必须是 1–200 个字符");
        }
        next.title = patch.title.trim();
    }
    if (patch.checkpoint !== undefined) {
        if (typeof patch.checkpoint !== "string") throw new Error("绑定模型必须是字符串");
        if (!patch.checkpoint.trim()) delete next.checkpoint;
        else {
            // Tela 只接受裸文件名（带路径会返回 HTTP 400），旧工作流的 "H3\\xxx.safetensors"
            // 目录前缀在此剥离并落库为裸名；basename 仍必须真实存在于 Tela 的 H3 目录。
            const bare = bareTelaCheckpoint(patch.checkpoint);
            if (!bare || /[\x00-\x1f]/.test(bare)) throw new Error("绑定模型必须是裸文件名");
            if (bare !== current.checkpoint && checkpoints && !checkpoints.includes(bare)) throw new Error(family === "magi2"
                ? "所选模型不在 MAGI-2 Tela 模型目录中" : "所选模型不在 Tela 的 H3 模型目录中（ComfyUI 本地模型不能被 Tela 直接加载）");
            next.checkpoint = bare;
        }
    }
    if (patch.defaults !== undefined) next.defaults = normalizeTelaPresetDefaults(patch.defaults, family);
    if (patch.loras !== undefined) {
        const loras = readTelaLoraStack(patch.loras);
        if (!loras) throw new Error("LoRA 栈格式无效：仅支持不重复的裸 .safetensors 文件名和有效数值强度");
        next.loras = loras;
    }
    if (patch.llm !== undefined) next.llm = normalizeTelaLlm(patch.llm);
    if (JSON.stringify([current.title, current.checkpoint, current.defaults, current.loras, current.llm])
        === JSON.stringify([next.title, next.checkpoint, next.defaults, next.loras, next.llm])) return current;
    next.updatedAt = new Date().toISOString();
    settings.set(SETTINGS_KEY, rows.map(row => row.id === id ? next : row));
    return next;
}
