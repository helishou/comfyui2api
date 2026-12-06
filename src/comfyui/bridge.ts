import { comfyWorkflowSwitch } from "./workflow-switch.js";
import { effectiveComfyOfflineGraceMs, effectiveComfyOfflinePollMs, effectiveSubmitAttempts, effectiveSubmitRetryMs, observeComfyOfflineRecovery } from "./offline-recovery.js";
import { effectiveProgressStallMs, isExecutionStalled, resolveProgressStallMs } from "./progress-watchdog.js";
import { ComfyExecutionClock, comfyTimeoutMessage, readComfyQueueState, resolveComfyTimeoutMs } from "./execution-clock.js";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { assertH3WorkflowContract, inspectH3Result } from '../canvas/h3-execution-contract.js';
import { spawn } from "node:child_process";
import fs from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { engineDirs } from "../dirs.js";
import type { RuntimeTask } from "../contracts.js";
import type { MediaStore, SettingStore, TaskPatch, TaskStore } from "../contracts.js";
import type { EngineEventBus } from "../events.js";
import { splitVideo } from "./video-segment.js";
import { buildMotionContextClip } from "./motion-context.js";
import { assertIndependentMediaRoot, comfyInputName, copyComfyInput, resolveComfyRoot } from "./local-root.js";
import { normalizeH3Params, resolveH3Seed, clampH3LoraStrength, estimateH3Dimensions } from "../vendor/h3/runtime-params.js";
import { H3_VIDEO_RATIOS } from "../vendor/h3/node-factory.js";
import { assertH3LatentUpscalerReady } from "./h3-latent-upscaler-preflight.js";
import { H3_CONTINUATION_NODE_ID, h3ContinuationFolder, stageH3ContinuationSeed, type H3ContinuationIdentity } from "./continuation-seed.js";
import { listLocalLoras } from "./local-lora-catalog.js";
import { durationToFrames } from "../workflows/duration.js";
import { createLogger } from "../logger.js";
import { watchSlowOperation } from "../runtime/slow-operation.js";
import { mediaToolPath } from "../runtime/media-tools.js";
import { holdUnknownSubmission, isDefiniteRejection, notSentCode, notSentDiagnostic, readSubmission, submissionDecision, writeSubmission } from "../runtime/submission-outcome.js";

let slowOperationLogger: ReturnType<typeof createLogger> | undefined;

/** ComfyUI Bridge 的总后台侧依赖：任务走 task store，URL 走 setting store。 */
export type ComfyUiDeps = {
    tasks: TaskStore;
    settings: SettingStore;
    media: MediaStore;
    events?: EngineEventBus;
    onTaskTerminal?: (task: RuntimeTask) => void | Promise<void>;
    h3Queue?: import("../runtime/h3-queue.js").H3ExecutionQueue;
};

export type ComfyPreset = { id: string; name: string; kind: "image" | "video" | "audio"; inputs: string[]; params: string[] };
export type ComfyModelCatalog = { models: string[]; loras: string[]; textEncoders: string[]; videoVaes: string[]; audioVaes: string[]; latentUpscaleModels: string[]; nanfeng?: Record<string, unknown[]>; refreshedAt: string; error?: string };

const NANFENG_H3_CLASS = "NanFengH3MultiReferenceGeneratorV15";

const PRESETS: ComfyPreset[] = [
    { id: "z-image", name: "Z-Image 文生图", kind: "image", inputs: ["prompt"], params: ["width", "height", "seed"] },
    { id: "flux2-klein", name: "Flux2-Klein 图生图", kind: "image", inputs: ["prompt", "references"], params: ["width", "height", "seed"] },
    { id: "flashvsr-1.1", name: "FlashVSR 视频修复", kind: "video", inputs: ["video"], params: ["scale", "longEdge"] },
    { id: "indextts-2.5", name: "IndexTTS 2.5 配音", kind: "audio", inputs: ["prompt", "referenceAudio"], params: ["language", "speed", "seed", "filenamePrefix"] },
    { id: "drama3-tts", name: "Drama3 文生音频", kind: "audio", inputs: ["prompt"], params: ["voice", "direction", "seed", "maxFrames", "chunkBytes", "filenamePrefix"] },
    { id: "minimax-h3", name: "H3导演台 视频生成", kind: "video", inputs: ["video", "references", "audios", "segments"], params: ["mode", "duration", "aspectRatio", "megapixels", "steps", "denoise", "seed", "modelName", "textEncoder", "textEncoderType", "textEncoderDevice", "videoVae", "audioVae", "precision", "sageAttention", "allowCompile", "sampler", "scheduler", "loraSlots", "dedicatedAttention", "reservedVramGb", "runtimeReserveEnabled", "uniBlockSwapEnabled", "uniBlockSwapBlocks", "latentUpscaleEnabled", "h3FirstSteps", "h3SecondSteps", "h3FullSigma", "v81ManualSigma", "latentUpscaleModel", "latentUpscaleMegapixels", "latentUpscaleAlign", "latentUpscalePrecision", "realtimePreviewEnabled", "realtimePreviewLongEdge", "realtimePreviewFrames", "realtimePreviewFps", "realtimePreviewJpegQuality", "rtxEnabled", "rtxResizeMode", "rtxScale", "rtxWidth", "rtxHeight", "rtxQuality", "faceRefineEnabled", "faceRefineDetector", "faceRefineConfidence", "faceRefineCropFactor", "faceRefineCanvasSize", "faceRefineDenoise", "faceRefineSteps", "faceRefineSampler", "faceRefineScheduler", "faceRefinePasteRegion", "faceRefineMaskDilation", "faceRefineFeather", "faceRefineColourMatch", "faceRefineBlend", "slaEnabled", "slaSparsity", "slaBlockSize", "slaMinSequence", "slaDenseLastSteps", "slaProtectAudio", "slaDenseSteps", "slaBackend", "slaDisableFp16Accum", "slaStabilizeMotion", "lockAudio", "audioDrive", "audioDriveFile", "audioDriveStart", "audioDriveEnd", "emptyFiveMinuteTimeline", "taeh3Enabled", "motionContextEnabled", "contextLength", "audioContextLength", "continuationTask", "continuationAudioRefineEnabled", "continuationSeamNoiseEnabled", "continuationSeamNoiseMode", "continuationSeamNoise", "continuationSeamNoiseSeed", "continuationSeamNoiseRamp", "continuationAudioDenoise", "continuationAudioSteps", "continuationAudioSampler", "continuationAudioScheduler", "trtVideoVaeEnabled", "trtDecoderEngine", "trtEncoderEngine", "dlssUpscaleMode", "dlssFrameInterpolationEnabled", "dlssVideoUpscaleMode", "dlssVideoRequireNeuralUpscaling", "dlssVideoNrPreset", "dlssVideoNrStyle", "dlssVideoNrIntensity", "dlssVideoLocalToneStrength", "dlssVideoLocalStructureStrength", "dlssVideoSkinStructureStrength", "dlssVideoAutomaticMask", "dlssVideoModelPreset", "dlssVideoEncodingQuality", "dlssVideoCodec", "dlssVideoContainer", "dlssVideoRename", "dlssVideoCustomSuffix", "dlssVideoHdrMode", "dlssVideoOutputDetailStrength", "dlssFgOutputFps", "dlssFgEngine", "dlssFgEncodingQuality", "dlssFgVideoCodec", "dlssFgContainer", "dlssFgRename", "dlssFgCustomSuffix", "dlssFgHdrMode", "erSolverType", "erMaxStage", "erEta", "erSNoise", "constantTriggerWord"] },
];

/** 从 ComfyUI 任务历史的状态对象中抽取可读的错误信息。
 * ComfyUI 节点执行失败时，status.messages 里含 ["execution_error", { node_id, node_type, exception_message, ... }]。 */
export function extractComfyErrorMessage(status: any): string {
    if (!status) return "ComfyUI 执行失败（无状态信息）";
    const messages: unknown[] = Array.isArray(status.messages) ? status.messages : [];
    for (const entry of messages) {
        if (Array.isArray(entry) && entry.length >= 2 && entry[0] === "execution_error") {
            const data = entry[1] as Record<string, unknown>;
            const where = data.node_type ? `节点 ${data.node_id ?? "?"} (${data.node_type})` : `节点 ${data.node_id ?? "?"}`;
            const msg = data.exception_message || data.exception_type || "未知错误";
            return `ComfyUI ${where} 报错：${msg}`;
        }
    }
    if (typeof status.status_str === "string") return `ComfyUI 执行失败（${status.status_str}）`;
    try { return `ComfyUI 执行失败：${JSON.stringify(status).slice(0, 1500)}`; } catch { return "ComfyUI 执行失败"; }
}

/**
 * 把 ComfyUI /prompt 回执里的 node_errors 排成可读的多行文本。
 * 保留 "Prompt outputs failed validation" 头部（上层 failureLayer 分类依赖 validation 关键字）；
 * 缺 class_type / errors、非对象、循环引用一律容错，最后回落成截断的原始 JSON。
 */
export function formatComfyNodeErrors(nodeErrors: unknown): string {
    const header = "Prompt outputs failed validation";
    const fallback = () => {
        try { return `${header}: ${JSON.stringify(nodeErrors).slice(0, 1500)}`; }
        catch { return `${header}: [node_errors 无法序列化]`; }
    };
    if (!nodeErrors || typeof nodeErrors !== "object" || Array.isArray(nodeErrors)) return fallback();
    try {
        const lines = Object.entries(nodeErrors as Record<string, unknown>).map(([id, raw]) => {
            const node = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
            const classType = node.class_type == null || node.class_type === "" ? "?" : String(node.class_type);
            const errors = Array.isArray(node.errors) ? node.errors : [];
            const detail = errors.map((entry) => {
                if (entry && typeof entry === "object") {
                    const item = entry as Record<string, unknown>;
                    return String(item.message || item.details || item.type || "");
                }
                return String(entry ?? "");
            }).filter(Boolean).join("; ");
            let extra = detail;
            if (!extra) {
                try { extra = JSON.stringify(raw).slice(0, 300); } catch { extra = "无错误详情"; }
            }
            return `${id}(${classType}): ${extra}`;
        });
        return lines.length ? `${header}:\n${lines.join("\n")}` : fallback();
    } catch {
        return fallback();
    }
}

/**
 * HTTP 非 200 的 details 文本：先试着按 JSON 解析，命中 node_errors 走排版；
 * 只有 error.message 时保留其校验头；解析失败回落原文。
 */
export function formatComfyPromptErrorDetails(details: string): string {
    if (!details) return "";
    try {
        const parsed = JSON.parse(details) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (parsed.node_errors !== undefined) return formatComfyNodeErrors(parsed.node_errors);
            const error = parsed.error;
            if (error && typeof error === "object") {
                const message = String((error as Record<string, unknown>).message ?? "");
                if (message) return message;
            }
        }
    } catch { /* 非 JSON 原文，照原样回传 */ }
    return details;
}

export type H3ActualSubmission = {
    promptId: string;
    seed?: number;
    seedMode?: "random" | "fixed";
    frames?: number;
    width?: number;
    height?: number;
    steps?: number;
    sampler?: string;
    scheduler?: string;
    loras?: Array<{ name: string; strength: number }>;
    attention?: string;
    sigma?: string;
    /**
     * 实际进入 prompt 图的媒体槽位（图片N/视频N/音频N）。
     * 之前只记模型/LoRA/步数/尺寸，导致「上一段成品被当成视频1 塞进来」这类
     * 隐式注入在 UI 的「实际提交配置」和生成日志里完全看不出来。
     */
    mediaInputs?: { images: string[]; videos: string[]; audios: string[] };
};

export type H3WatchdogState = { stalled: boolean; stagnantForMs: number; progress: number };

export function h3WatchdogState(now: number, lastActivityAt: number, timeoutMs: number, progress: number): H3WatchdogState {
    const stagnantForMs = Math.max(0, now - lastActivityAt);
    return { stalled: timeoutMs > 0 && stagnantForMs >= timeoutMs, stagnantForMs, progress };
}

export type H3LivePreview = { promptId: string; dataUrl: string; step?: number; total?: number; mime?: string };

/** 只接受目标 promptId 的历史记录；绝不按时间猜测其他任务的输出。 */
export function exactHistoryEntry(history: Record<string, any>, promptId: string): Record<string, any> | undefined {
    return history[promptId];
}

export function attachH3ActualSubmission(result: Record<string, any>, actualSubmission: H3ActualSubmission | undefined, promptId: string) {
    return actualSubmission ? { ...result, actualSubmission: { ...actualSubmission, promptId } } : result;
}

/** 从最终 API prompt 图提取审计值，避免日志只反映 UI 的原始字段。 */
export function summarizeH3Workflow(workflow: Record<string, any>, promptId: string): H3ActualSubmission {
    const nodes = Object.values(workflow) as Array<{ class_type?: string; inputs?: Record<string, any> }>;
    const native = nodes.find((node) => node.class_type === NANFENG_H3_CLASS || node.class_type === "InfiniteCanvasH3ConfirmedGeneratorV15")?.inputs;
    if (native) {
        const requestedRatio = String(native["画面比例"] || "16:9");
        const ratio = normalizeH3AspectRatio(requestedRatio);
        const megapixels = Number(native["百万像素"] || 0.4);
        // V15 一采与原生 resolution_from_megapixels 一致：1024² 为 1MP，宽高各自按 32px 取整。
        const firstPass = h3V15FirstPassDimensions(ratio, megapixels);
        const loras = Array.from({ length: 8 }, (_, index) => ({ name: String(native[`LoRA${index + 1}`] || ""), strength: Number(native[`LoRA${index + 1}强度`] ?? 1), enabled: native[`LoRA${index + 1}启用`] === true })).filter((item) => item.enabled && item.name && item.name !== "未选择").map(({ name, strength }) => ({ name, strength }));
        const manual = native["启用H3潜空间放大二采"] === true || native["V81一采使用手动Sigma"] === true ? native["H3完整Sigma序列"] : native["西格玛模式"] === "手动序列" ? native["手动西格玛"] : "";
        const mediaInputs = { images: pickNativeSlots(native, "图片", 9), videos: pickNativeSlots(native, "视频", 3), audios: pickNativeSlots(native, "音频", 3) };
        const dedicatedAttention = String(native["H3专用注意力"] || "");
        const attention = native["启用H3 SLA"] === true
            ? "H3 SLA"
            : dedicatedAttention === "H3专用Sage加速"
                ? dedicatedAttention
                : String(native.SageAttention || dedicatedAttention || "disabled");
        const sigmaValues = manual ? String(manual).match(/[-+]?(?:\d*\.)?\d+(?:[eE][-+]?\d+)?/g) : null;
        const steps = native.checkpoint_phase === "first" ? Number(native["H3一采步数"] || 6)
            : native.checkpoint_phase === "second" ? Number(native["H3二采步数"] || 4)
                : sigmaValues && sigmaValues.length >= 2 ? sigmaValues.length - 1 : Number(native["采样步数"] || 0);
        return { promptId, seed: Number(native["随机种子"]), seedMode: native["固定随机种子"] === true ? "fixed" : "random", frames: durationToFrames(Number(native["时长秒"] || 5)), ...(requestedRatio === "原图比例" || !firstPass ? {} : firstPass), steps, sampler: String(native["采样器"] || ""), scheduler: String(native["调度器"] || ""), ...(loras.length ? { loras } : {}), attention, sigma: manual ? `手动：${String(manual)}` : `调度器：${String(native["调度器"] || "")} / ${Number(native["采样步数"] || 0)} 步`, mediaInputs };
    }
    const inputsOf = (type: string) => nodes.find((node) => node.class_type === type)?.inputs || {};
    const condition = nodes.find((node) => node.class_type === "MiniMaxH3ReferenceToVideo" || node.class_type === "MiniMaxH3ImageToVideo")?.inputs || {};
    const loras = nodes.filter((node) => node.class_type === "LoraLoaderModelOnly").flatMap((node) => {
        const name = String(node.inputs?.lora_name || "").trim();
        return name ? [{ name, strength: Number(node.inputs?.strength_model ?? 0.75) }] : [];
    });
    const sage = nodes.find((node) => node.class_type === "PathchSageAttentionKJ")?.inputs?.sage_attention;
    const attention = nodes.some((node) => node.class_type === "MiniMaxH3MemoryEfficientSageAttentionPatch") ? "H3专用Sage加速" : sage ? String(sage) : "disabled";
    const manual = nodes.find((node) => node.class_type === "ManualSigmas")?.inputs?.sigmas;
    const scheduler = inputsOf("BasicScheduler");
    const manualValues = manual ? String(manual).match(/[-+]?(?:\d*\.)?\d+(?:[eE][-+]?\d+)?/g) : null;
    return {
        promptId,
        seed: Number(inputsOf("RandomNoise").noise_seed),
        frames: Number(condition.length),
        width: Number(condition.width),
        height: Number(condition.height),
        steps: manualValues && manualValues.length >= 2 ? manualValues.length - 1 : Number(scheduler.steps || 0),
        // 展开流用 SamplerER_SDE 取代 KSamplerSelect（采样器=「南风采样器」），
        // 只看 KSamplerSelect 会把实际采样器报成空字符串。
        sampler: String(inputsOf("KSamplerSelect").sampler_name || (nodes.some((node) => node.class_type === "SamplerER_SDE") ? "南风采样器" : "")),
        scheduler: String(scheduler.scheduler || ""),
        ...(loras.length ? { loras } : {}),
        attention,
        sigma: manual ? `手动：${String(manual)}` : `调度器：${String(scheduler.scheduler || "")} / ${Number(scheduler.steps || 0)} 步`,
        mediaInputs: {
            images: nodes.filter((node) => node.class_type === "LoadImage").map((node) => String(node.inputs?.image || "")).filter(Boolean),
            videos: nodes.filter((node) => node.class_type === "LoadVideo").map((node) => String(node.inputs?.file || node.inputs?.video || "")).filter(Boolean),
            audios: nodes.filter((node) => node.class_type === "LoadAudio").map((node) => String(node.inputs?.audio || "")).filter(Boolean),
        },
    };
}

/** 读取南风 V10 主节点上真正落到槽位里的媒体名（图片1..9 / 视频1..3 / 音频1..3），跳过「未选择」。 */
function pickNativeSlots(native: Record<string, any>, prefix: string, count: number) {
    return Array.from({ length: count }, (_, index) => String(native[`${prefix}${index + 1}`] ?? "").trim()).filter((value) => value && value !== "未选择");
}

/** 总后台侧 ComfyUI Bridge：任务持久化统一走总后台 SQLite。 */
export class ComfyUiBackend {
    private url: string;
    private readonly deps: ComfyUiDeps;
    private readonly controllers = new Map<string, AbortController>();
    private readonly cancellations = new Map<string, Promise<void>>();
    private readonly comfyExecutions = new Map<string, { url: string; promptId?: string }>();
    private readonly livePreviews = new Map<string, H3LivePreview>();
    private readonly pendingPreviews = new Map<string, Omit<H3LivePreview, "promptId">>();

    constructor(deps: ComfyUiDeps, baseUrl?: string) {
        this.deps = deps;
        const fallback = String(deps.settings.get("comfyui.url") || "http://127.0.0.1:8188");
        this.url = normalizeUrl((baseUrl ?? process.env.COMFYUI_URL) || fallback);
    }

    getUrl() { return this.url; }
    async prepareH3ContinuationSeed(source: H3ContinuationIdentity, target: H3ContinuationIdentity, previousIndex: number) {
        const local = this.localH3DirectConfig();
        if (!local.ready) throw new Error("从已有潜变量续跑目前需要配置本机 ComfyUI 根目录");
        return stageH3ContinuationSeed(local.rootDir, source, target, previousIndex);
    }
    getLivePreview(taskId: string) { return this.livePreviews.get(taskId); }
    setUrl(url: string) { this.url = normalizeUrl(url); this.deps.settings.set("comfyui.url", this.url); return this.url; }
    localH3DirectConfig() {
        const rootDir = String(this.deps.settings.get("comfyui.localRootDir") || "");
        const inputDir = rootDir ? path.join(rootDir, "input") : "";
        const cacheDir = inputDir ? path.join(inputDir, "infinite-canvas-cache") : "";
        let ready = false;
        try { resolveComfyRoot(rootDir); assertIndependentMediaRoot(engineDirs().mediaDir, rootDir); ready = true; } catch {}
        return { rootDir, inputDir, cacheDir, mediaDir: engineDirs().mediaDir, ready };
    }
    setLocalH3ComfyRoot(rootDir: string) {
        const root = resolveComfyRoot(rootDir);
        assertIndependentMediaRoot(engineDirs().mediaDir, root);
        this.deps.settings.set("comfyui.localRootDir", root);
        return this.localH3DirectConfig();
    }
    /** 自定义工作流任务结束后，是否立即释放模型与执行缓存（连续分段场景）。
     *  默认关闭：由 ComfyUI 自主调度；显存小于「文本编码器 + DiT」之和时，
     *  同一流程的第二段起会与上一段残留争显存、反复换入换出，开启后每段都从干净状态加载。
     *  与内置 H3 预设的「连续生成模式」无关：那条路径按 keepModelCache 决定是否释放。 */
    releaseBeforeRepeat() {
        return this.deps.settings.get("comfyui.releaseBeforeRepeat") === true;
    }
    setReleaseBeforeRepeat(value: unknown) {
        const enabled = value === true;
        this.deps.settings.set("comfyui.releaseBeforeRepeat", enabled);
        return enabled;
    }
    /** 目标是否就是本 bridge 的本地实例：潜空间续写直接读写本地 output/，远端实例一律不适用。 */
    isLocalUrl(comfyUrl: string): boolean {
        try { return normalizeUrl(comfyUrl) === this.url; } catch { return false; }
    }
    /** 把媒体字节平铺写入本机 ComfyUI input/，绕开 /upload/image 的资产注册：
     *  新版 ComfyUI 的 register_upload 对真实视频会原生崩溃（连接重置/进程退出）。
     *  仅当目标就是本 bridge 的本地实例且本地根目录就绪时生效；否则返回 null，调用方回退 HTTP 上传。
     *  与 localH3Input 的 flat 落盘同构，VHS_LoadVideo/LoadImage 基于 input/ 扁平枚举可直接读取。 */
    stageLocalInput(data: Uint8Array, filename: string, comfyUrl: string): string | null {
        let target: string;
        try { target = normalizeUrl(comfyUrl); } catch { return null; }
        if (target !== this.url) return null;
        const direct = this.localH3DirectConfig();
        if (!direct.ready) return null;
        let safe = path.basename(filename).replace(/[^\w.\-]+/g, "_") || `input_${Date.now()}`;
        if (fs.existsSync(path.join(direct.inputDir, safe))) {
            const ext = path.extname(safe);
            safe = `${safe.slice(0, safe.length - ext.length)}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        }
        const temporary = path.join(direct.inputDir, `.infinite-canvas-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
        fs.writeFileSync(temporary, data);
        try {
            fs.renameSync(temporary, path.join(direct.inputDir, safe));
        } catch (error) {
            try { fs.unlinkSync(temporary); } catch {}
            throw error;
        }
        return safe;
    }
    presets() { return PRESETS; }

    /**
     * ComfyUI exposes model-folder choices through object_info. Reading these
     * choices instead of maintaining a hard-coded list preserves the exact
     * relative paths (including subfolders) that the loaders accept.
     */
    async models(signal?: AbortSignal): Promise<ComfyModelCatalog> {
        const errors: string[] = [];
        const localLoras = await listLocalLoras(String(this.deps.settings.get("comfyui.localRootDir") || "")).catch((error) => {
            errors.push(`Local LoRAs: ${error instanceof Error ? error.message : String(error)}`);
            return [] as string[];
        });
        const readChoices = async (node: string, input: string) => {
            try {
                const response = await fetch(`${this.url}/object_info/${node}`, { signal });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const body = await response.json() as Record<string, any>;
                const choices = body[node]?.input?.required?.[input]?.[0];
                return Array.isArray(choices) ? choices.map(String).filter(Boolean) : [];
            } catch (error) {
                errors.push(`${node}: ${error instanceof Error ? error.message : String(error)}`);
                return [];
            }
        };
        const readNanFengChoices = async () => {
            try {
                const response = await fetch(`${this.url}/object_info/${NANFENG_H3_CLASS}`, { signal });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const body = await response.json() as Record<string, any>;
                const required = body[NANFENG_H3_CLASS]?.input?.required || {};
                return Object.fromEntries(Object.entries(required).map(([key, value]: [string, any]) => [key, Array.isArray(value?.[0]) ? value[0] : []]));
            } catch (error) {
                errors.push(`${NANFENG_H3_CLASS}: ${error instanceof Error ? error.message : String(error)}`);
                return {};
            }
        };
        const [models, loras, loraModelOnly, nanfengLoras, textEncoders, videoVaes, audioVaes, latentUpscaleModels, nanfeng] = await Promise.all([
            readChoices("UNETLoader", "unet_name"),
            readChoices("LoraLoader", "lora_name"),
            readChoices("LoraLoaderModelOnly", "lora_name"),
            readChoices(NANFENG_H3_CLASS, "LoRA1"),
            readChoices("CLIPLoader", "clip_name"),
            readChoices("VAELoader", "vae_name").then((values) => values.filter((value) => /minimax_h3_video_vae/i.test(value))),
            readChoices("VAELoader", "vae_name").then((values) => values.filter((value) => /minimax_h3_audio_vae/i.test(value))),
            readChoices("NanFengH3LowPeakLatentUpscalerV15", "model_name"),
            readNanFengChoices(),
        ]);
        const h3Models = models.filter(isH3ModelPath);
        const availableLoras = [...loras, ...loraModelOnly, ...nanfengLoras, ...localLoras];
        const minimaxTextEncoders = textEncoders.filter((value) => /minimax/i.test(value));
        return { models: [...new Set(h3Models)].sort((a, b) => a.localeCompare(b)), loras: [...new Set(availableLoras)].sort((a, b) => a.localeCompare(b)), textEncoders: [...new Set(minimaxTextEncoders)].sort((a, b) => a.localeCompare(b)), videoVaes: [...new Set(videoVaes)].sort((a, b) => a.localeCompare(b)), audioVaes: [...new Set(audioVaes)].sort((a, b) => a.localeCompare(b)), latentUpscaleModels: [...new Set(latentUpscaleModels)].sort((a, b) => a.localeCompare(b)), nanfeng, refreshedAt: new Date().toISOString(), ...(errors.length ? { error: errors.join("; ") } : {}) };
    }

    async status() {
        try {
            const response = await fetch(`${this.url}/system_stats`);
            return { connected: response.ok, url: this.url, system: response.ok ? await response.json() : null, error: response.ok ? null : `HTTP ${response.status}` };
        } catch (error) { return { connected: false, url: this.url, system: null, error: error instanceof Error ? error.message : String(error) }; }
    }

    /**
     * 读取指定 ComfyUI 节点所有 COMBO 类型输入的选项列表。
     * 返回 { input_name: [choice, ...] }，仅包含 COMBO；不可达时返回空对象。
     */
    async getNodeComboOptions(classType: string, signal?: AbortSignal): Promise<Record<string, string[]>> {
        const cleanClass = classType.split("//")[0].trim();
        if (!cleanClass) return {};
        try {
            const response = await fetch(`${this.url}/object_info/${encodeURIComponent(cleanClass)}`, { signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = (await response.json()) as Record<string, any>;
            const required = body[cleanClass]?.input?.required || {};
            const optional = body[cleanClass]?.input?.optional || {};
            const result: Record<string, string[]> = {};
            for (const [inputs] of [[required], [optional]] as const) {
                for (const [key, value] of Object.entries(inputs)) {
                    if (!Array.isArray(value) || value.length === 0) continue;
                    const first = value[0];
                    let choices: unknown[] | null = null;
                    if (Array.isArray(first)) {
                        // 旧格式：第一元素直接是选项数组，如 ["1:1", "2:3", ...]
                        choices = first;
                    } else if (typeof first === "string" && first.toUpperCase() === "COMBO") {
                        // 新格式：type 为字符串 "COMBO"，选项在第二个元素的 options 里
                        // 如 ["COMBO", { "options": [...], "default": "...", "multiselect": false }]
                        const cfg = value[1] as Record<string, unknown> | undefined;
                        const opts = cfg?.options;
                        if (Array.isArray(opts)) choices = opts;
                    }
                    if (!choices || choices.length === 0) continue;
                    result[key] = choices.map(String).filter((v) => v !== undefined && v !== null);
                }
            }
            return result;
        } catch (error) {
            console.warn(`[comfyui] getNodeComboOptions ${cleanClass} failed:`, error instanceof Error ? error.message : String(error));
            return {};
        }
    }

    async run(preset: string, input: Record<string, unknown>, params: Record<string, unknown>, baseUrl?: string, clientTaskId?: string, onCreated?: (task: RuntimeTask) => Promise<void> | void) {
        const definition = PRESETS.find((item) => item.id === preset);
        if (!definition) throw new Error(`Unknown ComfyUI preset: ${preset}`);
        const taskUrl = baseUrl ? normalizeUrl(baseUrl) : this.url;
        // 客户端预生成 taskId：让前端在「请求还没回到后端」时就能把 ID 写进节点元数据，
        // 避免用户刷新瞬间 race 造成 `runtimeTaskId` 丢失、节点被误判为「中断」。
        const existing = clientTaskId ? this.deps.tasks.get(clientTaskId) : null;
        if (existing) return existing;
        const task = clientTaskId
            ? this.deps.tasks.create(clientTaskId, `comfyui:${preset}`, input, params)
            : this.deps.tasks.create(`comfyui:${preset}`, input, params);
        await onCreated?.(task);
        const work = () => this.execute(task, definition, taskUrl).catch((error) => this.fail(task.id, error));
        if (preset === "minimax-h3" && this.deps.h3Queue) this.deps.h3Queue.enqueue(task, "local", work, { comfyUrl: taskUrl });
        else void work();
        return task;
    }

    /**
     * 本后端是否正在跟踪该任务。
     * 取消入口要靠它判断「该由谁把中断下发到执行端」：只改任务状态不会中断 ComfyUI，
     * prompt 会继续占满显存跑到自己结束。
     */
    owns(id: string) {
        return this.controllers.has(id) || this.comfyExecutions.has(id) || this.resuming.has(id);
    }

    cancel(id: string) {
        this.controllers.get(id)?.abort();
        this.cancellations.set(id, this.cancelComfyExecution(id));
        const task = this.deps.tasks.cancel(id);
        this.deps.h3Queue?.cancel(id);
        this.deps.events?.publish({ type: "task.updated", entityId: id, payload: task });
        void this.deps.onTaskTerminal?.(task);
        return task;
    }

    private readonly resuming = new Set<string>();

    /**
     * backend 重启（tsx --watch 源码变更等）会杀掉内存中的执行循环，遗留 status=running 的任务
     * 永远无人跟踪。这里懒恢复：GET 任务时发现 running/queued 且本进程没有活跃执行，
     * 就用 task_events 里 "submitted" 事件记录的 promptId 重新挂一个 /history 观察循环，
     * 任务真正跑完后照常回写结果，前端轮询方（已加重试）无需感知重启。
     */
    /**
     * 失败/取消后按 clientId 把仍在 ComfyUI 里的同一次执行接回来。
     * 用于"引擎判失败，但 ComfyUI 其实还在跑或已跑完"的补救：不重新提交、不重新加载模型。
     */
    async reclaim(id: string): Promise<{ status: "running" | "noop"; promptId?: string }> {
        const task = this.deps.tasks.get(id);
        if (!task) throw Object.assign(new Error(`任务不存在：${id}`), { code: "TASK_NOT_FOUND" });
        if (task.status !== "failed" && task.status !== "cancelled") return { status: "noop" };
        const events = this.deps.tasks.events(id);
        const comfyUrl = this.comfyExecutions.get(id)?.url || String(events.find((event) => event.type === "h3_queued")?.payload?.comfyUrl || this.url);
        let promptId: string | undefined;
        try {
            promptId = await findComfyPromptByClientId(comfyUrl, id, AbortSignal.timeout(20_000));
        } catch (error) {
            throw Object.assign(new Error(`ComfyUI 不可用，暂时无法回捞：${error instanceof Error ? error.message : String(error)}`), { code: "COMFY_UNAVAILABLE" });
        }
        if (!promptId) throw Object.assign(new Error(`ComfyUI 的 /queue 与 /history 里都没有本任务（clientId=${id}）；这次执行没有产出，可直接重跑。`), { code: "NOT_RECLAIMABLE" });
        this.updateTask(id, { status: "running", progress: 0.05, error: null });
        this.deps.tasks.addEvent(id, "submitted", { promptId, reclaimed: true });
        this.resume(id);
        return { status: "running", promptId };
    }

    resume(id: string) {
        const task = this.deps.tasks.get(id);
        if (!task || !["queued", "running"].includes(task.status) || this.comfyExecutions.has(id) || this.resuming.has(id)) return;
        const taskEvents = this.deps.tasks.events(id);
        const promptId = taskEvents.find((event) => event.type === "submitted")?.payload?.promptId;
        const queued = taskEvents.find((event) => event.type === "h3_queued");
        if (typeof promptId !== "string" || !promptId) {
            const decision = submissionDecision(task, taskEvents);
            if (task.kind === "comfyui:minimax-h3" && task.status === "queued" && decision === "resubmit") {
                const definition = PRESETS.find((item) => item.id === "minimax-h3")!;
                this.deps.h3Queue?.enqueue(task, "local", () => this.execute(task, definition, String(queued?.payload.comfyUrl || this.url)).catch((error) => this.fail(id, error)));
                return;
            }
            // 提交窗口内的 unknown 不判 failed：/prompt 可能已入队，先按 client_id 回查，
            // 查得到就按原 promptId 恢复观察，查不到（且已过宽限期）才判「从未提交」。
            if (decision === "reconcile") { void this.reconcileUnknownSubmission(id, String(queued?.payload.comfyUrl || this.url)).catch(() => {}); return; }
            return;
        }
        this.resuming.add(id);
        const comfyUrl = String(queued?.payload.comfyUrl || this.url);
        this.comfyExecutions.set(id, { url: comfyUrl, promptId });
        const controller = new AbortController();
        this.controllers.set(id, controller);
        const work = () => this.watchRecovered(id, comfyUrl, promptId, controller)
            .catch((error) => this.fail(id, error))
            .finally(async () => { await this.cancellations.get(id); this.cancellations.delete(id); this.controllers.delete(id); this.comfyExecutions.delete(id); this.resuming.delete(id); });
        if (task.kind === "comfyui:minimax-h3" && this.deps.h3Queue) this.deps.h3Queue.recover(task, "local", work);
        else void work();
    }

    /**
     * 进程重启（dev watcher 热重载 / 崩溃恢复）后，status=running|queued 的任务可能没有任何
     * 活跃执行循环在跟踪——旧进程的内存 controller 已随进程消失，但任务还卡在执行中。
     * 注释里说的「GET 任务时懒恢复」一直没接线，这才是卡 8~75h 僵尸任务的根因。
     *
     * 只处理「有 submitted.promptId 且本进程无活跃 controller」的任务——这些确实提交到了
     * ComfyUI。导演台排队（h3_queued）、H3 多段父任务、还没提交的准备阶段都没有 promptId，
     * 一律跳过，绝不误杀。核对结果：
     *  - /queue 或 /history 仍找得到（按 clientId）→ resume() 接回观察，结果照常回写；
     *  - ComfyUI 不可达（fetch 抛错）→ 保留任务，等下次扫描，不误判失败；
     *  - ComfyUI 在线但队列/history 都没有 → 明确判失败并写可读错误，用户可直接重跑。
     *
     * 返回计数供启动日志与真接口验证使用。
     */
    async reapOrphanTasks(): Promise<{ scanned: number; resumed: number; failed: number; unreachable: number }> {
        const result = { scanned: 0, resumed: 0, failed: 0, unreachable: 0 };
        // 注意：必须用 status 过滤（走 SQL WHERE）。tasks.list() 默认只回最近 100 条，
        // 而僵尸恰恰是最老的那些，用默认列表会全部漏掉（实测 10 个僵尸都不在最近 100 条内）。
        const candidates = [...this.deps.tasks.list({ status: "running" }), ...this.deps.tasks.list({ status: "queued" })]
            .filter((task) => !this.controllers.has(task.id)
                && !this.comfyExecutions.has(task.id)
                && !this.resuming.has(task.id)
                && typeof this.deps.tasks.events(task.id).find((event) => event.type === "submitted")?.payload?.promptId === "string",
            );
        result.scanned = candidates.length;
        // 另有一类僵尸：从未提交到 ComfyUI（没有 submitted.promptId），所以上面的扫描永远选不到它，
        // 它会一直挂在「进行中」。实测有一条停了 9 天。按「24 小时没有任何更新且无 promptId」收敛，
        // 不误杀正在跑的父任务——它们在跑时 updatedAt 会持续刷新。
        const staleCutoff = Date.now() - 24 * 3600_000;
        for (const task of [...this.deps.tasks.list({ status: "running" }), ...this.deps.tasks.list({ status: "queued" })]) {
            if (this.controllers.has(task.id) || this.comfyExecutions.has(task.id) || this.resuming.has(task.id)) continue;
            const submitted = this.deps.tasks.events(task.id).some((event) => event.type === "submitted" && typeof event.payload?.promptId === "string");
            if (submitted) continue;
            const updated = Date.parse(task.updatedAt ?? task.createdAt ?? "");
            if (!Number.isFinite(updated) || updated > staleCutoff) continue;
            const message = `超过 24 小时没有更新，也从未提交到 ComfyUI（无 promptId）；判为遗留任务，本次没有产出，可直接重跑。`;
            this.updateTask(task.id, { status: "failed", error: message });
            this.deps.tasks.addEvent(task.id, "error", { error: message, orphanReaped: true, reason: "stale-no-prompt" });
            result.failed++;
        }
        for (const task of candidates) {
            let found: string | undefined;
            try {
                found = await findComfyPromptByClientId(this.url, task.id, AbortSignal.timeout(20_000));
            } catch {
                result.unreachable++;
                continue;
            }
            if (found) {
                this.resume(task.id);
                result.resumed++;
            } else {
                const message = `引擎进程重启后本任务仍停留在执行中，但 ComfyUI 的 /queue 与 /history 都没有 clientId=${task.id} 的对应记录；本次没有产出任何媒体，可直接重跑。`;
                this.updateTask(task.id, { status: "failed", error: message });
                this.deps.tasks.addEvent(task.id, "error", { error: message, orphanReaped: true });
                result.failed++;
            }
        }
        return result;
    }

    /** unknown 的收敛宽限：提交是毫秒级往返，超过这个窗口仍查不到就说明这次提交没落地。 */
    private static readonly UNKNOWN_RECONCILE_GRACE_MS = 60_000;

    /**
     * ComfyUI 掉线（进程重启、被 OOM 杀掉、网络瞬断）时的观察窗口。
     * 之前 `/history` 一返回 unavailable 就立刻判失败，导致"ComfyUI 其实还在跑/已完成、
     * 只是这一刻连不上"被记成失败；这里先按 clientId 观察一段时间，能接回来就继续等结果。
     * 窗口与间隔可用 `COMFY_OFFLINE_GRACE_MS`（默认 30s，10s~10min）与
     * `COMFY_OFFLINE_POLL_MS`（默认 5s，1s~30s）覆盖。
     */
    private offlineGraceMs() { return effectiveComfyOfflineGraceMs(this.deps.settings); }

    private offlinePollMs() { return effectiveComfyOfflinePollMs(this.deps.settings); }

    /**
     * 掉线期间按 clientId 复查 ComfyUI：
     * - reclaimed：恢复后仍能按 clientId 找到同一次执行，继续观察结果；
     * - gone：ComfyUI 回来了但队列/history 里没有本任务（重启清空了队列），本次没有产出；
     * - unavailable：整个窗口都没恢复。
     */
    private async awaitComfyOfflineRecovery(comfyUrl: string, taskId: string, promptId: string, signal: AbortSignal): Promise<{ kind: "reclaimed" | "gone" | "unavailable"; promptId?: string }> {
        const outcome = await observeComfyOfflineRecovery({
            clientId: taskId,
            promptId,
            signal,
            graceMs: this.offlineGraceMs(),
            pollMs: this.offlinePollMs(),
            probe: (clientId, probeSignal) => findComfyPromptByClientId(comfyUrl, clientId, probeSignal),
            onOffline: ({ graceMs }) => this.deps.tasks.addEvent(taskId, "comfy_offline", { promptId, comfyUrl, graceMs }),
            onReclaimed: ({ promptId: reclaimedId, waitedMs }) => this.deps.tasks.addEvent(taskId, "comfy_reclaimed", { promptId: reclaimedId, waitedMs }),
        });
        return outcome.kind === "reclaimed" ? { kind: "reclaimed", promptId: outcome.promptId } : { kind: outcome.kind };
    }

    /**
     * unknown 的可证明收敛。
     *
     * 提交时已经把 taskId 当作 client_id 发给 /prompt，所以 ComfyUI 侧只要有这条任务，
     * /queue 或 /history 就一定带得到它。查到 → 按原 promptId 恢复观察（不重提）；
     * 两边都查不到且已过宽限期 → 这次提交从未落地，退回 not_submitted 并判失败，
     * 让「改完就能重跑」成立，而不是把任务和用户一起挂在 5% 上等人工核对。
     */
    private async reconcileUnknownSubmission(id: string, comfyUrl: string) {
        if (this.resuming.has(id)) return;
        this.resuming.add(id);
        let recoveredPromptId: string | undefined;
        try {
            const task = this.deps.tasks.get(id);
            if (!task || !["queued", "running"].includes(task.status)) return;
            const controller = new AbortController();
            recoveredPromptId = await findComfyPromptByClientId(comfyUrl, id, controller.signal);
            if (recoveredPromptId) {
                this.deps.tasks.addEvent(id, "submitted", { promptId: recoveredPromptId });
                writeSubmission(this.deps.tasks, id, { outcome: "accepted", retryClass: "recover_result", provider: "local", providerRequestId: recoveredPromptId });
                return;
            }
            const intentAt = readSubmission(task, this.deps.tasks.events(id))?.record.intentAt || 0;
            if (intentAt && Date.now() - intentAt >= ComfyUiBackend.UNKNOWN_RECONCILE_GRACE_MS) {
                writeSubmission(this.deps.tasks, id, { outcome: "not_submitted", retryClass: "correct_input", provider: "local", force: true });
                const message = "提交从未到达 ComfyUI：/queue 与 /history 里都没有本任务的 client_id。本次没有产生任何生成任务，可直接重跑。";
                this.updateTask(id, { status: "failed", error: message });
                this.deps.tasks.addEvent(id, "error", { error: message });
                return;
            }
            holdUnknownSubmission(this.deps.tasks, id, "ComfyUI 提交状态未确认，正在按 client_id 回查 /queue 与 /history");
        } catch {
            holdUnknownSubmission(this.deps.tasks, id, "ComfyUI 提交状态未确认，请核对 /queue 与 /history 后按 promptId 恢复");
        } finally {
            this.resuming.delete(id);
        }
        // 找到 promptId 后走既有的恢复观察路径（此时 resuming 已释放）。
        if (recoveredPromptId) this.resume(id);
    }

    /** 重启恢复专用的观察循环：只依赖 /history（无 WS 通道），ComfyUI 自身没重启就能等到结果。 */
    private async watchRecovered(taskId: string, comfyUrl: string, promptId: string, controller: AbortController) {
        const started = Date.now();
        // 恢复观察只看 /history，没有 WS 进度事件；「活动」= 每次能在 /queue 里看到这次执行。
        // 连续 stallTimeoutMs 都看不到它，就按「引擎判定卡住」收口，别等满 1 小时。
        const stallMs = effectiveProgressStallMs(this.deps.settings);
        let lastActivityAt = Date.now();
        const submitted = this.deps.tasks.events(taskId).find((event) => event.type === "submitted")?.payload as { actualSubmission?: H3ActualSubmission } | undefined;
        for (;;) {
            if (controller.signal.aborted) return;
            await new Promise((resolve) => setTimeout(resolve, 2000));
            try {
                const read = await readComfyHistory(comfyUrl, promptId, controller.signal);
                if (read.kind === "unavailable") {
                    const recovered = await this.awaitComfyOfflineRecovery(comfyUrl, taskId, promptId, controller.signal);
                    if (recovered.kind === "reclaimed") continue;
                    if (recovered.kind === "gone") throw new Error(`ComfyUI 已重启，队列与 history 中都找不到本任务（promptId=${promptId}）；本次未产出任何媒体，可直接重跑。`);
                    throw new ComfyUnavailableError(promptId, read.code);
                }
                if (read.kind === "missing") {
                    // 走恢复观察意味着进程刚重启；history 404 通常是 ComfyUI 重启清空了记录。
                    // 按 clientId 复查一次，确认执行确实没了就明确收敛，别空转到 1 小时超时。
                    let alive: string | undefined;
                    try {
                        alive = await findComfyPromptByClientId(comfyUrl, taskId, controller.signal);
                    } catch {
                        // 网络抖动：保留任务继续观察（下一轮 offline recovery 会处理）。
                        continue;
                    }
                    if (!alive || alive !== promptId) {
                        throw new Error(`ComfyUI 已重启，队列与 history 中都找不到本任务（clientId=${taskId}，promptId=${promptId}）；本次未产出任何媒体，可直接重跑。`);
                    }
                }
                if (read.kind === "history") {
                    const item = exactHistoryEntry(read.history, promptId);
                    const statusStr = item?.status?.status_str;
                    if (statusStr === "error" || statusStr === "failed") throw new Error(extractComfyErrorMessage(item?.status));
                    const hasOutputs = !!(item?.outputs && typeof item.outputs === "object" && Object.keys(item.outputs).length > 0);
                    if (statusStr === "success" || item?.status?.completed || hasOutputs) {
                        if (!hasOutputs) throw new Error(`ComfyUI 执行结束但未产出任何输出，节点可能执行失败：${extractComfyErrorMessage(item?.status)}`);
                        const result = await inspectH3Result(attachH3ActualSubmission({ promptId, outputs: item!.outputs, media: await collectOutputMedia(item!.outputs, comfyUrl, this.deps.media, controller.signal), status: item!.status || {} }, submitted?.actualSubmission, promptId), this.deps.tasks.get(taskId)!.params, this.deps.media);
                        const current = this.deps.tasks.get(taskId);
                        if (controller.signal.aborted || !current || !["queued", "running"].includes(current.status)) return;
                        this.updateTask(taskId, { status: result.specification?.status === 'mismatch' ? 'failed' : 'succeeded', progress: 1, result, ...(result.specification?.status === 'mismatch' ? { error: result.specification.issues.join('；') } : {}) });
                        this.deps.tasks.addEvent(taskId, "result", result);
                        return;
                    }
                }
            } catch (error) {
                if (controller.signal.aborted) return;
                // 网络抖动和不完整 JSON 保留原 task/promptId 继续观察；确定性错误向上抛给 fail()。
                if (!(error instanceof SyntaxError) && !isTransientComfyNetworkError(error)) throw error;
            }
            if (stallMs > 0 && isExecutionStalled(Date.now(), lastActivityAt, stallMs)) {
                let alive = "";
                try {
                    alive = (await findComfyPromptByClientId(comfyUrl, taskId, controller.signal)) || "";
                } catch {
                    // 连不上 ComfyUI：交给掉线恢复判定，不算「无进展」。
                    alive = promptId;
                }
                if (!alive) {
                    throw new Error(`ComfyUI 执行已无进展超过 ${Math.round(stallMs / 60_000)} 分钟（/queue 与 /history 都找不到 promptId=${promptId}）；本次未产出任何媒体，可直接重跑。`);
                }
                lastActivityAt = Date.now();
            }
            if (Date.now() - started > 60 * 60 * 1000) throw new Error(`恢复观察超时（1 小时）：目标 promptId ${promptId} 的 history 与 WebSocket 输出均不可用；未写入任何媒体，可从 ComfyUI 输出目录按 promptId 手动恢复。`);
        }
    }

    private async execute(task: RuntimeTask, preset: ComfyPreset, comfyUrl: string) {
        if (this.deps.tasks.get(task.id)?.status === "cancelled") return;
        const controller = new AbortController(); this.controllers.set(task.id, controller);
        this.comfyExecutions.set(task.id, { url: comfyUrl });
        let modelsReleased = false;
        let executionCompleted = false;
        const keepModelCache = task.params.keepModelCache === true;
        try {
            const completedTask = this.deps.tasks.get(task.id);
            if (controller.signal.aborted || !completedTask || !["queued", "running"].includes(completedTask.status)) return;
            this.updateTask(task.id, { status: "running", progress: 0.05 });
            this.deps.tasks.addEvent(task.id, "status", { status: "running" });
            // 本地准备（建 workflow、上传输入）阶段尚未向 ComfyUI 提交任何 prompt。
            writeSubmission(this.deps.tasks, task.id, { outcome: "not_submitted", retryClass: "correct_input", provider: "local" });
            const result = preset.id === "minimax-h3" && task.params.autoSplit === true && typeof task.input.video === "string"
                ? await this.executeH3Segments(task, preset.id, task.input, task.params, comfyUrl, controller)
                : await this.executeWorkflow(task, preset.id, task.input, task.params, comfyUrl, controller);
            if (preset.id === "minimax-h3" && !keepModelCache) {
                await this.releaseComfyModels(comfyUrl);
                modelsReleased = true;
            }
            const checked = await inspectH3Result(result, task.params, this.deps.media);
            const current = this.deps.tasks.get(task.id);
            if (controller.signal.aborted || !current || !["queued", "running"].includes(current.status)) return;
            this.updateTask(task.id, { status: checked.specification?.status === 'mismatch' ? 'failed' : 'succeeded', progress: 1, result: checked, ...(checked.specification?.status === 'mismatch' ? { error: checked.specification.issues.join('；') } : {}) });
            this.deps.tasks.addEvent(task.id, "result", checked);
            executionCompleted = true;
        } finally {
            if (preset.id === "minimax-h3" && !modelsReleased && (!keepModelCache || !executionCompleted)) {
                try { await this.releaseComfyModels(comfyUrl); } catch (error) { console.warn("[comfyui] H3 模型释放失败:", error instanceof Error ? error.message : String(error)); }
            }
            await this.cancellations.get(task.id);
            this.cancellations.delete(task.id);
            this.controllers.delete(task.id); this.comfyExecutions.delete(task.id);
        }
    }

    /**
     * 彻底释放执行缓存和模型。
     * free_memory 必须为 true：它触发 ComfyUI 的 e.reset()，把上一段的中间张量从系统内存里放掉。
     * 只 unload_models 会留下 RAM pressure cache，H3 的大家伙（20GB DiT + 15GB TE）会挤掉系统文件缓存，
     * 下一段每步都从磁盘重读权重——实测同一段从 41s/it 退化到 617s/it（3'41" → 10'33"）。
     * 连续生成模式（keepModelCache）根本不会走到这里，条件缓存自然保留。
     */
    /** 供执行器 OOM 重试复用：POST /free 彻底释放执行缓存和模型。 */
    async releaseComfyModels(comfyUrl: string) {
        const response = await fetch(`${comfyUrl}/free`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ unload_models: true, free_memory: true }),
        });
        if (!response.ok) throw new Error(`ComfyUI /free failed: HTTP ${response.status}`);
    }

    private async executeH3Segments(task: RuntimeTask, preset: string, input: Record<string, unknown>, params: Record<string, unknown>, comfyUrl: string, controller: AbortController) {
        const duration = Math.max(1, Math.min(15, Number(params.segmentDuration || params.duration || 6)));
        const split = await splitVideo(String(input.video), duration, Math.max(1, Math.min(240, Number(params.maxSegments || 60))));
        const segments: Array<Record<string, unknown>> = [];
        const localResults: string[] = [];
        let previousVideo = "";
        try {
            for (const [index, file] of split.files.entries()) {
                const result = await this.executeWorkflow(task, preset, { ...input, video: file, ...(previousVideo ? { previousVideo } : {}) }, { ...params, motionContext: index > 0 && params.motionContext !== false }, comfyUrl, controller);
                const media = Array.isArray(result.media) ? result.media : [];
                segments.push({ index, ...result, media });
                const video = media.find((item) => String((item as Record<string, unknown>).mimeType || "").startsWith("video/")) as Record<string, unknown> | undefined;
                if (video?.url) previousVideo = await materializeComfyMedia(String(video.url), comfyUrl, path.join(path.dirname(file), `result-${index + 1}.mp4`));
                if (previousVideo) localResults.push(previousVideo);
                this.updateTask(task.id, { progress: Math.min(0.95, (index + 1) / split.files.length) });
                this.deps.tasks.addEvent(task.id, "segment_result", { index, promptId: result.promptId, media });
            }
            const segmentMedia = segments.flatMap((segment) => Array.isArray(segment.media) ? segment.media : []);
            const actualSubmission = segments.length ? segments[segments.length - 1].actualSubmission : undefined;
            const combined = localResults.length > 1 ? await concatLocalVideos(localResults) : undefined;
            if (!combined) return actualSubmission ? { segments, media: segmentMedia, actualSubmission } : { segments, media: segmentMedia };
            let stored;
            try { stored = await this.deps.media.storeStream(fs.createReadStream(combined), { name: path.basename(combined), mimeType: "video/mp4", category: "output" }); }
            finally { await rm(combined, { force: true }); }
            const result = { segments, media: [{ url: this.deps.media.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, filename: path.basename(combined) }, ...segmentMedia] };
            return actualSubmission ? { ...result, actualSubmission } : result;
        } finally { await split.cleanup(); }
    }

    private async executeWorkflow(task: RuntimeTask, preset: string, input: Record<string, unknown>, params: Record<string, unknown>, comfyUrl: string, controller: AbortController) {
        const prepared = preset === "minimax-h3"
            ? { input, cleanup: async () => undefined }
            : await prepareH3MotionContext(input, params);
        // 提前声明 WebSocket 相关变量（置于 try 之前），避免早期异常触发 finally 时
        // closeWs 仍处于 TDZ（const 尚未初始化）而抛出 "closeWs is not defined"，掩盖真实错误。
        let capturedPromptId: string | null = null;
        let ws: any = null;
        let wsExecutionDone = false;
        let wsCompletedAt = 0;
        let wsError: Error | null = null;
        let wsOutputs: any = null;
        let wsExecutionSuccessOutputs: any = null;
        let wsExecutionSuccessAt = 0;
        let wsClosed = false;
        let wsCloseError: Error | null = null;
        let warnedWsFallback = false;
        let lastActivityAt = Date.now();
        // /prompt 只是入队；只有本 prompt 真正开始执行才启动执行超时。
        // WS 在提交前注册，所以用可空引用，提交后再赋值。
        let executionClock: ComfyExecutionClock | null = null;
        let lastProgress = 0.05;
        let closeWs: () => void = () => {};
        try {
            const uploadFn = preset === "minimax-h3"
                ? (file: string) => this.localH3Input(file, controller.signal, comfyUrl)
                : (file: string) => this.upload(file, controller.signal, comfyUrl);
            if (preset === "minimax-h3") await refreshNanFengCatalog(comfyUrl, controller.signal);
            const workflow = preset === "minimax-h3"
                ? await buildNativeNanFengV15Workflow(prepared.input, params, uploadFn, comfyUrl, controller.signal)
                : await buildWorkflow(preset, prepared.input, params, uploadFn);
            if (preset === 'minimax-h3' && params.h3ExecutionContract) assertH3WorkflowContract(workflow, (params.h3ExecutionContract as any).expectedRuntime);
            const actualSubmission = preset === "minimax-h3" ? summarizeH3Workflow(workflow, "") : undefined;
            const withActualSubmission = (result: Record<string, any>, promptId: string) => attachH3ActualSubmission(result, actualSubmission, promptId);

            // 在提交 /prompt 之前就建立 ComfyUI WebSocket 并监听 executed 事件。
            // 关键修复：ComfyUI 的 executed 消息本身直接携带 outputs（文件名/路径），
            // 无需再去查 /history——后者是有限队列（默认仅保留最近若干条），任务一多或
            // 间隔稍长就被清理，导致"跑完了但取不回结果/历史记录找不到"的回写失败。
            // 这里把 outputs 直接缓存下来，作为回写的主路径。
            const Ctor = (globalThis as any).WebSocket;
            if (typeof Ctor === "function") {
                try {
                    const wsBase = comfyUrl.replace(/^http/, "ws");
                    const socket = new Ctor(`${wsBase}/ws?clientId=${encodeURIComponent(task.id)}`);
                    socket.onmessage = (event: any) => {
                        try {
                            const raw = typeof event.data === "string" ? event.data : (event.data != null ? String(event.data) : "");
                            if (!raw) return;
                            const msg = JSON.parse(raw);
                            if (!msg?.type) return;
                            if (msg.type === "kj_preview_override") {
                                const data = (msg.data || msg) as Record<string, unknown>;
                                const encoded = typeof data?.image === "string" ? data.image : "";
                                // KJ 没有在自定义预览事件里重复 prompt_id；该 WS 使用本 task 专属 clientId，
                                // 且要求 /prompt 已返回当前 promptId，故事件归属仍是一对一的。
                                if (encoded) {
                                    const preview = {
                                    dataUrl: `data:${typeof data?.mime === "string" ? data.mime : "image/jpeg"};base64,${encoded}`,
                                    ...(Number.isFinite(Number(data?.step)) ? { step: Number(data?.step) } : {}),
                                    ...(Number.isFinite(Number(data?.total)) ? { total: Number(data?.total) } : {}),
                                    ...(typeof data?.mime === "string" ? { mime: data.mime } : {}),
                                    };
                                    if (capturedPromptId) this.livePreviews.set(task.id, { promptId: capturedPromptId, ...preview });
                                    else this.pendingPreviews.set(task.id, preview);
                                    // 预览帧就是活动证据：采样在推进，只是没有 progress 事件（KJ 桥只在步进时发帧）。
                                    lastActivityAt = Date.now();
                                }
                                return;
                            }
                            // 只处理与当前 prompt_id 相关的事件，避免历史/别人的事件干扰
                            if (!capturedPromptId || msg?.data?.prompt_id !== capturedPromptId) {
                                // 仍然记录 execution_success 的 prompt_id 匹配失败，但不接管
                                return;
                            }
                            // 属于本 prompt 的事件说明它已离开队列开始执行；排队时间不计入执行预算。
                            executionClock?.markRunning();
                            if (msg.type === "progress") {
                                const data = msg.data || {};
                                const value = Number(data.value);
                                const total = Number(data.max);
                                if (Number.isFinite(value) && Number.isFinite(total) && total > 0) {
                                    lastProgress = Math.min(0.95, Math.max(0.05, 0.05 + 0.9 * (value / total)));
                                    this.updateTask(task.id, { progress: lastProgress });
                                    this.deps.tasks.addEvent(task.id, "progress", { promptId: capturedPromptId, value, total, progress: lastProgress });
                                }
                                lastActivityAt = Date.now();
                            }
                            if (msg.type === "executing" || msg.type === "executed" || msg.type === "execution_error" || msg.type === "execution_success") lastActivityAt = Date.now();
                            if ((msg.type === "executing" && msg.data?.node === null) || msg.type === "execution_success") {
                                // `executed` is emitted per node, not when the whole prompt finishes.
                                // ComfyUI's global completion signal is `executing` with node=null.
                                wsExecutionDone = true;
                                wsCompletedAt = Date.now();
                            }
                            if (msg.type === "executed" || msg.type === "execution_success") {
                                // 多输出节点的工作流（如 Z-Image 的 PreviewImage + rgthree Image Comparer）
                                // 每个节点都会发 executed；若直接覆盖，后执行节点的 outputs 会顶掉先执行的，
                                // 若最后执行节点用非标准键（rgthree 用 a_images/b_images）就会得到空媒体。
                                // 这里按节点合并而非覆盖（execution_success 在当前 ComfyUI 只带 prompt_id，无 output）。
                                if (msg.data?.output && typeof msg.data.output === "object") wsOutputs = { ...(wsOutputs || {}), ...(msg.data.output as Record<string, unknown>) };
                                // 兼容会在 execution_success 中附带整图 outputs 的服务端；标准 ComfyUI 通常只发 prompt_id。
                                if (msg.type === "execution_success" && msg.data?.output && typeof msg.data.output === "object") {
                                    wsExecutionSuccessOutputs = msg.data.output;
                                    wsExecutionSuccessAt = Date.now();
                                }
                            } else if (msg.type === "execution_error") {
                                const d = msg.data || {};
                                wsError = new Error(`ComfyUI 节点 ${d.node_id ?? "?"} (${d.node_type ?? "?"}) 报错：${d.exception_message || d.exception_type || "未知错误"}`);
                            }
                        } catch {}
                    };
                    // 监听 WS 异常/关闭：之前没 onerror/onclose handler，连接静默断掉时 for 循环
                    // 不知道，单纯靠 /history 兜底。但 ComfyUI 的 /history 是 LRU（默认 10000 条），
                    // 任务一多就会被挤掉，导致"WebSocket 早断了 / 之后 /history 找不到 / 3 分钟后抛错"。
                    // 这里记录错误，for 循环会看到 wsClosed 提前 fail。
                    socket.onerror = () => { wsCloseError = new Error("ComfyUI WebSocket 连接出错，可能被代理/防火墙中断"); };
                    socket.onclose = (event: any) => {
                        wsClosed = true;
                        if (!wsCloseError && event?.code && event.code !== 1000) {
                            wsCloseError = new Error(`ComfyUI WebSocket 异常关闭 (code ${event.code}${event.reason ? `: ${event.reason}` : ""})`);
                        }
                    };
                    ws = socket;
                } catch {}
            }
            closeWs = () => { try { ws?.close(); } catch {} };

            const body = await comfyWorkflowSwitch.submit(comfyUrl, `preset:${preset}`, async () => {
                // /prompt 一旦发出，ComfyUI 就可能已把任务入队；拿到 prompt_id 之前按 unknown 冻结。
                writeSubmission(this.deps.tasks, task.id, { outcome: "unknown", retryClass: "reconcile_submission", provider: "local" });
                return submitComfyPrompt({
                    comfyUrl, workflow, clientId: task.id, signal: controller.signal,
                    attempts: effectiveSubmitAttempts(this.deps.settings),
                    delayMs: effectiveSubmitRetryMs(this.deps.settings),
                    // 连接未建立的失败证明请求没发出去：退回 not_submitted 再重试，
                    // 不能像「可能已入队」那样冻结成 unknown（那会让任务停在 5% 等不到人核对）。
                    onNotSent: () => { writeSubmission(this.deps.tasks, task.id, { outcome: "not_submitted", retryClass: "correct_input", provider: "local", force: true }); },
                });
            }, controller.signal);
            const promptId: string = body.prompt_id!;
            capturedPromptId = promptId;
            const pendingPreview = this.pendingPreviews.get(task.id);
            if (pendingPreview) {
                this.livePreviews.set(task.id, { promptId, ...pendingPreview });
                this.pendingPreviews.delete(task.id);
            }
            const execution = this.comfyExecutions.get(task.id);
            if (execution) execution.promptId = body.prompt_id;
            this.deps.tasks.addEvent(task.id, "submitted", actualSubmission ? { promptId: body.prompt_id, actualSubmission: { ...actualSubmission, promptId: body.prompt_id } } : { promptId: body.prompt_id });
            writeSubmission(this.deps.tasks, task.id, { outcome: "accepted", retryClass: "recover_result", provider: "local", providerRequestId: String(body.prompt_id) });
            const clock = new ComfyExecutionClock(Date.now(), resolveComfyTimeoutMs(params.maxExecutionMs));
            executionClock = clock;
            let unknownQueuePolls = 0;
            // 无进展超时由引擎判定（设置页 comfy.stallTimeoutMs / 环境变量 COMFY_STALL_TIMEOUT_MS），
            // 默认 30 分钟；单任务仍可用 params.stallTimeoutMs 覆盖，0 = 关闭。
            const stallTimeoutMs = params.stallTimeoutMs === undefined
                ? effectiveProgressStallMs(this.deps.settings)
                : resolveProgressStallMs(params.stallTimeoutMs);
            // 排队阶段按提交时刻单独计排队预算，进入 running 后自动切换为本任务的执行预算。
            lastActivityAt = clock.submittedAt;
            let missingHistoryCount = 0;
            let consecutiveMissingInQueue = 0;
            // 收到 executed 信号后，先直接用消息携带的 outputs 回写（绕过 /history 被清理的坑）；
            // 仅当 executed 没带 outputs 时才退回紧凑回查 history。
            const fetchHistoryNow = async (attempts = 10): Promise<any | undefined> => {
                for (let i = 0; i < attempts; i++) {
                    if (controller.signal.aborted) return undefined;
                    try {
                        const res = await fetch(`${comfyUrl}/history/${encodeURIComponent(promptId)}`, { signal: controller.signal });
                        if (res.ok) {
                            const history = await res.json() as Record<string, any>;
                            const item = exactHistoryEntry(history, promptId);
                            if (item && item.outputs && typeof item.outputs === "object" && Object.keys(item.outputs).length > 0) return item;
                            if (item && (item.status?.status_str === "error" || item.status?.status_str === "failed")) return item;
                        }
                    } catch {}
                    await new Promise((resolve) => setTimeout(resolve, 400));
                }
                return undefined;
            };
            for (;;) {
                if (controller.signal.aborted) { closeWs(); throw new Error("任务已取消"); }
                // 排队与执行各用一份预算：前序任务耗时不能吃掉本任务的执行时间。
                if (clock.phase === "queued") {
                    const queueState = await readComfyQueueState(comfyUrl, body.prompt_id, controller.signal);
                    if (queueState === null) {
                        // 拿不到队列状态时按「已经在执行」兜底，避免执行预算永远不启动。
                        if (++unknownQueuePolls >= 3) clock.markRunning();
                    } else {
                        unknownQueuePolls = 0;
                        if (queueState.running) {
                            clock.markRunning();
                            this.deps.tasks.addEvent(task.id, "execution_started", { promptId: body.prompt_id, queuedForMs: Date.now() - clock.submittedAt });
                        }
                    }
                    // 排队不算「无进度」：队列里前序任务在跑时 watchdog 不该把本任务判成卡住。
                    lastActivityAt = Date.now();
                }
                const timedOut = clock.timeout();
                if (timedOut) { closeWs(); throw new Error(comfyTimeoutMessage(timedOut, body.prompt_id)); }
                const watchdog = h3WatchdogState(Date.now(), lastActivityAt, stallTimeoutMs, lastProgress);
                // watchdog 只在本任务真正开始执行后才生效。
                if (clock.phase === "running" && watchdog.stalled) {
                    let queueState = "unknown";
                    try {
                        const queueResponse = await fetch(`${comfyUrl}/queue`, { signal: controller.signal });
                        if (queueResponse.ok) {
                            const queue = await queueResponse.json() as { queue_running?: unknown[]; queue_pending?: unknown[] };
                            const contains = (items: unknown[]) => items.some((entry) => Array.isArray(entry) && String(entry[1] || entry[0] || "").includes(promptId));
                            queueState = contains(queue.queue_running || []) ? "running" : contains(queue.queue_pending || []) ? "pending" : "not-found";
                        } else queueState = `queue-http-${queueResponse.status}`;
                    } catch (error) {
                        queueState = `queue-error:${error instanceof Error ? error.message : String(error)}`;
                    }
                    const stalledMessage = `ComfyUI 任务无进展超时：${Math.round(watchdog.stagnantForMs / 1000)} 秒没有任何进度/预览/节点事件，当前进度 ${Math.round(watchdog.progress * 100)}%，队列状态 ${queueState}；引擎已停止本次执行（可调大设置页 comfy.stallTimeoutMs 或环境变量 COMFY_STALL_TIMEOUT_MS 再重试）`;
                    this.deps.tasks.addEvent(task.id, "watchdog_stalled", { promptId: body.prompt_id, progress: watchdog.progress, stagnantForMs: watchdog.stagnantForMs, queueState });
                    await this.cancelComfyExecution(task.id);
                    closeWs();
                    throw new Error(stalledMessage);
                }
                if (wsError) { closeWs(); throw wsError; }
                // WebSocket 已确认整条 prompt 完成：优先用 execution_success 的整图 outputs（若服务端提供），
                // 否则使用逐节点 executed 输出；仍无可用媒体时回查 /history。
                if (wsExecutionDone) {
                    // 优先用 execution_success（whole-graph）outputs，回退到 executed（单节点）outputs
                    const useOutputs = (wsExecutionSuccessOutputs && typeof wsExecutionSuccessOutputs === "object" && Object.keys(wsExecutionSuccessOutputs).length > 0)
                        ? wsExecutionSuccessOutputs
                        : (wsOutputs && typeof wsOutputs === "object" && Object.keys(wsOutputs).length > 0 ? wsOutputs : null);
                    if (useOutputs) {
                        const media = await collectOutputMedia(useOutputs, comfyUrl, this.deps.media, controller.signal);
                        // NanFeng emits an intermediate executed event with a placeholder
                        // text output before VHS_VideoCombine emits the final MP4. Do not
                        // close the socket or mark the task complete until real media exists.
                        if (media.length > 0) {
                            closeWs();
                            return withActualSubmission({ promptId: body.prompt_id, outputs: useOutputs, media, status: { status_str: "success", completed: true } }, body.prompt_id);
                        }
                    }
                    const item = await fetchHistoryNow();
                    if (item) {
                        const statusStr = item?.status?.status_str;
                        if (statusStr === "error" || statusStr === "failed") { closeWs(); throw new Error(extractComfyErrorMessage(item.status)); }
                        const media = await collectOutputMedia(item!.outputs, comfyUrl, this.deps.media, controller.signal);
                        // /history can expose an intermediate H3 node result before the
                        // final VHS_VideoCombine output is written. Keep waiting if it has
                        // no retrievable media yet.
                        if (media.length > 0) {
                            closeWs();
                            return withActualSubmission({ promptId: body.prompt_id, outputs: item!.outputs, media, status: item!.status || {} }, body.prompt_id);
                        }
                    }
                    if (wsClosed) {
                        const reason = (wsCloseError as Error | null)?.message || "WebSocket 已关闭";
                        closeWs();
                        throw new Error(`ComfyUI ${reason}；目标 promptId ${body.prompt_id} 的 history 与 WebSocket 输出均不可用。未写入任何媒体，可从 ComfyUI 输出目录按 promptId 手动恢复。`);
                    }
                    // executed 没带 outputs 且 history 也取不到：再等一会，但不再走慢速 missing 计数
                    if (Date.now() - wsCompletedAt > 60000) { closeWs(); throw new Error(`ComfyUI 已在 WebSocket 中报告目标 promptId ${body.prompt_id} 完成，但 history 与 WebSocket 输出均不可用；未写入任何媒体。`); }
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                    continue;
                }
                // WS 在我们拿到 executed 之前就关闭了：不再直接 fail，
                // 而是退回 /history 轮询——ComfyUI 可能已完成但 WS 因代理超时/负载高等原因提前断开，
                // 任务本身仍在执行或已完成，结果在 /history 或 /output 里。
                // 仅在 /history 也长期无果时才最终 fail，避免"ComfyUI 实际跑完了但前端收不到结果"。
                if (wsClosed && !wsExecutionDone && !warnedWsFallback) {
                    warnedWsFallback = true;
                    const reason = (wsCloseError as Error | null)?.message || "WebSocket 已关闭但未收到 executed 事件";
                    console.warn(`[comfyui] WS 提前断开，退回 /history 轮询：${reason}`);
                    // 不再 throw，继续走下面的 /history 轮询
                }
                const historyRead = await readComfyHistory(comfyUrl, body.prompt_id, controller.signal);
                if (historyRead.kind === "unavailable") {
                    // ComfyUI 可能只是重启/瞬断：先按 clientId 观察一段时间再决定失败，
                    // 否则"跑完了但此刻连不上"会被记成失败，重跑又要再加载一遍大模型。
                    const recovered = await this.awaitComfyOfflineRecovery(comfyUrl, task.id, body.prompt_id, controller.signal);
                    if (recovered.kind === "reclaimed") {
                        missingHistoryCount = 0;
                        consecutiveMissingInQueue = 0;
                        await new Promise((resolve) => setTimeout(resolve, 1500));
                        continue;
                    }
                    closeWs();
                    if (recovered.kind === "gone") throw new Error(`ComfyUI 已重启，队列与 history 中都找不到本任务（clientId=${task.id}，promptId=${body.prompt_id}）；本次未产出任何媒体，可直接重跑。`);
                    throw new ComfyUnavailableError(body.prompt_id, historyRead.code);
                }
                if (historyRead.kind === "history") {
                    const item = exactHistoryEntry(historyRead.history, body.prompt_id);
                    const statusStr = item?.status?.status_str;
                    if (statusStr === "error" || statusStr === "failed") {
                        throw new Error(extractComfyErrorMessage(item?.status));
                    }
                    const hasOutputs = !!(item?.outputs && typeof item.outputs === "object" && Object.keys(item.outputs).length > 0);
                    if (statusStr === "success" || item?.status?.completed || hasOutputs) {
                        if (!hasOutputs) {
                            throw new Error(`ComfyUI 执行结束但未产出任何输出，节点可能执行失败：${extractComfyErrorMessage(item?.status)}`);
                        }
                        closeWs();
                        const media = await collectOutputMedia(item!.outputs, comfyUrl, this.deps.media, controller.signal);
                        if (media.length === 0) {
                            throw new Error(`ComfyUI 执行完成但未取回媒体输出，promptId ${body.prompt_id}`);
                        }
                        return withActualSubmission({ promptId: body.prompt_id, outputs: item!.outputs, media, status: item!.status || {} }, body.prompt_id);
                    }
                    if (item === undefined || (typeof item === "object" && Object.keys(item).length === 0)) {
                        missingHistoryCount++;
                        if (missingHistoryCount > 120) {
                            try {
                                const queueResponse = await fetch(`${comfyUrl}/queue`, { signal: controller.signal });
                                if (queueResponse.ok) {
                                    const queue = await queueResponse.json() as { queue_running?: unknown[]; queue_pending?: unknown[] };
                                    const entries = [...(queue.queue_running || []), ...(queue.queue_pending || [])];
                                    const stillQueued = entries.some((entry) => Array.isArray(entry) && entry.length > 0 && (String(entry[0] || "") === body.prompt_id || String(entry[0] || "").includes(body.prompt_id || "")));
                                    if (!stillQueued) {
                                        consecutiveMissingInQueue++;
                                        if (consecutiveMissingInQueue >= 2) throw new Error(`目标 promptId ${body.prompt_id} 的 history 与 WebSocket 输出均不可用；未写入任何媒体，可从 ComfyUI 输出目录按 promptId 手动恢复。`);
                                    } else {
                                        consecutiveMissingInQueue = 0;
                                    }
                                }
                            } catch (error) {
                                if (error instanceof Error && error.message.includes("ComfyUI 执行记录中找不到")) throw error;
                            }
                            missingHistoryCount = 90;
                        }
                    } else {
                        missingHistoryCount = 0;
                        consecutiveMissingInQueue = 0;
                    }
                } else if (historyRead.kind === "missing") {
                    // A missing history entry is not proof that this prompt failed.
                    missingHistoryCount++;
                }
                await new Promise((resolve) => setTimeout(resolve, 1500));
            }
        } finally {
            closeWs();
            await prepared.cleanup();
        }
    }

    private async cancelComfyExecution(taskId: string) {
        const execution = this.comfyExecutions.get(taskId);
        if (!execution) return;
        await this.cancelPromptExecution(execution.url, execution.promptId, taskId);
    }

    async cancelPromptExecution(comfyUrl: string, promptId: string | undefined, taskId: string) {
        const url = comfyUrl.replace(/\/$/, "");
        const errors: string[] = [];
        // ComfyUI 执行重节点时 HTTP 响应普遍滞后 1~8s（GIL 饥饿），服务挂死时永不返回。
        // /interrupt 与 /queue delete 都是服务端标志位，客户端超时放弃不影响其最终生效；
        // 但取消 Promise 必须有上限，否则 execute 的清理 await 与 h3 队列槽位会被永久占用。
        const cancelFetch = async (label: "queue-delete" | "interrupt", path: string, body: string) => {
            const finish = watchSlowOperation(slowOperationLogger ??= createLogger("comfyui"), `comfy.cancel.${label}`);
            try {
                const response = await fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(5_000) });
                finish(`http-${response.status}`);
                if (!response.ok) errors.push(`${path} HTTP ${response.status}`);
            } catch (error) {
                const timedOut = error instanceof Error && error.name === "TimeoutError";
                finish(timedOut ? "timeout" : "network-error");
                errors.push(timedOut
                    ? `${path} 等待超过 5s（ComfyUI 忙碌或挂起；取消标志已发出，将在其空闲后生效）`
                    : error instanceof Error ? error.message : String(error));
            }
        };
        // 两个请求相互独立：并行发出，取消 Promise 的上限就是单个请求的超时而不是两者之和。
        await Promise.all([
            ...(promptId ? [cancelFetch("queue-delete", "/queue", JSON.stringify({ delete: [promptId] }))] : []),
            cancelFetch("interrupt", "/interrupt", JSON.stringify(promptId ? { prompt_id: promptId } : {})),
        ]);
        if (errors.length) this.deps.tasks.addEvent(taskId, "cancel_error", { promptId, errors });
    }

    public async upload(file: string, signal: AbortSignal, comfyUrl = this.url) {
        const { readFile } = await import("node:fs/promises");
        // 同 localH3Input：输入路径可能来自存量任务，文件早已被清理；直接 readFile 只会抛 ENOENT。
        if (!fs.existsSync(file))
            throw new Error(`媒体文件丢失：ComfyUI 输入 ${file} 已不在磁盘上（该素材可能已被清理）。请重新选择参考素材，或重新提交本段。`);
        const data = await readFile(file);
        const form = new FormData();
        form.set("image", new Blob([data]), path.basename(file));
        form.set("overwrite", "true");
        const response = await fetch(`${comfyUrl}/upload/image`, { method: "POST", body: form, signal });
        if (!response.ok) throw new Error(`ComfyUI upload failed: HTTP ${response.status}`);
        const body = await response.json() as { name?: string };
        if (!body.name) throw new Error("ComfyUI upload did not return a filename");
        return body.name;
    }

    /** H3 从独立媒体库复制本次输入，ComfyUI 目录只保存执行副本。 */
    private async localH3Input(file: string, signal: AbortSignal, comfyUrl: string) {
        signal.throwIfAborted();
        // 输入可能是存量任务里记下来的路径（回放/重试/历史记录），对应文件可能早被清理——
        // 媒体被删、或一次性输入从未登记进 media_files。交给 copyComfyInput 只会抛出
        // ENOENT/复制失败，失败信息里看不出是哪张图、哪段视频不见了，所以在这里按房内
        // 措辞（"媒体文件丢失"）先讲清楚，并给出可执行的下一步。
        if (!fs.existsSync(file))
            throw new Error(`媒体文件丢失：H3 输入 ${file} 已不在磁盘上（该素材可能已被清理）。请重新选择参考素材，或重新提交本段。`);
        const direct = this.localH3DirectConfig();
        if (!direct.ready) throw new Error("H3 本地输入未就绪；请检查 ComfyUI 根目录，并确保画布媒体库独立于 ComfyUI 安装目录。");
        signal.throwIfAborted();
        // 南风 V15 的图片/视频/音频 COMBO 在 INPUT_TYPES 中只枚举
        // os.listdir(ComfyUI/input)，因此不能提交 infinite-canvas-cache/input/...。
        // 这里保持媒体库独立，只把执行副本平铺到 ComfyUI/input，行为与 /upload/image 一致。
        const name = await copyComfyInput(file, engineDirs().mediaDir, direct.rootDir, true);
        const query = new URLSearchParams({ filename: name, subfolder: "", type: "input" });
        const response = await fetch(`${comfyUrl}/view?${query}`, { method: "HEAD", signal });
        if (!response.ok) throw new Error(`H3 输入副本不可读：ComfyUI 未暴露 ${name}（HTTP ${response.status}）。请检查 ComfyUI input 目录。`);
        return name;
    }

    private fail(id: string, error: unknown) {
        const current = this.deps.tasks.get(id);
        if (!current || ["succeeded", "failed", "cancelled"].includes(current.status)) return;
        const message = error instanceof Error ? error.message : String(error);
        const events = this.deps.tasks.events(id);
        const outcome = readSubmission(current, events)?.record.outcome;
        // 提交窗口内的失败不能简单置 failed：/prompt 可能已入队，只能回查不能重提。
        if (outcome === "unknown") {
            if (isDefiniteRejection(error)) {
                writeSubmission(this.deps.tasks, id, { outcome: "not_submitted", retryClass: "correct_input", provider: "local", force: true });
            } else if (holdUnknownSubmission(this.deps.tasks, id, message)) {
                return;
            }
        }
        this.updateTask(id, { status: "failed", error: message });
        this.deps.tasks.addEvent(id, "error", { error: message });
    }

    private updateTask(id: string, patch: TaskPatch) {
        const task = this.deps.tasks.update(id, patch);
        if (["succeeded", "failed", "cancelled"].includes(task.status)) this.livePreviews.delete(id);
        if (["succeeded", "failed", "cancelled"].includes(task.status)) this.pendingPreviews.delete(id);
        const type = task.status === "succeeded" ? "task.completed" : task.status === "failed" ? "task.failed" : task.status === "queued" || task.status === "running" || task.status === "cancelled" ? "task.updated" : "task.updated";
        this.deps.events?.publish({ type, entityId: id, payload: task });
        if (["succeeded", "failed", "cancelled"].includes(task.status)) void this.deps.onTaskTerminal?.(task);
        return task;
    }
}

/** 只允许 backend 自有运行媒体进入 ComfyUI 本地直读目录。 */
export function localComfyInputName(file: string) {
    return comfyInputName(file, engineDirs().mediaDir);
}

async function prepareH3MotionContext(input: Record<string, unknown>, params: Record<string, unknown>) {
    const previous = String(input.previousVideo || "");
    // 对齐旧画布 (Infinite-Canvas) 行为：只要 Motion Context 开启就先截取前一段的
    // 尾帧（最后 ~22 帧）作为 context，而不是把整段 previousVideo 直接喂给 9108 节点。
    // 递进增噪 (motionContextNoise) 仅控制是否在尾帧上叠加噪声，不再作为「是否截尾帧」的前置条件。
    if (!previous || params.motionContext === false) return { input, cleanup: async () => undefined };
    const target = path.join(engineDirs().mediaDir, `h3-context-${crypto.randomUUID()}.mp4`);
    const noise = params.motionContextNoise === true;
    await buildMotionContextClip(previous, target, {
        frames: Math.round(Number(params.motionContextLength)) || 22,
        alpha: (params.motionContextNoiseAlpha as number) ?? (noise ? 0.45 : 0),
        alphaEnd: (params.motionContextNoiseAlphaEnd as number) ?? (noise ? 0.1 : 0),
        ramp: Math.round(params.motionContextNoiseRampFrames as number) ?? (noise ? 3 : 0),
    });
    return { input: { ...input, previousVideo: target }, cleanup: async () => { try { await rm(target, { force: true }); } catch {} } };
}


async function materializeComfyMedia(url: string, comfyUrl: string, target: string) {
    const source = new URL(url);
    const response = await fetch(`${comfyUrl}/view${source.search}`);
    if (!response.ok) throw new Error(`读取 H3 分段结果失败：HTTP ${response.status}`);
    if (!response.body) throw new Error("读取 H3 分段结果失败：响应没有媒体数据");
    await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), fs.createWriteStream(target, { flags: "wx", mode: 0o600 }));
    return target;
}

async function concatLocalVideos(files: string[]) {
    await mkdir(engineDirs().mediaDir, { recursive: true, mode: 0o700 });
    const { writeFile } = await import("node:fs/promises");
    const output = path.join(engineDirs().mediaDir, `h3-combined-${crypto.randomUUID()}.mp4`);
    const concatList = path.join(path.dirname(files[0]), `concat-${crypto.randomUUID()}.txt`);
    await writeFile(concatList, files.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
    let succeeded = false;
    try {
        try {
            await runProcess(mediaToolPath("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", concatList, "-c", "copy", output]);
        } catch {
            await runProcess(mediaToolPath("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", concatList, "-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart", output]);
        }
        succeeded = true;
        return output;
    } finally {
        await rm(concatList, { force: true });
        if (!succeeded) await rm(output, { force: true });
    }
}

function runProcess(command: string, args: string[]) {
    return new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => { stderr += String(chunk); });
        child.once("error", (error) => reject(new Error(`${command} 启动失败：${error.message}`)));
        child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${command} 失败（${code}）：${stderr.trim().slice(0, 1000)}`)));
    });
}

async function buildWorkflow(preset: string, input: Record<string, unknown>, params: Record<string, unknown>, upload?: (file: string) => Promise<string>) {
    const { readFile } = await import("node:fs/promises");
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const packagedRoot = path.join(packageRoot, "workflows");
    const root = path.resolve(process.env.INFINITE_CANVAS_WORKFLOWS || packagedRoot);
    const files: Record<string, string> = { "z-image": "Z-Image.json", "flux2-klein": "Flux2-Klein.json", "flashvsr-1.1": path.join("custom", "视频修复FlashVSR1.1.json"), "indextts-2.5": "IndexTTS-2.5.json", "drama3-tts": "Drama3-TTS.json" };
    const source = JSON.parse(await readFile(path.join(root, files[preset]), "utf8")) as Record<string, any>;
    const promptText = String(input.prompt || "");
    const promptNode = preset === "z-image" ? source["23"] : preset === "flux2-klein" ? source["168"] : null;
    if (promptNode?.inputs) promptNode.inputs.text = promptText;
    const requestedSeed = Number(params.seed);
    const randomSeed = () => Math.floor(Math.random() * 1125899906842624);
    const seed = Number.isFinite(requestedSeed) && requestedSeed >= 0 ? requestedSeed : randomSeed();
    if (preset === "z-image" && source["144"]?.inputs) { source["144"].inputs.width = Number(params.width || 1024); source["144"].inputs.height = Number(params.height || 1024); }
    if (preset === "z-image" && source["22"]?.inputs) source["22"].inputs.seed = seed;
    if (preset === "flux2-klein") {
        const width = Number(params.width);
        const height = Number(params.height);
        if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
            // The source workflow derives both dimensions from the first
            // reference via GetImageSize. That makes a portrait reference
            // silently force a portrait result even when the UI requested
            // landscape. Override the two actual Flux inputs with the
            // requested canvas dimensions.
            if (source["152"]?.inputs) { source["152"].inputs.width = width; source["152"].inputs.height = height; }
            if (source["156"]?.inputs) { source["156"].inputs.width = width; source["156"].inputs.height = height; }
        }
        // 未显式指定 seed 时随机化，否则画布批量多张会复用模板固定种子得到相同结果。
        if (source["158"]?.inputs) source["158"].inputs.noise_seed = seed;
    }
    if (preset === "flashvsr-1.1" && source["2"]?.inputs) source["2"].inputs.value = Number(params.scale || 2);
    if (preset === "flashvsr-1.1" && source["40"]?.inputs && params.longEdge !== undefined && params.longEdge !== "auto") source["40"].inputs.longer_edge = Number(params.longEdge);
    if (preset === "indextts-2.5") {
        const referenceAudio = String(input.referenceAudio || "");
        if (!referenceAudio) throw new Error("IndexTTS 2.5 需要 referenceAudio 参考音频");
        if (!upload) throw new Error("IndexTTS 2.5 缺少音频上传器");
        source["20"].inputs.audio = await upload(referenceAudio);
        source["30"].inputs.text = promptText;
        source["30"].inputs.language = String(params.language || "ZH");
        const speed = Number(params.speed || 1);
        source["30"].inputs.duration_factor = speed > 0 ? 1 / speed : 1;
        source["30"].inputs.seed = Number.isFinite(Number(params.seed)) ? Number(params.seed) : 0;
        source["40"].inputs.filename_prefix = String(params.filenamePrefix || "tts_audio/IndexTTS_2_5");
    }
    const normalizeSessionName = (name: string) => {
        const match = /^(.*)_\d{5}\.safetensors$/i.exec(name.trim());
        return match ? `${match[1]}.safetensors` : name.trim();
    };
    if (preset === "drama3-tts") {
        // 三条音色来源，优先级：连进来的参考音频（现场克隆） > 自定义 session 文件名 > 下拉 > 默认达妮娅
        const referenceAudio = String(input.referenceAudio || "");
        const customFile = String(params.voice_file || "").trim();
        const rawVoice = String(params.voice || "").trim();
        const pickSession = (value: string) => (/\.safetensors$/i.test(value) ? value : "");   // 非 session 文件名的取值（如前端默认 alloy）视为未选
        // 用户在「工作流管理」里自建的音色字段 id 是 f_xxx，认不出名字；兜底取参数里任何 .safetensors 值。
        const straySession = Object.values(params).map((v) => String(v ?? "")).find((v) => /\.safetensors$/i.test(v)) || "";
        if (referenceAudio) {
            if (!upload) throw new Error("Drama3 自定义音色需要音频上传器");
            const uploaded = await upload(referenceAudio);
            delete source["20"];
            source["21"] = { class_type: "LoadAudio", inputs: { audio: uploaded }, _meta: { title: "参考音频（自定义音色）" } };
            source["22"] = { class_type: "T8DramaTranscribe", inputs: {
                asr_model: "qwen3_asr_1.7b_bf16.safetensors", audio: ["21", 0],
                language: "Chinese", context: "", max_new_tokens: 600 }, _meta: { title: "参考音频转写" } };
            source["23"] = { class_type: "T8DramaReference", inputs: {
                engine: ["10", 0], audio: ["21", 0], transcript: ["22", 0],
                name: "custom_voice", trim_silence: true, normalize: true }, _meta: { title: "实时克隆音色" } };
            source["30"].inputs.references = ["23", 0];
        } else if (/^[(（]/.test(rawVoice) && !pickSession(customFile)) {
            // 纯文本模式：不给任何音色档案/参考音频，模型按 seed 自抽一个音色
            delete source["20"];
            delete source["30"].inputs.references;
        } else {
            source["20"].inputs.session_file = normalizeSessionName(pickSession(customFile) || pickSession(rawVoice) || pickSession(straySession) || "达妮娅.safetensors");
        }
        source["30"].inputs.direction = String(params.direction || "[平静]");
        source["40"].inputs.text = promptText;
        source["40"].inputs.seed = seed;
        const pick = (...keys: string[]) => keys.map((k) => params[k]).find((v) => v !== undefined && v !== null && String(v).trim() !== "");
        const maxFrames = Number(pick("max_frames", "maxFrames"));
        if (Number.isFinite(maxFrames) && maxFrames > 0) source["40"].inputs.max_frames = maxFrames;
        const chunkBytes = Number(pick("chunk_bytes", "chunkBytes"));
        if (Number.isFinite(chunkBytes) && chunkBytes > 0) source["40"].inputs.chunk_bytes = chunkBytes;
        source["60"].inputs.filename_prefix = String(pick("filename_prefix", "filenamePrefix") || "tts_audio/Drama3");
    }
    if (preset === "minimax-h3-deprecated") {
        if (typeof params.modelName === "string" && params.modelName.trim() && source["127"]?.inputs) source["127"].inputs.unet_name = normalizeH3WorkflowModel(params.modelName);
        const duration = Math.max(0.5, Math.min(60, Number(params.duration || 8)));
        const width = Number(params.width || 0);
        const height = Number(params.height || 0);
        if (source["132"]?.inputs) source["132"].inputs.value = duration;
        if (source["115"]?.inputs) {
            if (typeof params.aspectRatio === "string" && params.aspectRatio) source["115"].inputs.aspect_ratio = normalizeH3AspectRatio(params.aspectRatio);
            if (Number.isFinite(Number(params.megapixels)) && Number(params.megapixels) > 0) source["115"].inputs.megapixels = Number(params.megapixels);
        }
        if (width > 0 && height > 0 && source["136"]?.inputs) { source["136"].inputs.width = width; source["136"].inputs.height = height; }
        if (Number.isFinite(Number(params.videoSteps)) && source["124"]?.inputs) source["124"].inputs.steps = Number(params.videoSteps);
        if (Number.isFinite(Number(params.denoise)) && source["124"]?.inputs) source["124"].inputs.denoise = Number(params.denoise);
        if (source["129"]?.inputs && params.seed !== undefined) source["129"].inputs.noise_seed = Number(params.seed);
        // 多 LoRA 槽位链式注入：slot0 走 LoraLoader（带 clip，供 136 的 clip 输入），
        // slot1+ 走 LoraLoaderModelOnly 依次串在 model 链上。无槽位时回退旧 loraName 单 LoRA 路径，
        // 否则只注入 slot0、其余槽位被静默丢弃（表现为"启用了 4 个 LoRA 实际只有第 1 个生效"）。
        const loraSlotList = Array.isArray(params.loraSlots)
            ? (params.loraSlots as Array<Record<string, unknown>>).filter((slot) => slot && typeof slot.name === "string" && String(slot.name).trim() && slot.enabled !== false)
            : [];
        let loraClipRef: [string, number] | undefined;
        if (loraSlotList.length) {
            let modelRef: [string, number] = ["127", 0];
            loraSlotList.forEach((slot, index) => {
                const id = index === 0 ? "9071" : `9075${index - 1}`;
                if (index === 0) {
                    source[id] = { class_type: "LoraLoader", inputs: { model: modelRef, clip: ["128", 0], lora_name: String(slot.name).trim(), strength_model: Number(slot.strength ?? 1), strength_clip: 0 }, _meta: { title: `MiniMax H3 LoRA ${index + 1}` } };
                    loraClipRef = [id, 1];
                } else {
                    source[id] = { class_type: "LoraLoaderModelOnly", inputs: { model: modelRef, lora_name: String(slot.name).trim(), strength_model: Number(slot.strength ?? 1) }, _meta: { title: `MiniMax H3 LoRA ${index + 1}` } };
                }
                modelRef = [id, 0];
            });
            source["124"].inputs.model = modelRef;
            source["126"].inputs.model = modelRef;
        } else if (typeof params.loraName === "string" && params.loraName.trim()) {
            source["9071"] = { class_type: "LoraLoader", inputs: { model: ["127", 0], clip: ["128", 0], lora_name: params.loraName.trim(), strength_model: Number(params.loraStrength ?? 1), strength_clip: 0 }, _meta: { title: "MiniMax H3 LoRA" } };
            source["124"].inputs.model = ["9071", 0];
            source["126"].inputs.model = ["9071", 0];
            loraClipRef = ["9071", 1];
        }
        if (Number(params.combatLoraWeight || 0) > 0) {
            source["9073"] = { class_type: "LoraLoaderModelOnly", inputs: { model: source["124"].inputs.model, lora_name: "Minimax\\H3_Combat_V2.safetensors", strength_model: Number(params.combatLoraWeight) }, _meta: { title: "MiniMax H3 Combat LoRA" } };
            source["124"].inputs.model = ["9073", 0];
            source["126"].inputs.model = ["9073", 0];
        }
        if (Number(params.cinematicLoraWeight || 0) > 0) {
            source["9074"] = { class_type: "LoraLoaderModelOnly", inputs: { model: source["124"].inputs.model, lora_name: "MysticXXX_MMH3-V1.safetensors", strength_model: Number(params.cinematicLoraWeight) }, _meta: { title: "MiniMax H3 Cinematic LoRA" } };
            source["124"].inputs.model = ["9074", 0];
            source["126"].inputs.model = ["9074", 0];
        }
        const requestedMode = String(params.taskMode || (typeof input.video === "string" ? "rv2v" : "r2v"));
        const taskMode = ["t2v", "i2v", "fl2v", "r2v", "v2v", "rv2v"].includes(requestedMode) ? requestedMode : "rv2v";
        if (source["136"]?.inputs && ["t2v", "i2v", "fl2v"].includes(taskMode)) {
            source["136"] = { class_type: "MiniMaxH3ImageToVideo", inputs: { clip: ["128", 0], vae: ["119", 0], prompt: ["138", 0], width: ["115", 0], height: ["115", 1], length: ["131", 1], first_frame: null, last_frame: null }, _meta: { title: `MiniMax H3 ${taskMode.toUpperCase()}` } };
        } else if (source["136"]?.inputs && (taskMode === "rv2v" || taskMode === "v2v")) {
            source["136"] = { class_type: "MiniMaxH3AudioConditioningT8", inputs: { clip: ["128", 0], video_vae: ["119", 0], audio_vae: ["120", 0], prompt: ["138", 0], width: ["115", 0], height: ["115", 1], length: ["131", 1], task_type: "Ref2VA", audio_mode: String(params.audioMode || "native"), audio_denoise_strength: Number(params.audioDenoiseStrength ?? 1), add_source_as_reference: params.addSourceAsReference === true, prompt_primary_audio_ordinal: Number(params.promptPrimaryAudioOrdinal || 0), strict_prompt_tags: params.strictPromptTags !== false, ref_image_size: String(params.refImageSize || "match"), reference_video_policy: String(params.referenceVideoPolicy || "official_2_to_15s") }, _meta: { title: "MiniMax H3 Video Edit (Ref2VA/T8)" } };
        } else if (source["136"]?.inputs && taskMode === "r2v") {
            source["136"] = { class_type: "JZL_MiniMaxH3ReferenceToVideo2", inputs: { clip: ["128", 0], vae: ["119", 0], audio_vae: ["120", 0], prompt: ["138", 0], width: ["115", 0], height: ["115", 1], length: ["131", 1], ref_image_size: String(params.refImageSize || "match"), ref_scale: 1 }, _meta: { title: "MiniMax H3 Reference to Video" } };
        }
        // 把用户输入的 prompt 注入 H3 文本节点（136 的 prompt 输入引用的节点，默认 138）。
        // 之前只改了 canvas-agent 的 buildWorkflow（MCP 路径），backend 这条 UI 路径漏了，导致 UI 运行取不到提示词。
        if (promptText && Array.isArray(source["136"]?.inputs?.prompt)) {
            const textNodeId = source["136"].inputs.prompt[0];
            const textNode = source[textNodeId];
            if (textNode?.inputs) {
                if ("value" in textNode.inputs) textNode.inputs.value = promptText;
                else textNode.inputs.text = promptText;
            }
        }
        if (loraClipRef && source["136"]?.inputs) source["136"].inputs.clip = loraClipRef;
    }
    if (upload) {
        if (preset === "flux2-klein") {
            const refs = Array.isArray(input.references) ? input.references.map(String).slice(0, 3) : [];
            if (!refs.length) throw new Error("Flux2-Klein 至少需要一张参考图");
            // The packaged workflow wires all three reference branches into the
            // conditioning graph. ComfyUI validates every connected LoadImage,
            // so leaving the template's sample filenames in unused branches
            // causes a 400 before the prompt is queued. Reuse the last supplied
            // reference for missing slots; this also makes one- and two-image
            // edits valid without changing the workflow topology.
            const uploaded = [] as string[];
            for (const reference of refs) uploaded.push(await upload(reference));
            for (const [index, nodeId] of ["278", "292", "270"].entries()) if (source[nodeId]?.inputs) source[nodeId].inputs.image = uploaded[Math.min(index, uploaded.length - 1)];
        }
        if (preset === "flashvsr-1.1" && source["10"]?.inputs && typeof input.video === "string") source["10"].inputs.video = await upload(input.video);
        if (preset === "minimax-h3-deprecated") {
            const refs = Array.isArray(input.references) ? input.references.map(String).filter(Boolean).slice(0, 9) : [];
            const uploadedRefs = await Promise.all(refs.map((file) => upload(file)));
            const taskMode = String(params.taskMode || (typeof input.video === "string" ? "rv2v" : "r2v"));
            const imageToVideo = ["t2v", "i2v", "fl2v"].includes(taskMode);
            if (imageToVideo && typeof input.video === "string") throw new Error(`${taskMode} 不接受视频参考，请切换到 rv2v`);
            if (taskMode === "i2v" && uploadedRefs.length !== 1) throw new Error("i2v 需要且只接受 1 张图片作为首帧");
            if (taskMode === "fl2v" && uploadedRefs.length !== 2) throw new Error("fl2v 需要且只接受 2 张图片，依次作为首帧和尾帧");
            if (taskMode === "t2v" && uploadedRefs.length) throw new Error("t2v 不接受图片参考，请清空图片 refs");
            if ((taskMode === "rv2v" || taskMode === "v2v") && typeof input.video !== "string") throw new Error(`${taskMode} 需要至少 1 段视频参考`);
            if (taskMode === "r2v" && typeof input.video === "string") throw new Error("r2v 不接受视频参考，请切换到 rv2v");
            if (taskMode === "v2v" && uploadedRefs.length) throw new Error("v2v 只接受视频参考，不接受图片 refs，请切换到 rv2v");
            if (uploadedRefs[0] && source["137"]?.inputs) source["137"].inputs.image = uploadedRefs[0];
            const refNode = source["136"]?.inputs;
            if (refNode) {
                if (uploadedRefs[0] && !imageToVideo) refNode[source["136"]?.class_type === "JZL_MiniMaxH3ReferenceToVideo2" ? "ref_image_0" : "ref_images.ref_image_0"] = ["137", 0];
                for (let index = 1; index < uploadedRefs.length; index += 1) {
                    const loadId = `913${index}`;
                    source[loadId] = { class_type: "LoadImage", inputs: { image: uploadedRefs[index] }, _meta: { title: `MiniMax H3 reference ${index + 1}` } };
                    if (imageToVideo) refNode[index === 1 ? "last_frame" : `ref_image_${index}`] = [loadId, 0];
                    else if (source["136"]?.class_type === "JZL_MiniMaxH3ReferenceToVideo2") refNode[`ref_image_${index}`] = [loadId, 0];
                    else refNode[`ref_images.ref_image_${index}`] = [loadId, 0];
                }
                if (uploadedRefs[0] && imageToVideo) refNode.first_frame = ["137", 0];
            }
            if (typeof input.video === "string" && source["136"]?.inputs) {
                const videoName = await upload(input.video);
                source["9104"] = { class_type: "LoadVideo", inputs: { file: videoName }, _meta: { title: "MiniMax H3 source video" } };
                source["9105"] = { class_type: "GetVideoComponents", inputs: { video: ["9104", 0] }, _meta: { title: "MiniMax H3 source video frames" } };
                const videoPrefix = source["136"]?.class_type === "JZL_MiniMaxH3ReferenceToVideo2" ? "ref_video_0" : "ref_videos.ref_video_0";
                source["136"].inputs[videoPrefix] = ["9105", 0];
                source["136"].inputs[source["136"]?.class_type === "JZL_MiniMaxH3ReferenceToVideo2" ? "ref_video_audio_0" : "ref_video_audios.ref_video_audio_0"] = ["9105", 1];
            }
            const audios = Array.isArray(input.audios) ? input.audios.map(String).filter(Boolean).slice(0, 3) : [];
            for (const [index, file] of audios.entries()) {
                const audioName = await upload(file);
                const loadId = `914${index}`;
                source[loadId] = { class_type: "LoadAudio", inputs: { audio: audioName }, _meta: { title: `MiniMax H3 audio ${index + 1}` } };
                if (source["136"]?.inputs) source["136"].inputs[source["136"]?.class_type === "JZL_MiniMaxH3ReferenceToVideo2" ? `ref_audio_${index}` : `ref_audios.ref_audio_${index}`] = [loadId, 0];
            }
            // Previous finished clips are never injected. Motion Context uses AV latent.

        }
    }
    return source;
}

// ─────────────────────────────────────────────────────────────────────────
// H3导演台 工作流构造
//
// 默认将前端参数提交给 NanFeng V15 主节点；旧的分拆 API 图保留在下方备用。
// ─────────────────────────────────────────────────────────────────────────
const NANFENG_VHS_CLASS = "VHS_VideoCombine";
const NANFENG_REF2VA_MODES = new Set(["ref2va"]);

/**
 * 防字幕/水印约束。
 *
 * 南风的 NanFengH3PromptDraft 节点靠「不要字幕水印Logo」开关往提示词尾部追加一句约束
 * （见 custom_nodes/nanfeng_prompt_nodes/nodes.py:102-103）。但本后端走的是
 * NanFengH3MultiReferenceGeneratorV15 直连，不经过 PromptDraft，因此该开关永远不会生效——
 * 实测两版提示词（平铺/结构化、都在正文写了禁字幕）输出都在画面底部烧进了中文字幕。
 * 这里按南风的原句补上，作为每段提示词的固定尾缀。
 */
const H3_NO_TEXT_CONSTRAINT = "\n画面不要额外字幕、文字、水印或Logo。";

/**
 * AnyType('*') 透传节点。ComfyUI 的校验（comfy_execution/validation.py）只放行 '*'
 * 输出连到 COMBO 入参：'STRING' → COMBO(list) 会判 return_type_mismatch，提交直接 400。
 * 南风的名字屏障（NanFengH3ReleaseAtStartV15 / …BeforeConditionLoadersV15）返回 STRING，
 * 而 UNETLoader.unet_name / CLIPLoader.clip_name / VAELoader.vae_name 都是 COMBO。
 * 原生单节点能这么连，是因为它的子图在**校验之后**才由执行期展开；静态 API 图必须在中间
 * 过一个 AnyType 透传：名字合法落地，同时把「先释放显存再加载」的依赖关系留在图上。
 * （该节点来自 Impact Pack；缺失时 ComfyUI 会明确报 "node ... does not exist"。）
 */
const H3_NAME_GATE_CLASS = "ImpactExecutionOrderController";

/** 展开流会真的把独立节点插进图里；缺注册时必须在提交前说清，别等 ComfyUI 回 400。 */
async function assertComfyNodeRegistered(comfyUrl: string, classType: string, signal: AbortSignal, message: string) {
    const response = await fetch(`${comfyUrl.replace(/\/$/, "")}/object_info/${classType}`, { signal });
    const info = response.ok ? await response.json() as Record<string, unknown> : {};
    if (!info[classType]) throw new Error(message);
}

/**
 * 只有**合并流**（原生单节点内部的 GraphBuilder 子图）实现、展开流尚未承载的开关。
 * 开着它们却走展开流 = 静默丢功能，所以点名在此并自动退回合并流（保留的后路）。
 * 第一项（面部精修）当前 UI 仍可打开；其余只可能来自历史草稿或 MCP 透传。
 */
const H3_MERGED_ONLY_SWITCHES = [
    "faceRefineEnabled", "secondPassEnabled", "dualSampling",
    "singleFaceRepair", "multiFaceRepair", "globalRepairEnabled", "emptyFiveMinuteTimeline",
    // Sol-Attn / T8 只由原生节点内部实现（SolAttnMiniMaxH3Patcher / MiniMaxH3AudioConditioningT8），
    // 展开流没有对应节点；放进这里才能保证用户打开后真的执行，而不是静默丢弃。
    "solAttnEnabled", "t8Enabled",
] as const;
/** 同上的「非布尔」旧模式：只要不是关闭值就必须走合并流。 */
const H3_MERGED_ONLY_DEFAULTS = [["startupPreparation", "关闭（原始输出）"], ["chunkProcessing", "关闭"]] as const;

/** 本次请求是否必须走合并流；返回触发原因（null = 可以走展开流）。 */
function h3MergedWorkflowReason(params: Record<string, unknown>): string | null {
    if (params.mergedWorkflow === true) return "mergedWorkflow";
    for (const key of H3_MERGED_ONLY_SWITCHES) if (params[key] === true) return key;
    for (const [key, off] of H3_MERGED_ONLY_DEFAULTS) {
        const value = params[key];
        if (value !== undefined && value !== null && String(value).trim() !== "" && String(value) !== off) return key;
    }
    return null;
}

/** 给提示词尾部追加防字幕约束（幂等：已含则不加）。 */
function withNoTextConstraint(prompt: string, noCaption = true): string {
    const body = String(prompt || "");
    if (!noCaption) return body;
    if (!body.trim()) return body;
    if (body.includes("不要额外字幕")) return body;
    return body.trimEnd() + H3_NO_TEXT_CONSTRAINT;
}

/**
 * H3 提交入口。默认走**展开流**（`buildExpandedNanFengV10Workflow`：把南风 V15 内部的
 * GraphBuilder 子图摊成真实节点，与原生节点逐节点等价），只有在下面两种情况下才走
 * **合并流**（单个 `NanFengH3MultiReferenceGeneratorV15` 节点，由它内部展开子图）：
 *
 * 1. `latentConfirmationPhase`：潜空间一采确认的宿主必须是原生节点
 *    （`InfiniteCanvasH3ConfirmedGeneratorV15` 包装的就是它，无法包装展开流）；
 * 2. `mergedWorkflow === true`：显式选择的后路开关。
 */
export async function buildNativeNanFengV15Workflow(input: Record<string, unknown>, params: Record<string, unknown>, upload: (file: string) => Promise<string>, _comfyUrl: string, signal: AbortSignal): Promise<Record<string, any>> {
    if (signal.aborted) throw new Error("任务已取消");
    params = normalizeH3Params(params, true);
    const mode = normalizeNanFengMode(params.mode ?? params.taskMode ?? (typeof input.video === "string" ? "ref2va" : "t2v"));
    if (params.postGenerationOnly === true) {
        params = normalizeH3Params(await resolveNanFengWorkflowParams(_comfyUrl, params, signal), true);
        return buildDecodedH3SecondPassWorkflow(input, params, upload, signal);
    }
    params = normalizeH3Params(await resolveNanFengWorkflowParams(_comfyUrl, params, signal), true);
    if (params.latentUpscaleEnabled === true) {
        if (params.motionContextEnabled === true) throw new Error("V15 潜空间续写与潜空间放大二采不能同时开启；请先关闭其中一项。未提交一采任务。");
        await assertH3LatentUpscalerReady(_comfyUrl, String(params.latentUpscaleModel || ""), signal);
    }
    // 默认展开流；显式后路、以及「展开流还没承载的开关」才退回合并流。二采确认两条流都支持：
    // 展开流自己按同一套锚点切在磁盘快照上（splitH3Confirmation），原生包装节点留给显式后路。
    // 判定只做一次，下面分支共用。
    const mergedReason = h3MergedWorkflowReason(params);
    const useMergedWorkflow = mergedReason !== null;
    const enabledLoraCount = (Array.isArray(params.loraSlots) ? params.loraSlots as Array<Record<string, unknown>> : [])
        .filter(slot => slot && slot.enabled !== false && String(slot.name || "").trim()).length;
    if (useMergedWorkflow && enabledLoraCount > 8) throw new Error("当前合并工作流最多支持 8 个已启用 LoRA；请关闭仅合并流功能后使用展开工作流。");
    if (mergedReason && mergedReason !== "mergedWorkflow") {
        console.warn("[H3 workflow] 该开关只在合并流实现，本次自动走合并流：", mergedReason);
    }
    if (params.latentConfirmationPhase) {
        if (params.latentUpscaleEnabled !== true || !/^[a-f0-9]{64}$/.test(String(params.latentCheckpointId || ""))) throw new Error("潜空间二采确认缺少原任务的一采快照身份");
        if (!useMergedWorkflow) {
            // 展开流自己做同一套切分（splitH3Confirmation），需要 pack 里的两个快照节点。
            await assertComfyNodeRegistered(_comfyUrl, "InfiniteCanvasH3SaveCheckpoint", signal,
                "潜空间一采确认走展开流时需要 InfiniteCanvasH3SaveCheckpoint 节点（InfiniteCanvasH3LatentConfirmation 插件缺失或未重载 ComfyUI）。未提交一采任务。");
            await assertComfyNodeRegistered(_comfyUrl, "InfiniteCanvasH3LoadCheckpoint", signal,
                "潜空间二采确认走展开流时需要 InfiniteCanvasH3LoadCheckpoint 节点（InfiniteCanvasH3LatentConfirmation 插件缺失或未重载 ComfyUI）。未提交二采任务。");
            const expanded = await buildExpandedNanFengV10Workflow(input, params, upload, _comfyUrl, signal);
            return splitH3Confirmation(expanded, String(params.latentConfirmationPhase), String(params.latentCheckpointId));
        }
        const checkpointClass = "InfiniteCanvasH3ConfirmedGeneratorV15";
        const response = await fetch(`${_comfyUrl}/object_info/${checkpointClass}`, { signal });
        const info = response.ok ? await response.json() as Record<string, unknown> : {};
        if (!info[checkpointClass]) throw new Error("潜空间一采确认需要安装 InfiniteCanvasH3LatentConfirmation 节点并重载 ComfyUI。未提交一采任务。");
    } else if (!useMergedWorkflow) return buildExpandedNanFengV10Workflow(input, params, upload, _comfyUrl, signal);
    const refs = Array.isArray(input.references) ? input.references.map(String).filter(Boolean).slice(0, 9) : [];
    const videos = (Array.isArray(input.videos) ? input.videos.map(String).filter(Boolean) : typeof input.video === "string" ? [input.video] : []).slice(0, 3);
    const audios = Array.isArray(input.audios) ? input.audios.map(String).filter(Boolean).slice(0, 3) : [];
    const audioDriveFile = String(params.audioDriveFile || "").trim();
    const referenceAudios = audios;
    const uploadedRefs = await Promise.all(refs.map(upload));
    const uploadedVideos = await Promise.all(videos.map(upload));
    const uploadedAudios = await Promise.all(referenceAudios.map(upload));
    const uploadedDriveAudio = params.audioDrive === true && audioDriveFile ? await upload(audioDriveFile) : "";
    const previousVideo = typeof input.previousVideo === "string" && input.previousVideo ? await upload(input.previousVideo) : "";
    validateNanFengMode(mode, uploadedRefs.length, uploadedVideos.length, uploadedAudios.length, params);
    const slots = Array.isArray(params.loraSlots) ? params.loraSlots : [];
    const value = (key: string, fallback: unknown) => params[key] ?? fallback;
    const selectedAttention = String(value("sageAttention", value("dedicatedAttention", "H3专用Sage加速")));
    const sageAttention = selectedAttention === "关闭" ? "disabled" : selectedAttention === "自动" || selectedAttention === "H3专用Sage加速" ? "auto" : selectedAttention;
    const inputs: Record<string, unknown> = {
        "模型": String(value("modelName", "H3\\DasiwaMinimaxH3_dasiwaREF2VAHybridV1.safetensors")), "文本编码器": String(value("textEncoder", "qwen3vl_32b_minimax_h3_fp8.safetensors")), "文本编码器类型": String(value("textEncoderType", "minimax")), "文本编码器设备": String(value("textEncoderDevice", "default")), "视频VAE": String(value("videoVae", "H3\\minimax_h3_video_vae_fp16.safetensors")), "音频VAE": String(value("audioVae", "H3\\minimax_h3_audio_vae_fp32.safetensors")), "模型权重精度": String(value("precision", "default")),
        "SageAttention": sageAttention, "H3专用注意力": selectedAttention, "允许编译": value("allowCompile", false), "画面比例": normalizeH3AspectRatio(String(value("aspectRatio", "16:9 (Widescreen)"))), "百万像素": Number(value("megapixels", 0.4)), "时长秒": Number(value("duration", 5)), "提示词": withNoTextConstraint(String(input.prompt || ""), value("noCaption", true) !== false), "恒定触发词": String(value("constantTriggerWord", "")), "随机种子": resolveH3Seed(params), "采样器": String(value("sampler", "res_multistep")), "调度器": String(value("scheduler", "simple")), "采样步数": Number(value("steps", 20)), "降噪强度": Number(value("denoise", 1)), "参考图尺寸": String(value("refImageSize", "match")),
        "文生视频": mode === "t2v", "图生视频": mode === "i2v", "首尾帧": mode === "fl2v", "启用LoRA": slots.some((slot: any) => slot?.enabled !== false && String(slot?.name || "").trim()), "启用锁音频": value("lockAudio", false), "开启音频驱动模式": value("audioDrive", false), "音频驱动文件": params.audioDrive === true ? uploadedDriveAudio : "", "运行时预留显存GB": Number(value("reservedVramGb", 0.6)), "启用运行时预留显存": value("runtimeReserveEnabled", false), "启用UniBlockSwap": value("uniBlockSwapEnabled", false), "UniBlockSwap常驻块数": Number(value("uniBlockSwapBlocks", 1)), "启用H3潜空间放大二采": value("latentUpscaleEnabled", false), "H3潜空间放大模型": String(value("latentUpscaleModel", "minimax_h3_latent_upscaler_3d_fp16.safetensors")), "H3潜空间目标百万像素": Number(value("latentUpscaleMegapixels", 1)), "H3潜空间对齐": Number(value("latentUpscaleAlign", 2)), "H3潜空间精度": String(value("latentUpscalePrecision", "bf16")), "H3一采步数": Number(value("h3FirstSteps", 6)), "H3二采步数": Number(value("h3SecondSteps", 4)), "H3完整Sigma序列": String(value("h3FullSigma", "")), "V81一采使用手动Sigma": value("v81ManualSigma", false), "启用实时预览": value("realtimePreviewEnabled", true), "实时预览最长边": Number(value("realtimePreviewLongEdge", 512)), "实时预览帧数": Number(value("realtimePreviewFrames", 12)), "实时预览帧率": Number(value("realtimePreviewFps", 8)), "实时预览JPEG质量": Number(value("realtimePreviewJpegQuality", 75)), "参考图最长边": Number(value("referenceLongEdge", 1920)), "启用H3 SLA": value("slaEnabled", false), "SLA稀疏率": Number(value("slaSparsity", 0.9)), "SLA块大小": String(value("slaBlockSize", "64")), "SLA最短序列": Number(value("slaMinSequence", 4096)), "SLA末尾稠密步数": Number(value("slaDenseLastSteps", 1)), "SLA保护音频": value("slaProtectAudio", true), "SLA指定稠密步": String(value("slaDenseSteps", "0")), "SLA稠密后端": String(value("slaBackend", "comfy_kitchen")), "SLA关闭FP16累加": value("slaDisableFp16Accum", true), "SLA稳定运动": value("slaStabilizeMotion", true),
        // V15 继承链要求完整提交旧字段，即使对应功能未启用也必须显式提交默认值。
        // 参数名必须与共享契约（H3_PARAM_KEYS / Clip 字段）一致：旧写法 solEnabled/solTau… 不在
        // 参数表内，提交前已被过滤，用户打开的 Sol-Attn 实际一直按默认关闭执行。
        "启用SolAttn": value("solAttnEnabled", false), "SolAttn_tau": Number(value("solAttnTau", 1.2)), "SolAttn阈值类型": String(value("solAttnThresholdType", "diag")), "SolAttn精确模式": String(value("solAttnExactMode", "exact_kv")), "SolAttn完整末步": Number(value("solAttnDenseSteps", 1)), "SolAttn末段比例": Number(value("solAttnStepOff", 0)), "SolAttn前缀Token": Number(value("solAttnSinkTokens", 0)),
        "启用T8缓存": value("t8Enabled", false), "T8残差阈值": Number(value("t8ResidualThreshold", 0.12)), "T8开始比例": Number(value("t8StartPercent", 0.08)), "T8结束比例": Number(value("t8EndPercent", 0.95)), "T8连续命中": Number(value("t8MaxConsecutiveHits", 2)), "T8缓存设备": String(value("t8CacheDevice", "cpu")), "T8指标步幅": Number(value("t8MetricStride", 8)), "T8详细日志": value("t8Verbose", false), "固定随机种子": String(value("noiseSeedMode", "random")) === "fixed" || value("fixedSeed", false) === true,
        "启动准备": String(value("startupPreparation", "关闭（原始输出）")), "单人小脸修复": value("singleFaceRepair", false), "多人小脸修复": value("multiFaceRepair", false), "人物1身份参考": String(value("person1Reference", "图片1")), "人物2身份参考": String(value("person2Reference", "图片2")), "人物1图中位置": String(value("person1Position", "自动（最大脸）")), "人物2图中位置": String(value("person2Position", "自动（最大脸）")),
        "全局修复": value("globalRepairEnabled", false), "全局修复倍率": Number(value("globalRepairScale", 1.5)), "Sigma策略": String(value("sigmaStrategy", "原生轨迹（不加步）")), "分块处理（节约显存）": String(value("chunkProcessing", "关闭")), "分块卸载层数": Number(value("chunkOffloadLayers", 50)), "全局修复LoRA模式": String(value("globalRepairLoraMode", "专用4步LoRA")), "全局修复LoRA": String(value("globalRepairLora", "自动选择4步LoRA")), "全局修复LoRA强度": Number(value("globalRepairLoraStrength", 0.75)), "全局修复步数": Number(value("globalRepairSteps", 4)), "全局修复降噪": Number(value("globalRepairDenoise", 0.28)), "全局修复Sigma策略": String(value("globalRepairSigmaStrategy", "最终区间增加1步")), "全局修复范围": String(value("globalRepairRange", "全画面双区")), "低显存注意力分头数": Number(value("lowVramAttentionHeads", 10)),
        "H3二采LoRA模式": String(value("h3SecondLoraMode", "继承一采LoRA")), "H3二采LoRA": String(value("h3SecondLora", "")), "H3二采LoRA强度": Number(value("h3SecondLoraStrength", 0.6)),
    };
    for (let i = 0; i < 9; i += 1) inputs[`图片${i + 1}`] = uploadedRefs[i] || "未选择";
    for (let i = 0; i < 3; i += 1) { inputs[`视频${i + 1}`] = uploadedVideos[i] || "未选择"; inputs[`音频${i + 1}`] = uploadedAudios[i] || "未选择"; }
    for (let i = 0; i < 8; i += 1) { const slot: any = slots[i] || {}; inputs[`LoRA${i + 1}`] = String(slot.name || "未选择"); inputs[`LoRA${i + 1}强度`] = slot.strength === undefined || slot.strength === null ? 1 : clampH3LoraStrength(slot.strength); inputs[`LoRA${i + 1}启用`] = slot.enabled !== false && Boolean(String(slot.name || "").trim()); }
    for (const [target, source, fallback] of [["视频西格玛偏移", "videoSigmaShift", 12], ["音频西格玛偏移", "audioSigmaShift", 3], ["启用双采样", "dualSampling", false], ["双采后段比例", "dualSamplingRatio", 0.5], ["双采后段采样器", "dualSampler", "res_multistep"], ["启用高清二采", "secondPassEnabled", false], ["一采步数", "firstPassSteps", 20], ["二采百万像素", "secondPassMegapixels", 1], ["二采放大方法", "secondPassUpscaleMethod", "lanczos"], ["二采步数", "secondPassSteps", 6], ["二采降噪", "secondPassDenoise", 0.2], ["二采采样器", "secondPassSampler", "res_multistep"], ["二采调度器", "secondPassScheduler", "simple"], ["二采模型", "secondPassModel", "跟随一采模型（质量优先）"], ["二采起始Sigma", "secondPassSigma", 0.2], ["H3二采Sigma", "h3SecondSigma", "0.35, 0.22, 0.12, 0.05, 0"], ["启用RTX视频超分", "rtxEnabled", false], ["RTX缩放方式", "rtxResizeMode", "倍数缩放"], ["RTX缩放倍数", "rtxScale", 2], ["RTX目标宽度", "rtxWidth", 1920], ["RTX目标高度", "rtxHeight", 1080], ["RTX质量", "rtxQuality", "ULTRA"], ["音频驱动当前起点", "audioDriveStart", 0], ["音频驱动当前终点", "audioDriveEnd", 0]] as Array<[string, string, unknown]>) inputs[target] = value(source, fallback);
    // 终点留空（0）语义与展开流一致：按当前分镜时长补到片尾。原生节点要求终点>起点，
    // 直接转发 0 会让「展开流能跑、合并流报参数错误」这种差异再次出现。
    if (params.audioDrive === true) {
        const driveStart = Number(value("audioDriveStart", 0)) || 0;
        const driveEnd = Number(value("audioDriveEnd", 0)) || 0;
        if (driveEnd <= driveStart) inputs["音频驱动当前终点"] = driveStart + Number(value("duration", 5));
    }
    inputs["空5分钟时间轴模式"] = value("emptyFiveMinuteTimeline", false);
    inputs["启用TAEH3彩色预览"] = value("taeh3Enabled", false);
    inputs["启用潜空间续写"] = value("motionContextEnabled", false);
    inputs.context_length = String(value("contextLength", "22"));
    inputs.audio_context_length = Number(value("audioContextLength", 24));
    inputs["潜空间续写任务"] = String(value("continuationTask", ""));
    inputs["启用续写音频精修"] = value("continuationAudioRefineEnabled", false);
    inputs["续写接缝噪声模式"] = String(value("continuationSeamNoiseMode", "block"));
    // 接缝加噪只暴露一个开关。开关打开而强度缺失时，用实测校准值兜底：
    // 真实 V15 video latent std 1.024，旧版像素 alpha=0.45 的可见噪声相当于
    // 全幅 5.2%，即潜空间 0.053。开关关闭时强度强制为 0（硬接缝），
    // 避免上一段残留的数值在关掉开关后仍然生效。
    const seamNoiseOn = value("continuationSeamNoiseEnabled", false) === true;
    inputs["续写接缝噪声"] = seamNoiseOn ? (Number(value("continuationSeamNoise", 0)) || 0.053) : 0;
    inputs["续写接缝噪声种子"] = Math.round(Number(value("continuationSeamNoiseSeed", 0)) || 0);
    inputs["续写接缝噪声斜坡"] = seamNoiseOn
        ? Math.max(0, Math.min(56, Math.round(Number(value("continuationSeamNoiseRamp", 3)) || 0)))
        : 0;
    inputs["续写音频降噪强度"] = Number(value("continuationAudioDenoise", 0.3));
    inputs["续写音频精修步数"] = Number(value("continuationAudioSteps", 4));
    inputs["续写音频采样器"] = String(value("continuationAudioSampler", "euler"));
    inputs["续写音频调度器"] = String(value("continuationAudioScheduler", "simple"));
    inputs["启用TRT视频VAE"] = value("trtVideoVaeEnabled", false);
    inputs["TRT视频解码引擎"] = String(value("trtDecoderEngine", "None"));
    inputs["TRT视频编码引擎"] = String(value("trtEncoderEngine", "None"));
    inputs["DLSS超分模式"] = String(value("dlssUpscaleMode", "关闭"));
    inputs["启用DLSS补帧"] = value("dlssFrameInterpolationEnabled", false);
    for (const [target, source, fallback] of [
        ["DLSS_video_upscale_mode", "dlssVideoUpscaleMode", "1.5× (Quality)"], ["DLSS_video_require_neural_upscaling", "dlssVideoRequireNeuralUpscaling", false], ["DLSS_video_nr_preset", "dlssVideoNrPreset", "Default"], ["DLSS_video_nr_style", "dlssVideoNrStyle", "Default"], ["DLSS_video_nr_intensity", "dlssVideoNrIntensity", 1], ["DLSS_video_local_tone_strength", "dlssVideoLocalToneStrength", 1], ["DLSS_video_local_structure_strength", "dlssVideoLocalStructureStrength", 1], ["DLSS_video_skin_structure_strength", "dlssVideoSkinStructureStrength", -1], ["DLSS_video_automatic_mask", "dlssVideoAutomaticMask", false], ["DLSS_video_dlss_model_preset", "dlssVideoModelPreset", "Default"], ["DLSS_video_encoding_quality", "dlssVideoEncodingQuality", "Max"], ["DLSS_video_video_codec", "dlssVideoCodec", "H.264"], ["DLSS_video_container", "dlssVideoContainer", "MP4"], ["DLSS_video_rename", "dlssVideoRename", "Auto"], ["DLSS_video_custom_suffix", "dlssVideoCustomSuffix", "_DLSS5"], ["DLSS_video_hdr_mode", "dlssVideoHdrMode", false], ["DLSS_video_output_detail_strength", "dlssVideoOutputDetailStrength", 1], ["DLSS_fg_output_fps", "dlssFgOutputFps", "60"], ["DLSS_fg_dlss_engine", "dlssFgEngine", "Auto"], ["DLSS_fg_encoding_quality", "dlssFgEncodingQuality", "Max"], ["DLSS_fg_video_codec", "dlssFgVideoCodec", "H.264"], ["DLSS_fg_container", "dlssFgContainer", "MP4"], ["DLSS_fg_rename", "dlssFgRename", "Auto"], ["DLSS_fg_custom_suffix", "dlssFgCustomSuffix", "_DLSSFG"], ["DLSS_fg_hdr_mode", "dlssFgHdrMode", false]] as Array<[string, string, unknown]>) inputs[target] = value(source, fallback);
    for (const [target, source, fallback] of [["南风ER_solver_type", "erSolverType", "ER-SDE"], ["南风ER_max_stage", "erMaxStage", 3], ["南风ER_eta", "erEta", 1], ["南风ER_s_noise", "erSNoise", 1]] as Array<[string, string, unknown]>) inputs[target] = value(source, fallback);
    if (params.nativeLoaderCacheSupported === true) inputs["复用加载器缓存"] = params.keepModelCache === true;
    const graph: Record<string, any> = { nf_v15: { class_type: NANFENG_H3_CLASS, inputs } };
    if (params.latentConfirmationPhase) {
        graph.nf_v15.class_type = "InfiniteCanvasH3ConfirmedGeneratorV15";
        inputs.checkpoint_phase = String(params.latentConfirmationPhase);
        inputs.checkpoint_id = String(params.latentCheckpointId);
    }
    let outputImages: [string, number] = ["nf_v15", 0];
    let outputAudio: [string, number] = ["nf_v15", 1];
    if (params.faceRefineEnabled === true) {
        const modelName = String(inputs["模型"]);
        graph.face_model = { class_type: "UNETLoader", inputs: { unet_name: modelName, weight_dtype: String(inputs["模型权重精度"]) } };
        let faceModel: [string, number] = ["face_model", 0];
        slots.slice(0, 8).forEach((slot: any, index: number) => {
            if (slot?.enabled === false || !String(slot?.name || "").trim()) return;
            const id = `face_lora_${index + 1}`;
            graph[id] = { class_type: "LoraLoaderModelOnly", inputs: { model: faceModel, lora_name: String(slot.name).trim(), strength_model: Number(slot.strength ?? 1) } };
            faceModel = [id, 0];
        });
        graph.face_clip = { class_type: "CLIPLoader", inputs: { clip_name: String(inputs["文本编码器"]), type: String(inputs["文本编码器类型"]), device: String(inputs["文本编码器设备"]) } };
        graph.face_video_vae = { class_type: "VAELoader", inputs: { vae_name: String(inputs["视频VAE"]) } };
        graph.face_audio_vae = { class_type: "VAELoader", inputs: { vae_name: String(inputs["音频VAE"]) } };
        graph.face_refine = { class_type: "MiniMaxH3PostGenerationFaceRefine", inputs: {
            images: ["nf_v15", 0], audio: ["nf_v15", 1], model: faceModel,
            vae: ["face_video_vae", 0], audio_vae: ["face_audio_vae", 0], clip: ["face_clip", 0],
            prompt: String(inputs["提示词"]), seed: Number(inputs["随机种子"]),
            cfg: Number(params.faceRefineCfg ?? 1), shift_video: Number(params.videoSigmaShift ?? 12), shift_audio: Number(params.audioSigmaShift ?? 3),
            detector: String(params.faceRefineDetector || "face_yolov8m.pt"), confidence: Number(params.faceRefineConfidence ?? 0.35),
            crop_factor: Number(params.faceRefineCropFactor ?? 2.5), canvas_size: Number(params.faceRefineCanvasSize ?? 768),
            denoise: Number(params.faceRefineDenoise ?? 0.4), steps: Number(params.faceRefineSteps ?? 8),
            sampler: String(params.faceRefineSampler || "euler"), scheduler: String(params.faceRefineScheduler || "simple"),
            paste_region: String(params.faceRefinePasteRegion || "face_only"), mask_dilation: Number(params.faceRefineMaskDilation ?? 16),
            feather: Number(params.faceRefineFeather ?? 24), colour_match: Number(params.faceRefineColourMatch ?? 1),
            blend: Number(params.faceRefineBlend ?? 1), ref_image_size: String(params.refImageSize || "match"),
            seam_fade_frames: Number(value("seamFaceFadeFrames", 0)), seam_colour_match: Number(value("seamColourMatch", 0)),
            audio_crossfade_ms: Number(value("seamAudioCrossfadeMs", 0)),
        } };
        if (previousVideo && (Number(value("seamFaceFadeFrames", 0)) > 0 || Number(value("seamColourMatch", 0)) > 0 || Number(value("seamAudioCrossfadeMs", 0)) > 0)) {
            graph.seam_previous_video = { class_type: "LoadVideo", inputs: { file: previousVideo } };
            graph.seam_previous_parts = { class_type: "GetVideoComponents", inputs: { video: ["seam_previous_video", 0] } };
            graph.face_refine.inputs.previous_images = ["seam_previous_parts", 0];
            graph.face_refine.inputs.previous_audio = ["seam_previous_parts", 1];
        }
        outputImages = ["face_refine", 0];
        outputAudio = ["face_refine", 1];
    }
    graph.nf_output = { class_type: NANFENG_VHS_CLASS, inputs: { images: outputImages, audio: outputAudio, filename_prefix: "NanFeng_H3", frame_rate: 24, format: "video/h264-mp4", loop_count: 0, pingpong: false, save_output: true } };
    return graph;
}

/** Phase B: decode the durable first-pass MP4 and run the configured post-generation refinement. */
export async function buildDecodedH3SecondPassWorkflow(input: Record<string, unknown>, params: Record<string, unknown>, upload: (file: string) => Promise<string>, signal: AbortSignal): Promise<Record<string, any>> {
    if (signal.aborted) throw new Error("任务已取消");
    params = normalizeH3Params(params, true);
    const source = String(input.video || "").trim();
    if (!source) throw new Error("确认精修缺少已缓存的一采视频");
    const uploaded = await upload(source);
    const modelName = String(params.modelName || "H3\\DasiwaMinimaxH3_dasiwaREF2VAHybridV1.safetensors");
    const graph: Record<string, any> = {
        cached_first_pass: { class_type: "LoadVideo", inputs: { file: uploaded } },
        cached_parts: { class_type: "GetVideoComponents", inputs: { video: ["cached_first_pass", 0] } },
        refine_model: { class_type: "UNETLoader", inputs: { unet_name: modelName, weight_dtype: String(params.precision || "default") } },
        refine_clip: { class_type: "CLIPLoader", inputs: { clip_name: String(params.textEncoder || "qwen3vl_32b_minimax_h3_fp8.safetensors"), type: String(params.textEncoderType || "minimax"), device: String(params.textEncoderDevice || "default") } },
        refine_video_vae: { class_type: "VAELoader", inputs: { vae_name: String(params.videoVae || "H3\\minimax_h3_video_vae_fp16.safetensors") } },
        refine_audio_vae: { class_type: "VAELoader", inputs: { vae_name: String(params.audioVae || "H3\\minimax_h3_audio_vae_fp32.safetensors") } },
    };
    let model: [string, number] = ["refine_model", 0];
    const slots = Array.isArray(params.loraSlots) ? params.loraSlots as any[] : [];
    slots.forEach((slot, index) => {
        if (slot?.enabled === false || !String(slot?.name || "").trim()) return;
        const id = `refine_lora_${index + 1}`;
        graph[id] = { class_type: "LoraLoaderModelOnly", inputs: { model, lora_name: String(slot.name).trim(), strength_model: Number(slot.strength ?? 1) } };
        model = [id, 0];
    });
    let images: [string, number] = ["cached_parts", 0];
    let audio: [string, number] = ["cached_parts", 1];
    if (params.faceRefineEnabled === true) {
        const uploadedRefs = await Promise.all((Array.isArray(input.references) ? input.references.map(String).filter(Boolean).slice(0, 9) : []).map(upload));
        addH3FaceRefineNode(graph, "face_refine", {
            images, audio, model, vae: ["refine_video_vae", 0], audio_vae: ["refine_audio_vae", 0], clip: ["refine_clip", 0],
        }, params, uploadedRefs, withNoTextConstraint(String(input.prompt || ""), params.noCaption !== false), resolveH3Seed(params));
        images = ["face_refine", 0]; audio = ["face_refine", 1];
    } else {
        graph.full_frame_refine = { class_type: "MiniMaxH3PostGenerationFullFrameRefine", inputs: {
            images, audio, model, vae: ["refine_video_vae", 0], audio_vae: ["refine_audio_vae", 0], clip: ["refine_clip", 0],
            prompt: withNoTextConstraint(String(input.prompt || ""), params.noCaption !== false), seed: resolveH3Seed(params),
            steps: Number(params.h3SecondSteps ?? params.secondPassSteps ?? 4), denoise: Number(params.secondPassDenoise ?? params.denoise ?? 0.28), sampler: String(params.secondPassSampler || params.sampler || "res_multistep"), scheduler: String(params.secondPassScheduler || params.scheduler || "simple"), target_megapixels: Number(params.latentUpscaleMegapixels ?? params.secondPassMegapixels ?? params.megapixels ?? 0.4),
            cfg: Number(params.cfg ?? 1), shift_video: Number(params.videoSigmaShift ?? 12), shift_audio: Number(params.audioSigmaShift ?? 3),
        } };
        images = ["full_frame_refine", 0]; audio = ["full_frame_refine", 1];
    }
    graph.nf_output = { class_type: NANFENG_VHS_CLASS, inputs: { images, audio, filename_prefix: "NanFeng_H3_Confirmed", frame_rate: 24, format: "video/h264-mp4", loop_count: 0, pingpong: false, save_output: true } };
    return graph;
}

function addH3FaceRefineNode(
    graph: Record<string, any>,
    id: string,
    baseInputs: Record<string, any>,
    params: Record<string, unknown>,
    uploadedRefs: string[],
    prompt: string,
    seed: number,
) {
    const referenceInputs: Record<string, [string, number]> = {};
    uploadedRefs.forEach((file, index) => {
        const imageId = `${id}_reference_${index + 1}`;
        graph[imageId] = { class_type: "LoadImage", inputs: { image: file } };
        referenceInputs[`reference_${index + 1}`] = [imageId, 0];
    });
    graph[id] = { class_type: "InfiniteCanvasH3FaceRefine", inputs: {
        ...baseInputs,
        ...referenceInputs,
        prompt, seed,
        cfg: Number(params.faceRefineCfg ?? 1), shift_video: Number(params.videoSigmaShift ?? 12), shift_audio: Number(params.audioSigmaShift ?? 3),
        detector: String(params.faceRefineDetector || "face_yolov8m.pt"), confidence: Number(params.faceRefineConfidence ?? 0.35),
        crop_factor: Number(params.faceRefineCropFactor ?? 2.5), canvas_size: Number(params.faceRefineCanvasSize ?? 768),
        denoise: Number(params.faceRefineDenoise ?? 0.4), steps: Number(params.faceRefineSteps ?? 8),
        sampler: String(params.faceRefineSampler || "euler"), scheduler: String(params.faceRefineScheduler || "simple"),
        paste_region: String(params.faceRefinePasteRegion || "face_only"), mask_dilation: Number(params.faceRefineMaskDilation ?? 16),
        feather: Number(params.faceRefineFeather ?? 24), colour_match: Number(params.faceRefineColourMatch ?? 1),
        blend: Number(params.faceRefineBlend ?? 1), ref_image_size: String(params.refImageSize || "match"),
    } };
}

/**
 * 展开流：把南风 V15 主节点内部的 GraphBuilder 子图 1:1 展平成真实 ComfyUI 节点，
 * 让「V15 原生节点能做的」与「展开流能做的」完全一致——TRT 视频 VAE、潜空间续写
 * （Motion Context）、续写音频精修、续写 AV latent 落盘、DLSS 输出与补帧、南风 ER
 * 采样器、预分配显存、UniBlockSwap、TAEH3 彩色预览、SLA、潜空间放大二采、8 槽 LoRA、
 * 真彩预览桥全部显式建节点。
 *
 * 唯一准绳是 custom_nodes/nanfeng_prompt_nodes_v15/h3_generator.py 的 generate()，
 * 等价性由 backend/src/comfyui/h3-expanded-parity.test.ts 守住。
 *
 * 2026-10 起这是 H3 的**默认提交路径**；老的合并流（原生单节点）退为显式后路，
 * 用 `mergedWorkflow === true` 选择，二采确认则强制走合并流。
 */
export async function buildExpandedNanFengV10Workflow(
    input: Record<string, unknown>,
    params: Record<string, unknown>,
    upload: (file: string) => Promise<string>,
    comfyUrl: string,
    signal: AbortSignal,
): Promise<Record<string, any>> {
    void comfyUrl;
    if (signal.aborted) throw new Error("任务已取消");
    params = normalizeH3Params(params, true);
    const mode = normalizeNanFengMode(params.mode ?? params.taskMode ?? (typeof input.video === "string" ? "ref2va" : "t2v"));
    const value = (key: string, fallback: unknown) => params[key] ?? fallback;
    const keepLoaderCache = params.nativeLoaderCacheSupported === true && params.keepModelCache === true;
    const duration = Math.max(1, Math.min(15, Number(params.duration || 5)));
    const frames = durationToFrames(duration);
    const ratio = normalizeH3AspectRatio(String(params.aspectRatio || "16:9 (Widescreen)"));
    const megapixels = Number(params.megapixels || 0.4);
    const referenceLongEdge = Number(params.referenceLongEdge || 1920);
    const graph: Record<string, any> = {};
    const node = (id: string, class_type: string, inputs: Record<string, any>) => {
        graph[id] = { class_type, inputs, _meta: { title: id } };
        return (output = 0): [string, number] => [id, output];
    };
    /** 把名字屏障的 STRING 输出接到 COMBO 入参上：中间插一个 AnyType 透传（取 value 口）。 */
    const nameGate = (id: string, source: [string, number]) => node(id, H3_NAME_GATE_CLASS, { signal: source, value: source })(1);
    const modelName = String(params.modelName || "H3\\DasiwaMinimaxH3_dasiwaREF2VAHybridV1.safetensors");
    const textEncoder = String(params.textEncoder || "qwen3vl_32b_minimax_h3_fp8.safetensors");
    const videoVaeName = String(params.videoVae || "H3\\minimax_h3_video_vae_fp16.safetensors");
    const audioVaeName = String(params.audioVae || "H3\\minimax_h3_audio_vae_fp32.safetensors");
    if (!modelName || !textEncoder || !videoVaeName || !audioVaeName) throw new Error("南风 H3 需要模型、文本编码器、视频 VAE 和音频 VAE");

    const refs = Array.isArray(input.references) ? input.references.map(String).filter(Boolean).slice(0, 9) : [];
    const videos = (Array.isArray(input.videos) ? input.videos.map(String).filter(Boolean) : typeof input.video === "string" ? [input.video] : []).slice(0, 3);
    const audios = Array.isArray(input.audios) ? input.audios.map(String).filter(Boolean).slice(0, 3) : [];
    const audioDriveFile = String(params.audioDriveFile || "").trim();
    const audioDriveEnabled = params.audioDrive === true;
    const lockAudioEnabled = params.lockAudio === true && mode === "ref2va";
    // 音频驱动用专属音频替代普通参考音频（与原生 generate() 的 reference_audio_names 一致）。
    const referenceAudios = audioDriveEnabled ? [audioDriveFile].filter(Boolean) : audios;
    const uploadedRefs = await Promise.all(refs.map(upload));
    const uploadedVideos = await Promise.all(videos.map(upload));
    const uploadedAudios = await Promise.all(referenceAudios.map(upload));
    const uploadedDriveAudio = audioDriveEnabled && audioDriveFile ? await upload(audioDriveFile) : "";
    const audioDriveIndex = audioDriveEnabled ? referenceAudios.indexOf(audioDriveFile) : -1;
    if (audioDriveEnabled && audioDriveIndex < 0) throw new Error("音频驱动文件必须来自当前参考音频槽位");
    validateNanFengMode(mode, uploadedRefs.length, uploadedVideos.length, uploadedAudios.length, params);

    // ── 起始释放：同时是四个 Loader 名称的依赖屏障（先行卸载旧模型 / 预留显存）──
    // 连续生成模式（keepModelCache）只让「条件链」脱钩，起始释放必须每任务执行：
    // 它负责卸载上一任务的模型、设 EXTRA_RESERVED_VRAM；跳过它会让显存带着上一段的状态进入采样，
    // 实测同一段第二次跑会从 3'41" 退化到 10'33"（显存打满、持续换入换出）。
    const reuseConditioning = params.keepModelCache === true;
    const reserved = params.runtimeReserveEnabled === true ? Number(value("reservedVramGb", 0.6)) : 0;
    const start = node("nf_start", "NanFengH3ReleaseAtStartV15", {
        unet_name: modelName, clip_name: textEncoder, video_vae_name: videoVaeName, audio_vae_name: audioVaeName,
        reserved_vram_gb: reserved, keep_loader_cache: reuseConditioning ? false : keepLoaderCache,
    });

    // ── DiT + LoRA + 注意力/加速补丁链（顺序与原生 generate() 一致）──
    const baseModelForSecondPass = node("nf_model", "UNETLoader", { unet_name: nameGate("nf_gate_unet", start(0)), weight_dtype: String(value("precision", "default")) })(0);
    let model: [string, number] = baseModelForSecondPass;
    const loraSlots = Array.isArray(params.loraSlots) ? params.loraSlots as any[] : [];
    loraSlots.forEach((slot, index) => {
        if (slot?.enabled === false || typeof slot?.name !== "string" || !slot.name.trim()) return;
        model = node(`nf_lora_${index + 1}`, "LoraLoaderModelOnly", { model, lora_name: slot.name.trim(), strength_model: clampH3LoraStrength(slot.strength ?? 1) })(0);
    });
    const slaEnabled = params.slaEnabled === true;
    const selectedH3Attention = String(value("dedicatedAttention", "H3专用Sage加速"));
    let sage = String(value("sageAttention", value("dedicatedAttention", "H3专用Sage加速")));
    if (sage === "自动") sage = "auto"; else if (sage === "关闭") sage = "disabled";
    if (slaEnabled) {
        // SLA 独占 H3 自注意力；通用 / H3 Sage 选择被旁路（与原生一致）。
        sage = "disabled";
        model = node("nf_sla", "H3SLAAttention", {
            model, enabled: true, sparsity_ratio: Number(value("slaSparsity", 0.9)), block_size: String(value("slaBlockSize", "64")),
            min_seq_len: Number(value("slaMinSequence", 4096)), dense_last_steps: Number(value("slaDenseLastSteps", 1)),
            protect_audio: value("slaProtectAudio", true) !== false, dense_steps: String(value("slaDenseSteps", "0")),
            dense_backend: String(value("slaBackend", "comfy_kitchen")), disable_fp16_accum: value("slaDisableFp16Accum", true) !== false,
            stabilize_motion: value("slaStabilizeMotion", true) !== false,
        })(0);
    } else if (selectedH3Attention === "H3专用Sage加速") {
        model = node("nf_h3_attention", "MiniMaxH3MemoryEfficientSageAttentionPatch", { model })(0);
    } else if (sage !== "disabled") {
        model = node("nf_sage", "PathchSageAttentionKJ", { model, sage_attention: sage, allow_compile: params.allowCompile === true })(0);
    }
    // TE 加速在原生 V15 节点里没有对应输入，展开流也不再注入 TESpeedMiniMaxH3。

    // ── 条件相位：CLIP / 双 VAE 加载屏障 → CLIPLoader + 双 VAELoader ──
    // 三个 Loader 名称必须由屏障节点输出「连过来」而不是写成字面量：这样条件编码阶段
    // 才被强制排在起始释放之后，保持官方工作流「先 CLIP+双 VAE、再 prepare DiT」的节奏。
    const conditionLoaders = node("nf_condition_loaders", "NanFengH3ReleaseBeforeConditionLoadersV15", {
        clip_name: start(1), video_vae_name: start(2), audio_vae_name: start(3), keep_loader_cache: keepLoaderCache,
    });
    // 连续生成模式下，Loader 名称改回字面量：屏障节点的 IS_CHANGED 返回 NaN，
    // 而 ComfyUI 的签名递归包含祖先（comfy_execution/caching.py），挂在它下面会让 CLIPLoader /
    // VAELoader / 条件编码节点每次都是新 key——prompt 没变也要重载 TE 重新编码。
    // 这里放弃「条件编码前先释放」的顺序保证，换取条件缓存可复用；起始释放（nf_start）仍然每任务执行。
    const clipName = reuseConditioning ? textEncoder : nameGate("nf_gate_clip", conditionLoaders(0));
    const clip = node("nf_clip", "CLIPLoader", { clip_name: clipName, type: String(value("textEncoderType", "minimax")), device: String(value("textEncoderDevice", "default")) });
    // TRT 视频 VAE：原生 V15 开启时改用 MiniMaxH3TRTVAELoader 取代普通 VAELoader。
    let videoVae: (output?: number) => [string, number];
    if (params.trtVideoVaeEnabled === true) {
        const decoder = String(value("trtDecoderEngine", "None"));
        const encoder = String(value("trtEncoderEngine", "None"));
        if (decoder === "None" || encoder === "None") throw new Error("已启用 TRT 视频 VAE，但未选择本机编译的 TRT decoder/encoder 引擎。请先选择引擎，或关闭该开关。");
        videoVae = node("nf_video_vae", "MiniMaxH3TRTVAELoader", { decoder, encoder });
    } else {
        const vaeName = reuseConditioning ? videoVaeName : nameGate("nf_gate_video_vae", conditionLoaders(1));
        videoVae = node("nf_video_vae", "VAELoader", { vae_name: vaeName });
    }
    const audioVaeNameInput = reuseConditioning ? audioVaeName : nameGate("nf_gate_audio_vae", conditionLoaders(2));
    const audioVae = node("nf_audio_vae", "VAELoader", { vae_name: audioVaeNameInput });

    const promptBody = withNoTextConstraint(String(input.prompt || "").trim(), params.noCaption !== false);
    const trigger = String(value("constantTriggerWord", "")).trim();
    const prompt = trigger && promptBody ? `${trigger}\n${promptBody}` : trigger || promptBody;

    // 尺寸规则与原生 V15 一致（见 h3V15FirstPassDimensions）：原图比例由画布尺寸节点接管，其余按比例+百万像素换算。
    const originalRatio = String(value("aspectRatio", "")) === "原图比例";
    const firstPass = originalRatio ? { width: 32, height: 32 } : h3V15FirstPassDimensions(ratio, megapixels);
    if (!firstPass) throw new Error(`无法按画面比例计算 H3 尺寸：${ratio}`);
    const { width, height } = firstPass;
    let conditioning: [string, number];
    let latent: [string, number];
    if (mode === "t2v" || mode === "i2v" || mode === "fl2v") {
        // 连续生成模式下不插条件释放节点：它每次执行都会把 NaN 写进下游签名，
        // 让 MiniMaxH3ImageToVideo（prompt 编码就在它内部）永远无法命中缓存。
        const release = reuseConditioning
            ? null
            : node("nf_condition_release", "NanFengH3ReleaseBeforeConditioningV15", { clip: clip(0), vae: videoVae(0), keep_loader_cache: keepLoaderCache });
        const imageInputs: Record<string, any> = { clip: release ? release(0) : clip(0), vae: release ? release(1) : videoVae(0), prompt, width, height, length: frames };
        if (mode === "i2v" || mode === "fl2v") {
            const first = node("nf_first", "LoadImage", { image: uploadedRefs[0] });
            imageInputs.first_frame = node("nf_first_limit", "NanFengH3LimitImageLongEdgeV15", { image: first(0), max_long_edge: referenceLongEdge })(0);
            if (originalRatio) {
                const size = node("nf_original_canvas", "NanFengH3ImageCanvasSize32V15", { image: imageInputs.first_frame, megapixels });
                imageInputs.width = size(0); imageInputs.height = size(1);
            }
            if (mode === "fl2v") {
                const last = node("nf_last", "LoadImage", { image: uploadedRefs[1] });
                imageInputs.last_frame = node("nf_last_limit", "NanFengH3LimitImageLongEdgeV15", { image: last(0), max_long_edge: referenceLongEdge })(0);
            }
        }
        const prepared = node("nf_image_condition", "MiniMaxH3ImageToVideo", imageInputs);
        conditioning = prepared(0); latent = prepared(1);
    } else {
        // Ref2VA：参考素材保持独立原生子节点缓存边界。参考图尺寸必须跟随用户设置，
        // 与合并流传给原生节点的「参考图尺寸」是同一个值：match=缩放到本次生成像素面积，
        // max=短边不超过 2048（不会放大）。写死 max 会让用户的下拉选择静默失效。
        const refInputs: Record<string, any> = {
            clip: clip(0), vae: videoVae(0), audio_vae: audioVae(0),
            prompt: buildNanFengNativePrompt(prompt, uploadedRefs.length, uploadedVideos.map(() => true), uploadedAudios.length),
            width, height, length: frames, ref_image_size: String(value("refImageSize", "match")),
        };
        uploadedRefs.forEach((file, index) => {
            const loaded = node(`nf_image_${index}`, "LoadImage", { image: file });
            refInputs[`ref_images.ref_image_${index}`] = node(`nf_image_limit_${index}`, "NanFengH3LimitImageLongEdgeV15", { image: loaded(0), max_long_edge: referenceLongEdge })(0);
        });
        uploadedVideos.forEach((file, index) => {
            const loaded = node(`nf_video_${index}`, "LoadVideo", { file });
            const parts = node(`nf_video_parts_${index}`, "GetVideoComponents", { video: loaded(0) });
            refInputs[`ref_videos.ref_video_${index}`] = parts(0);
            refInputs[`ref_video_audios.ref_video_audio_${index}`] = parts(1);
        });
        uploadedAudios.forEach((file, index) => {
            const loaded = node(`nf_audio_${index}`, "LoadAudio", { audio: file });
            refInputs[`ref_audios.ref_audio_${index}`] = index === audioDriveIndex
                ? node(`nf_audio_trim_${index}`, "TrimAudioDuration", { audio: loaded(0), start_index: Number(value("audioDriveStart", 0)), duration })(0)
                : loaded(0);
        });
        const prepared = node("nf_ref_condition", "MiniMaxH3ReferenceToVideo", refInputs);
        conditioning = prepared(0); latent = prepared(1);
    }

    // ── 潜空间续写（Motion Context）：载入上一段 AV latent → 条件缝合 → 采样后用 trim_frames 裁尾 ──
    const continuation = h3ExpandedContinuationPlan(params);
    let trimFrames: [string, number] | null = null;
    if (continuation) {
        const previous = node("nf_continuation_load", "MiniMaxH3MotionContextLoadLatent", { latent_path: continuation.folder, clip_index: continuation.index - 1 });
        const seamEnabled = params.continuationSeamNoiseEnabled === true;
        const motionContext = node("nf_continuation", "MiniMaxH3MotionContext", {
            conditioning, vae: videoVae(0), latent,
            context_latent: previous(0), context_length: continuation.contextLength,
            noise_mode: String(value("continuationSeamNoiseMode", "block")),
            noise_std: seamEnabled ? (Number(value("continuationSeamNoise", 0)) || 0.053) : 0,
            noise_seed: Math.round(Number(value("continuationSeamNoiseSeed", 0)) || 0) || resolveH3Seed(params),
            noise_ramp: seamEnabled ? Math.max(0, Math.min(56, Math.round(Number(value("continuationSeamNoiseRamp", 3)) || 0))) : 0,
            audio_context_length: continuation.audioContextLength,
        });
        conditioning = motionContext(0);
        trimFrames = motionContext(1);
    }

    // ── UniBlockSwap（条件编码结束后才安装）──
    let samplingModel: [string, number] = model;
    if (params.uniBlockSwapEnabled === true) {
        samplingModel = node("nf_uniblock", "NanFengH3ApplyUniBlockSwapV15", { model: samplingModel, conditioning_dependency: conditioning, num_blocks: Number(value("uniBlockSwapBlocks", 1)) })(0);
    }
    // ── 锁音频：同一条音频既进参考条件，又编码进目标 AV latent（音频 mask=0 保持不重绘）──
    let samplingLatent: [string, number] = latent;
    let exactAudio: [string, number] | null = null;
    if (lockAudioEnabled) {
        const lockedAudioFile = audioDriveEnabled ? uploadedDriveAudio : uploadedAudios[0];
        if (!lockedAudioFile) throw new Error("开启锁音频后必须提供音频1。");
        const loaded = node("nf_lock_audio", "LoadAudio", { audio: lockedAudioFile });
        const trimmed = node("nf_lock_audio_trim", "TrimAudioDuration", { audio: loaded(0), start_index: audioDriveEnabled ? Number(value("audioDriveStart", 0)) : 0, duration });
        const padded = audioDriveEnabled ? node("nf_lock_audio_pad", "NanFengAudioPadToDurationV15", { audio: trimmed(0), duration })(0) : trimmed(0);
        const lock = node("nf_audio_lock", "MiniMaxH3NativeAudioLockV15", { model: samplingModel, av_latent: samplingLatent, audio_vae: audioVae(0), audio: padded });
        samplingModel = lock(0); samplingLatent = lock(1); exactAudio = lock(2);
    }

    const samplingReleaseInputs: Record<string, any> = { model: samplingModel, conditioning, latent: samplingLatent };
    if (params.nativeClipReleaseSupported === true) samplingReleaseInputs.clip = clip(0);
    const ready = node("nf_sampling_release", "NanFengH3ReleaseBeforeSamplingV15", samplingReleaseInputs);
    let samplingModelRef: [string, number] = ready(0);
    if (params.realtimePreviewEnabled !== false) {
        samplingModelRef = node("nf_preview", "NanFengH3KJPreviewBridgeV15", {
            model: samplingModelRef, target_node_id: String(params.targetNodeId || ""), taeh3_enabled: params.taeh3Enabled === true,
            max_resolution: Number(value("realtimePreviewLongEdge", 512)), jpeg_quality: Number(value("realtimePreviewJpegQuality", 75)),
            preview_frames: Number(value("realtimePreviewFrames", 12)), preview_fps: Number(value("realtimePreviewFps", 8)),
        })(0);
    }
    const guider = node("nf_guider", "BasicGuider", { model: samplingModelRef, conditioning: ready(1) });
    const noise = node("nf_noise", "RandomNoise", { noise_seed: resolveH3Seed(params) });
    // ── Sigma 轨迹与调度器：潜空间二采时步数 = 一采 + 二采（一条完整轨迹再切分）──
    const latentUpscaleRequested = params.latentUpscaleEnabled === true;
    const h3FirstSteps = Number(value("h3FirstSteps", 6));
    const h3SecondSteps = Number(value("h3SecondSteps", 4));
    const fullSigmaText = String(value("h3FullSigma", "")).trim();
    const manualSigmaEnabled = params.v81ManualSigma === true;
    if (fullSigmaText) {
        if (latentUpscaleRequested) validateNanFengFullSigma(fullSigmaText, h3FirstSteps, h3SecondSteps);
        else if (manualSigmaEnabled) validateNanFengSingleSigma(fullSigmaText);
    }
    const scheduler = node("nf_scheduler", "BasicScheduler", {
        model: samplingModelRef, scheduler: String(value("scheduler", "simple")),
        steps: latentUpscaleRequested ? h3FirstSteps + h3SecondSteps : Number(value("steps", 20)),
        denoise: Number(value("denoise", 1)),
    });
    let sigmas: [string, number] = scheduler(0);
    if ((latentUpscaleRequested || manualSigmaEnabled) && fullSigmaText) sigmas = node("nf_sigmas_manual", "ManualSigmas", { sigmas: fullSigmaText })(0);
    // 南风 ER 采样器：原生 V15 用 SamplerER_SDE 取代 KSamplerSelect。
    const samplerName = String(value("sampler", "res_multistep"));
    const sampler: (output?: number) => [string, number] = samplerName === "南风采样器"
        ? node("nf_sampler", "SamplerER_SDE", { solver_type: String(value("erSolverType", "ER-SDE")), max_stage: Number(value("erMaxStage", 3)), eta: Number(value("erEta", 1)), s_noise: Number(value("erSNoise", 1)) })
        : node("nf_sampler", "KSamplerSelect", { sampler_name: samplerName });
    let sampled: (output?: number) => [string, number];
    if (latentUpscaleRequested) {
        const split = node("nf_sigma_split", "SplitSigmas", { sigmas, step: h3FirstSteps });
        const first = node("nf_sample_first", "SamplerCustomAdvanced", { noise: noise(0), guider: guider(0), sampler: sampler(0), sigmas: split(0), latent_image: ready(2) });
        // 神经放大 → 清放大器常驻缓存 → 复用同一条件张量继续二采（不重复加载/编码文本）。
        const ups = node("nf_latent_upscale", "NanFengH3LowPeakLatentUpscalerV15", {
            latent: first(1), model_name: String(value("latentUpscaleModel", "")),
            target_megapixels: Number(value("latentUpscaleMegapixels", 1)), align: Number(value("latentUpscaleAlign", 2)),
            device: "cuda", precision: String(value("latentUpscalePrecision", "fp16")), aspect_ratio: ratio,
        });
        const clear = node("nf_latent_upscale_clear", "NanFengH3ClearUpscalerCacheResidentV15", { latent: ups(0), conditioning: ready(1) });
        const secondGuider = node("nf_second_guider", "BasicGuider", { model: samplingModelRef, conditioning: clear(1) });
        sampled = node("nf_sample_second", "SamplerCustomAdvanced", { noise: noise(0), guider: secondGuider(0), sampler: sampler(0), sigmas: split(1), latent_image: clear(0) });
    } else {
        sampled = node("nf_sample", "SamplerCustomAdvanced", { noise: noise(0), guider: guider(0), sampler: sampler(0), sigmas, latent_image: ready(2) });
    }

    // ── 续写音频精修：解码前对钉住的音频段做一次低步数重绘 ──
    if (continuation && trimFrames && params.continuationAudioRefineEnabled === true) {
        sampled = node("nf_continuation_audio_refine", "NanFengV15ContinuationAudioRefine", {
            model: baseModelForSecondPass, conditioning: ready(1), latent: sampled(0), trim_frames: trimFrames,
            seed: resolveH3Seed(params), audio_denoise: Number(value("continuationAudioDenoise", 0.3)), steps: Number(value("continuationAudioSteps", 4)),
            sampler_name: String(value("continuationAudioSampler", "euler")), scheduler: String(value("continuationAudioScheduler", "simple")),
        });
    }

    // ── 解码：AV NestedTensor 走 NanFeng 双路解码桥（不是普通 VAEDecode）──
    const imageDecode = node("nf_image_decode", "NanFengH3TimedVideoVAEDecodeV15", { samples: sampled(0), vae: videoVae(0) });
    const audioDecode = exactAudio ? null : node("nf_audio_decode", "NanFengH3TimedAudioVAEDecodeV15", { samples: sampled(0), vae: audioVae(0) });
    let images: [string, number] = imageDecode(0);
    let audio: [string, number] = exactAudio ?? (audioDecode as (output?: number) => [string, number])(0);

    // ── 像素域 RTX 超分（DLSS 输出链之前）──
    if (params.rtxEnabled === true) {
        images = node("nf_rtx", "NanFengH3RTXVideoSuperResolutionV15", {
            images, resize_mode: value("rtxResizeMode", "倍数缩放") === "目标尺寸" ? "target dimensions" : "scale by multiplier",
            scale: Number(value("rtxScale", 2)), width: Number(value("rtxWidth", 1920)), height: Number(value("rtxHeight", 1080)), quality: String(value("rtxQuality", "ULTRA")),
        })(0);
    }

    // ── 续写收尾：按上下文帧数裁尾 → 落盘本段完整 AV latent（供下一段续写）──
    if (continuation && trimFrames) {
        const trimmed = node("nf_continuation_trim", "MiniMaxH3MotionContextTrim", { images, trim_frames: trimFrames, audio, fps: 24, match_tail: true });
        const committed = node("nf_continuation_commit", "NanFengV15CommitContinuation", { latent: sampled(0), images: trimmed(0), audio: trimmed(1), folder: continuation.folder, clip_index: continuation.index });
        images = committed(0); audio = committed(1);
    }

    // ── DLSS 输出链（同时是 IMAGE / AUDIO 的透传出口；关闭时原样透传）──
    const post = node("nf_post", "NanFengV15DLSSOutput", dlssOutputInputs(images, audio, params));
    node("nf_output", NANFENG_VHS_CLASS, { images: post(0), audio: post(1), filename_prefix: "NanFeng_H3", frame_rate: 24, format: "video/h264-mp4", loop_count: 0, pingpong: false, save_output: true });
    return graph;
}

/**
 * 展开流里的「潜空间一采确认」切分，与 comfyui-custom-nodes/InfiniteCanvasH3LatentConfirmation
 * 的 `split_confirmation()` 等价：同样只按**结构性锚点**找边界，不认节点 id。
 *   放大器 NanFengH3LowPeakLatentUpscalerV15.latent ← 一采 SamplerCustomAdvanced 的去噪口(1)
 *   一采 sigmas ← SplitSigmas 口0；二采 sigmas ← 同一个 SplitSigmas 口1
 *   一采 guider.conditioning ← NanFengH3ReleaseBeforeSamplingV15 口1
 * 一采：插 InfiniteCanvasH3SaveCheckpoint，把二采结果的下游全部改读快照，再裁掉不可达节点
 *       （放大器与二采都不执行，靠磁盘快照当"边界"）；二采：插 LoadCheckpoint，把一采 latent、
 *       条件张量和剩余 sigmas 全部改读快照。原生流靠 InfiniteCanvasH3ConfirmedGeneratorV15 包住
 *       那一个单节点做这件事；展开流没有可包裹的单节点，所以在这里对同一批锚点做同样的手术。
 * 快照格式与 checkpoint_id 都由 `checkpoint_path()` 约束（pack 内 sha256[64] 校验，两端共用）。
 */
export function splitH3Confirmation(graph: Record<string, any>, phase: string, checkpointId: string) {
    const linkOf = (value: unknown): [string, number] | null =>
        Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "number" ? [value[0], value[1]] : null;
    const sameLink = (a: unknown, b: unknown) => {
        const left = linkOf(a); const right = linkOf(b);
        return Boolean(left && right && left[0] === right[0] && left[1] === right[1]);
    };
    const classes = (classType: string) => Object.keys(graph).filter(id => graph[id].class_type === classType);

    const upscalers = classes("NanFengH3LowPeakLatentUpscalerV15");
    if (upscalers.length !== 1) throw new Error("展开流的 H3 潜空间二采图已变形，找不到唯一的确认边界（NanFengH3LowPeakLatentUpscalerV15）");
    const upscale = graph[upscalers[0]];
    const first = linkOf(upscale.inputs.latent);
    if (!first || graph[first[0]]?.class_type !== "SamplerCustomAdvanced" || first[1] !== 1) throw new Error("H3 一采去噪潜变量不可用，无法建立确认边界");
    const firstId = first[0];
    const sigma = linkOf(graph[firstId].inputs.sigmas);
    if (!sigma || graph[sigma[0]]?.class_type !== "SplitSigmas" || sigma[1] !== 0) throw new Error("H3 一采 sigma 切分点不可用，无法建立确认边界");
    const sigmaId = sigma[0];
    const seconds = Object.keys(graph).filter(id => graph[id].class_type === "SamplerCustomAdvanced" && sameLink(graph[id].inputs.sigmas, [sigmaId, 1]));
    if (seconds.length !== 1) throw new Error("H3 二采剩余 sigma 不可用，无法建立确认边界");
    const secondId = seconds[0];
    const guiderId = linkOf(graph[firstId].inputs.guider)?.[0];
    const conditionLink = guiderId ? graph[guiderId]?.inputs?.conditioning : undefined;
    const readyId = linkOf(conditionLink)?.[0];
    if (!readyId || graph[readyId]?.class_type !== "NanFengH3ReleaseBeforeSamplingV15" || linkOf(conditionLink)?.[1] !== 1) throw new Error("H3 采样前释放边界已变化，无法建立确认边界");
    const ready = graph[readyId];

    const checkpoint = `${firstId}_confirmation_checkpoint`;

    if (phase === "first") {
        graph[checkpoint] = { class_type: "InfiniteCanvasH3SaveCheckpoint", _meta: { title: checkpoint }, inputs: {
            latent: [firstId, 1], conditioning: conditionLink, sigmas: [sigmaId, 1], checkpoint_id: checkpointId } };
        // 二采的输出全部换成"一采快照"，于是二采与放大器都不再是出口的祖先。
        for (const node of Object.values(graph) as any[]) {
            for (const key of Object.keys(node.inputs)) if (linkOf(node.inputs[key])?.[0] === secondId) node.inputs[key] = [checkpoint, 0];
        }
    } else if (phase === "second") {
        if (!/^[a-f0-9]{64}$/.test(checkpointId)) throw new Error("无效的 H3 一采快照身份");
        graph[checkpoint] = { class_type: "InfiniteCanvasH3LoadCheckpoint", _meta: { title: checkpoint }, inputs: { checkpoint_id: checkpointId } };
        for (const node of Object.values(graph) as any[]) {
            for (const key of Object.keys(node.inputs)) {
                const value = node.inputs[key];
                if (sameLink(value, [firstId, 1])) node.inputs[key] = [checkpoint, 0];
                else if (sameLink(value, conditionLink)) node.inputs[key] = [checkpoint, 1];
            }
        }
        ready.inputs.conditioning = [checkpoint, 1];
        ready.inputs.latent = [checkpoint, 0];
        graph[secondId].inputs.sigmas = [checkpoint, 2];
        // The second pass restores encoded conditioning from disk; it must not
        // load the CLIP encoder again just to satisfy the sampling release node.
        delete graph.nf_sampling_release.inputs.clip;
    } else throw new Error(`无效的 H3 确认阶段：${phase}`);

    // 只保留落盘出口（VHS）的祖先：一采阶段必须看不到放大器，二采阶段必须看不到一采采样器。
    // VHS 节点本身也要留着——原生流里它是后端另外加上去的，展开流里它就在图内。
    const roots: Array<[string, number]> = [];
    const needed = new Set<string>();
    for (const [id, node] of Object.entries(graph) as Array<[string, any]>) {
        if (node.class_type !== NANFENG_VHS_CLASS) continue;
        needed.add(id);
        for (const value of Object.values(node.inputs)) { const link = linkOf(value); if (link) roots.push(link); }
    }
    const visit = (value: unknown) => {
        const link = linkOf(value);
        if (link) {
            if (!graph[link[0]] || needed.has(link[0])) return;
            needed.add(link[0]);
            for (const item of Object.values(graph[link[0]].inputs)) visit(item);
            return;
        }
        if (Array.isArray(value)) for (const item of value) visit(item);
        else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
    };
    for (const root of roots) visit(root);
    const pruned: Record<string, any> = {};
    for (const [id, node] of Object.entries(graph)) if (needed.has(id)) pruned[id] = node;
    if (phase === "first" && pruned[upscalers[0]]) throw new Error("H3 一采图仍然通向潜空间放大，确认边界没有生效");
    if (phase === "second" && pruned[firstId]) throw new Error("H3 二采图仍然通向一采采样，确认边界没有生效");
    return pruned;
}

// 兼容旧前端 taskMode（6 值）与 MCP 透传：统一收敛到 V10 的四模式。
function normalizeNanFengMode(raw: unknown): string {
    const value = String(raw || "").toLowerCase();
    if (value === "t2v") return "t2v";
    if (value === "i2v") return "i2v";
    if (value === "fl2v") return "fl2v";
    // r2v / rv2v / v2v 全部归入参考生视频(ref2va)
    return "ref2va";
}

function isH3ModelPath(value: string) {
    return /(?:^|[\\/])h3(?:[\\/]|$)/i.test(value);
}

function validateNanFengMode(mode: string, imageCount: number, videoCount: number, audioCount: number, params: Record<string, unknown>) {
    const refMode = NANFENG_REF2VA_MODES.has(mode);
    if (mode === "t2v" && imageCount) throw new Error("文生视频模式不能上传图片参考，请切换模式或清空图片。");
    if (mode === "i2v" && imageCount !== 1) throw new Error("图生视频模式必须且只接受 1 张图片（首帧）。");
    if (mode === "fl2v" && imageCount !== 2) throw new Error("首尾帧模式必须且只接受 2 张图片（首帧、尾帧）。");
    if (!refMode && (videoCount || audioCount)) throw new Error("当前模式不接受视频或音频参考，请切换到参考生视频(ref2va)。");
    if (!refMode && (params.lockAudio === true || params.audioDrive === true)) throw new Error("锁音频/音频驱动只在参考生视频(ref2va)模式可用。");
    if (params.audioDrive === true && params.lockAudio !== true) throw new Error("智能音频驱动必须同时开启锁音频。");
    if (params.audioDrive === true) {
        if (!String(params.audioDriveFile || "").trim()) throw new Error("智能音频驱动必须提供驱动音频文件。");
        const start = Number(params.audioDriveStart ?? 0);
        const end = Number(params.audioDriveEnd ?? 0);
        if (!Number.isFinite(start) || start < 0) throw new Error("音频驱动起始时间必须是非负数字。");
        if (!Number.isFinite(end) || end < 0 || (end > 0 && end <= start)) throw new Error("音频驱动结束时间必须大于起始时间。");
        if (end > 0 && Math.ceil(end - start) !== Math.trunc(Number(params.duration || 5))) throw new Error("音频驱动裁切时长必须与视频时长一致。");
    }
    if (params.lockAudio === true && audioCount === 0) throw new Error("开启锁音频后必须提供音频1。");
    if (params.lockAudio === true && params.audioDrive !== true && audioCount > 1) throw new Error("普通锁音频只允许使用音频1。");
    if (refMode && imageCount + videoCount + audioCount === 0) throw new Error("参考生视频(ref2va)至少需要一张图片、一个视频或一段音频。");
}

function validateNanFengFullSigma(value: string, firstSteps: number, secondSteps: number) {
    const values = value.match(/[-+]?(?:\d*\.)?\d+(?:[eE][-+]?\d+)?/g)?.map(Number).filter(Number.isFinite) || [];
    const expected = firstSteps + secondSteps + 1;
    if (firstSteps < 1 || secondSteps < 1 || values.length !== expected) throw new Error(`H3 完整 Sigma 序列必须包含 ${expected} 个数值（${firstSteps}+${secondSteps}+1）。`);
    if (values[0] < 0 || values[0] > 1 || Math.abs(values[values.length - 1]) > 1e-6) throw new Error("H3 完整 Sigma 序列必须从 0~1 开始并以 0 结束。");
    for (let index = 1; index < values.length; index += 1) if (values[index] > values[index - 1] + 1e-6) throw new Error("H3 完整 Sigma 序列必须单调递减。");
}

function validateNanFengSingleSigma(value: string) {
    const values = value.match(/[-+]?(?:\d*\.)?\d+(?:[eE][-+]?\d+)?/g)?.map(Number).filter(Number.isFinite) || [];
    if (values.length < 2 || values[0] < 0 || values[0] > 1 || Math.abs(values[values.length - 1]) > 1e-6) throw new Error("H3 一采手动 Sigma 至少需要两个数值，且必须从 0~1 开始并以 0 结束。");
    for (let index = 1; index < values.length; index += 1) if (values[index] > values[index - 1] + 1e-6) throw new Error("H3 一采手动 Sigma 序列必须单调递减。");
}

/** DLSS 输出节点的完整入参：与原生 NanFengV15DLSSOutput 的 schema 一致，缺省即原样透传。 */
function dlssOutputInputs(images: [string, number], audio: [string, number], params: Record<string, unknown>): Record<string, any> {
    const inputs: Record<string, any> = { images, audio };
    const value = (key: string, fallback: unknown) => params[key] ?? fallback;
    for (const [target, source, fallback] of [
        ["DLSS超分模式", "dlssUpscaleMode", "关闭"], ["启用DLSS补帧", "dlssFrameInterpolationEnabled", false],
        ["DLSS_video_upscale_mode", "dlssVideoUpscaleMode", "1.5× (Quality)"], ["DLSS_video_require_neural_upscaling", "dlssVideoRequireNeuralUpscaling", false],
        ["DLSS_video_nr_preset", "dlssVideoNrPreset", "Default"], ["DLSS_video_nr_style", "dlssVideoNrStyle", "Default"],
        ["DLSS_video_nr_intensity", "dlssVideoNrIntensity", 1], ["DLSS_video_local_tone_strength", "dlssVideoLocalToneStrength", 1],
        ["DLSS_video_local_structure_strength", "dlssVideoLocalStructureStrength", 1], ["DLSS_video_skin_structure_strength", "dlssVideoSkinStructureStrength", -1],
        ["DLSS_video_automatic_mask", "dlssVideoAutomaticMask", false], ["DLSS_video_dlss_model_preset", "dlssVideoModelPreset", "Default"],
        ["DLSS_video_encoding_quality", "dlssVideoEncodingQuality", "Max"], ["DLSS_video_video_codec", "dlssVideoCodec", "H.264"],
        ["DLSS_video_container", "dlssVideoContainer", "MP4"], ["DLSS_video_rename", "dlssVideoRename", "Auto"],
        ["DLSS_video_custom_suffix", "dlssVideoCustomSuffix", "_DLSS5"], ["DLSS_video_hdr_mode", "dlssVideoHdrMode", false],
        ["DLSS_video_output_detail_strength", "dlssVideoOutputDetailStrength", 1], ["DLSS_fg_output_fps", "dlssFgOutputFps", "60"],
        ["DLSS_fg_dlss_engine", "dlssFgEngine", "Auto"], ["DLSS_fg_encoding_quality", "dlssFgEncodingQuality", "Max"],
        ["DLSS_fg_video_codec", "dlssFgVideoCodec", "H.264"], ["DLSS_fg_container", "dlssFgContainer", "MP4"],
        ["DLSS_fg_rename", "dlssFgRename", "Auto"], ["DLSS_fg_custom_suffix", "dlssFgCustomSuffix", "_DLSSFG"], ["DLSS_fg_hdr_mode", "dlssFgHdrMode", false],
    ] as Array<[string, string, unknown]>) inputs[target] = value(source, fallback);
    return inputs;
}

/**
 * 南风原生 @ 引用别名 → H3 原生标签。与 h3_generator.py 的 build_native_prompt 逐字对齐：
 * 只有「带音轨的视频」才占 Audio 序号，Audio 序号在视频音轨与音频参考之间连续递增。
 */
function buildNanFengNativePrompt(prompt: string, imageCount: number, videosWithAudio: boolean[], audioCount: number): string {
    const replacements: Record<string, string> = {};
    for (let index = 1; index <= imageCount; index += 1) replacements[`@图片${index}`] = `<Picture ${index}>`;
    let audioOrdinal = 1;
    videosWithAudio.forEach((hasSoundtrack, index) => {
        if (hasSoundtrack) { replacements[`@视频音频${index + 1}`] = `<Audio ${audioOrdinal}>`; audioOrdinal += 1; }
        replacements[`@视频${index + 1}`] = `<Video ${index + 1}>`;
    });
    for (let index = 1; index <= audioCount; index += 1) { replacements[`@音频${index}`] = `<Audio ${audioOrdinal}>`; audioOrdinal += 1; }
    let text = prompt.trim();
    const unknown = new Set<string>();
    for (const match of text.matchAll(/@(图片|视频音频|视频|音频)(\d+)/g)) {
        const alias = `@${match[1]}${match[2]}`;
        if (!(alias in replacements)) unknown.add(alias);
    }
    if (unknown.size) throw new Error(`以下@引用没有对应素材：${[...unknown].sort().join("、")}`);
    for (const source of Object.keys(replacements).sort((a, b) => b.length - a.length)) text = text.split(source).join(replacements[source]);
    return text;
}

/**
 * 潜空间续写计划。展开流不走「南风节点内部拿 unique_id 校验 node」那条路：节点身份由
 * backend 自己指定，所以这里同样校验身份，并复刻原生 latent_continuation.py 的目录算法
 * （json.dumps([...], ensure_ascii=False) 的空格分隔），目录必须已由
 * prepareH3ContinuationSeed 把上一段 AV latent 复制进来。
 */
function h3ExpandedContinuationPlan(params: Record<string, unknown>) {
    if (params.motionContextEnabled !== true) return null;
    const raw = String(params.continuationTask || "").trim();
    if (!raw) throw new Error("V15 潜空间续写请使用「生成当前及后续分镜」；缺少有效的工作流/节点/连续组/本次运行编号。重新批量运行会从当前段安全重置。");
    if (params.latentUpscaleEnabled === true) throw new Error("V15 潜空间续写要求前后采样画布相同，请关闭潜空间放大二采；像素域 RTX 超分不受影响。");
    if (params.lockAudio === true || params.audioDrive === true) throw new Error("V15 潜空间续写暂不与锁音频/音频驱动混用，避免重叠裁切破坏原音轨时间。");
    let data: Record<string, unknown>;
    try {
        data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
        throw new Error("V15 潜空间续写的任务描述符不是合法 JSON。");
    }
    for (const key of ["workflow", "node", "group", "run"]) {
        const text = String(data[key] ?? "");
        if (!text || text.length > 256) throw new Error("V15 潜空间续写缺少有效的工作流/节点/连续组/本次运行编号。");
    }
    if (String(data.node) !== H3_CONTINUATION_NODE_ID) throw new Error("V15 潜空间续写请使用「生成当前及后续分镜」；缺少有效的工作流/节点/连续组/本次运行编号。重新批量运行会从当前段安全重置。");
    const index = Number(data.index);
    if (!Number.isInteger(index) || index < 1 || index > 9999) throw new Error("V15 潜空间续写的本次运行编号必须是 1～9999 的整数。");
    const contextLength = String(params.contextLength ?? "22");
    if (!["5", "22", "39", "56"].includes(contextLength)) throw new Error("V15 context_length 必须为 5/22/39/56。");
    const audioContextLength = Number(params.audioContextLength ?? 24);
    if (!Number.isInteger(audioContextLength) || audioContextLength < 0 || audioContextLength > 240) throw new Error("V15 audio_context_length 必须为 0～240。");
    // 目录必须与原生 latent_continuation.py 以及后台的续写种子算法完全一致，
    // 所以直接复用同一个命名空间函数，不再自己拼一遍 hash。
    const folder = h3ContinuationFolder({ workflow: String(data.workflow), group: String(data.group), run: String(data.run) });
    return { folder, index, contextLength, audioContextLength };
}

function normalizeUrl(value: string) {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error("ComfyUI 地址必须使用 HTTP 或 HTTPS");
    return url.toString().replace(/\/$/, "");
}

function normalizeH3WorkflowModel(value: string) {
    const requested = value.trim();
    // beta4 模型文件已从 ComfyUI models 中移除，统一映射到当前现存的混合模型。
    if (/hybrid_beta4_int8_convrot_2\.safetensors$/i.test(requested)) return "H3\\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors";
    if (/hybrid_beta3_int8_convrot\.safetensors$/i.test(requested)) return "H3\\10Eros_minimax_h3_TURBO-hybrid_beta3_int8_convrot.safetensors";
    const aliases: Record<string, string> = {
        "minimax_h3_ref2va_pruned_int8_convrot.safetensors": "H3\\minimax_h3_ref2va_pruned_int8_convrot.safetensors",
        "minimax_h3_ref2va_int8_convrot.safetensors": "H3\\minimax_h3_ref2va_int8_convrot.safetensors",
        "10eros_max_h3_turbo-hybrid_beta4_int8_convrot_2.safetensors": "H3\\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors",
        "10eros_minimax_h3_turbo-hybrid_beta4_int8_convrot_2.safetensors": "H3\\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors",
    };
    const key = requested.toLowerCase().replace(/^.*[\\/]/, "");
    return aliases[key] || requested;
}

function normalizeComfyChoiceKey(value: string) {
    return value.toLowerCase().replace(/[\\/_\s-]/g, "");
}

function comfyChoiceBasename(value: string) {
    return value.replace(/^[\\/]+/, "").split(/[\\/]/).pop()?.toLowerCase() || value.toLowerCase();
}

/** 将旧画布里保存的路径对齐到重装后南风节点当前的 COMBO 选项。 */
function resolveComfyChoice(value: unknown, choices: string[], fallbackToFirst = false) {
    const requested = String(value ?? "").trim();
    if (!requested || !choices.length) return requested;
    const direct = choices.find((choice) => choice === requested);
    if (direct) return direct;
    const key = normalizeComfyChoiceKey(requested);
    const normalized = choices.filter((choice) => normalizeComfyChoiceKey(choice) === key);
    if (normalized.length === 1) return normalized[0];
    const filename = comfyChoiceBasename(requested);
    const suffix = choices.filter((choice) => comfyChoiceBasename(choice) === filename);
    if (suffix.length === 1) return suffix[0];
    if (fallbackToFirst) return choices[0];
    return requested;
}

async function refreshNanFengCatalog(comfyUrl: string, signal: AbortSignal) {
    // V15 自带的 refresh route 清掉了 folder_paths 的模型缓存；/refresh
    // 并不是所有 ComfyUI 版本都提供，保留它作为旧安装的兼容回退。
    for (const route of ["/nanfeng/v15/h3/refresh-models", "/refresh"]) {
        try {
            const response = await fetch(`${comfyUrl}${route}`, { signal });
            if (response.ok) return true;
        } catch {}
    }
    return false;
}

export async function resolveNanFengWorkflowParams(comfyUrl: string, params: Record<string, unknown>, signal: AbortSignal) {
    const strict = !!params.h3ExecutionContract;
    let resolved = await resolveH3ModelParams(comfyUrl, params, signal);
    try {
        const response = await fetch(`${comfyUrl}/object_info/${encodeURIComponent(NANFENG_H3_CLASS)}`, { signal });
        if (!response.ok) { if (strict) throw new Error(`无法读取 H3 节点能力：HTTP ${response.status}`); return resolved; }
        const body = await response.json() as Record<string, any>;
        const required = body[NANFENG_H3_CLASS]?.input?.required || {};
        const choices = (name: string) => Array.isArray(required[name]?.[0]) ? required[name][0].map(String) : [];
        const requiresMergedWorkflow = h3MergedWorkflowReason(params) !== null;
        const hasLoraSlots = Array.isArray(params.loraSlots) && params.loraSlots.length > 0;
        let expandedLoraChoices: string[] = [];
        if (hasLoraSlots && !requiresMergedWorkflow) {
            const loraLoaderResponse = await fetch(`${comfyUrl}/object_info/LoraLoaderModelOnly`, { signal });
            const loraLoaderBody = loraLoaderResponse.ok ? await loraLoaderResponse.json() as Record<string, any> : {};
            expandedLoraChoices = Array.isArray(loraLoaderBody.LoraLoaderModelOnly?.input?.required?.lora_name?.[0])
                ? loraLoaderBody.LoraLoaderModelOnly.input.required.lora_name[0].map(String)
                : [];
        }
        const pathFields: Array<[string, string]> = [
            ["modelName", "模型"], ["textEncoder", "文本编码器"], ["videoVae", "视频VAE"],
            ["audioVae", "音频VAE"], ["latentUpscaleModel", "H3潜空间放大模型"],
        ];
        const nativeLoaderCacheSupported = Object.hasOwn(required, "复用加载器缓存") || Object.hasOwn(body[NANFENG_H3_CLASS]?.input?.optional || {}, "复用加载器缓存");
        const next: Record<string, unknown> = { ...resolved, nativeLoaderCacheSupported };
        if (nativeLoaderCacheSupported) {
            try {
                const releaseResponse = await fetch(`${comfyUrl}/object_info/NanFengH3ReleaseBeforeSamplingV15`, { signal });
                if (releaseResponse.ok) {
                    const releaseBody = await releaseResponse.json() as Record<string, any>;
                    next.nativeClipReleaseSupported = Object.hasOwn(releaseBody.NanFengH3ReleaseBeforeSamplingV15?.input?.optional || {}, "clip");
                }
            } catch (error) {
                if (signal.aborted) throw error;
                // An older or unreachable release-node schema keeps the established global release node path.
            }
        }
        for (const [paramName, inputName] of pathFields) {
            const available = choices(inputName);
            if (paramName === 'latentUpscaleModel' && next.latentUpscaleEnabled !== true) continue;
            if (!available.length) { if (strict) throw new Error(`H3 节点没有 ${inputName} 可用选项`); continue; }
            const configuredDefault = String(required[inputName]?.[1]?.default || available[0]);
            const current = String(next[paramName] || "").trim();
            const selected = current ? resolveComfyChoice(current, available, !strict && inputName !== "模型") : configuredDefault;
            if (strict && (!current || !available.includes(selected))) throw new Error(`H3 所选 ${inputName} 不可用：${current || '未选择'}`);
            next[paramName] = selected;
        }
        if (Array.isArray(next.loraSlots)) {
            next.loraSlots = next.loraSlots.map((slot: any, index: number) => {
                // Validate against the same loader the selected graph will use:
                // native V15 has per-slot combo lists; the expanded graph uses
                // the generic model-only LoRA loader catalog.
                const nativeChoices = choices(`LoRA${Math.min(index + 1, 8)}`);
                const available = requiresMergedWorkflow || !expandedLoraChoices.length ? nativeChoices : expandedLoraChoices;
                if (!slot || String(slot.name || "").trim() === "") return slot;
                if (!available.length) { if (strict && slot.enabled !== false) throw new Error(`H3 所选 LoRA 不可用：${slot.name}`); return slot; }
                const name = resolveComfyChoice(slot.name, available, false);
                if (strict && slot.enabled !== false && !available.includes(name)) throw new Error(`H3 所选 LoRA 不可用：${slot.name}`);
                return strict ? { ...slot, name } : { ...slot, name: available.includes(name) ? name : "未选择", enabled: available.includes(name) && slot.enabled !== false };
            });
        }
        resolved = next;
    } catch (error) {
        if (strict) throw error;
        // object_info 不可达时保留旧兼容值；/prompt 会继续返回 ComfyUI 的具体校验错误。
    }
    return resolved;
}

async function resolveH3ModelParams(comfyUrl: string, params: Record<string, unknown>, signal: AbortSignal) {
    const requested = String(params.modelName || "").trim();
    if (!requested) return params;
    const normalizedRequested = normalizeH3WorkflowModel(requested);
    try {
        const response = await fetch(`${comfyUrl}/object_info/UNETLoader`, { signal });
        if (!response.ok) return { ...params, modelName: normalizedRequested };
        const body = await response.json() as Record<string, any>;
        const available = Array.isArray(body.UNETLoader?.input?.required?.unet_name?.[0]) ? body.UNETLoader.input.required.unet_name[0].map(String) : [];
        if (!available.length) return { ...params, modelName: normalizedRequested };
        const requestedKey = normalizedRequested.toLowerCase().replace(/[\\/_\s-]/g, "");
        const exact = available.find((name) => name.toLowerCase().replace(/[\\/_\s-]/g, "") === requestedKey);
        if (exact) return { ...params, modelName: exact };
        const requestedFile = normalizedRequested.replace(/^.*[\\/]/, "").toLowerCase();
        const suffixMatches = available.filter((name) => {
            const candidateFile = name.replace(/^.*[\\/]/, "").toLowerCase();
            return requestedFile.length >= 12 && candidateFile.endsWith(requestedFile);
        });
        if (suffixMatches.length === 1) return { ...params, modelName: suffixMatches[0] };
        const tokens = normalizedRequested.toLowerCase().split(/[\\/_\s-]+/).filter((token) => token.length >= 3 && token !== "max");
        const ranked = available.map((name) => {
            const candidate = name.toLowerCase();
            const score = tokens.reduce((sum, token) => sum + (candidate.includes(token) ? 1 : 0), 0);
            return { name, score };
        }).sort((a, b) => b.score - a.score);
        if (!params.h3ExecutionContract && ranked[0] && ranked[0].score >= Math.max(3, Math.ceil(tokens.length * 0.55))) return { ...params, modelName: ranked[0].name };
        throw new Error(`ComfyUI 未找到 H3 模型 “${requested}”。可用模型：${available.filter((name) => /h3|minimax/i.test(name)).slice(0, 20).join("、") || available.slice(0, 20).join("、")}`);
    } catch (error) {
        if (error instanceof Error && /未找到 H3 模型/.test(error.message)) throw error;
        /* model discovery is optional when ComfyUI cannot expose object_info */
    }
    return { ...params, modelName: normalizedRequested };
}

function normalizeH3AspectRatio(value: string) {
    const normalized = Object.keys(H3_VIDEO_RATIOS).find((option) => option === value || option.startsWith(`${value} `)) || value;
    console.warn("[H3 normalizeAspectRatio]", { input: value, output: normalized, hit: normalized !== value });
    return normalized;
}

/**
 * V15 一采的尺寸规则：与原生 resolution_from_megapixels 一致，按 1024²=1MP 换算，
 * 宽高各自独立按 32px 取整（9:16 的 1MP = 768×1376，0.98MP = 768×1344）。
 * 展开流与原生节点必须用同一套规则，否则 0.98/1.0 这类相邻档位会被算宽。
 */
export function h3V15FirstPassDimensions(aspectRatio: string, megapixels: number) {
    const size = estimateH3Dimensions({ aspectRatio, megapixels });
    return size ? { width: size.width, height: size.height } : null;
}

const RETRYABLE_COMFY_HTTP_STATUSES = new Set([404, 408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_COMFY_NETWORK_CODES = new Set([
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);
const UNAVAILABLE_COMFY_NETWORK_CODES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);

class ComfyUnavailableError extends Error {
    constructor(promptId: string, code: string) {
        super(comfyUnavailableMessage(promptId, code));
        this.name = "ComfyUnavailableError";
    }
}

function isRetryableComfyHttpStatus(status: number) {
    return RETRYABLE_COMFY_HTTP_STATUSES.has(status);
}

/** ComfyUI/Undici 网络错误可能把具体 socket 错误放在 cause 链中。 */
function isTransientComfyNetworkError(error: unknown) {
    if (error instanceof ComfyUnavailableError) return false;
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
        const item = current as { code?: unknown; message?: unknown; cause?: unknown };
        if (typeof item.code === "string" && TRANSIENT_COMFY_NETWORK_CODES.has(item.code)) return true;
        if (typeof item.message === "string" && /fetch failed|socket hang up|network error|connection reset|connection refused|ECONN|ETIMEDOUT|timed? out|terminated|EAI_AGAIN|UND_ERR_/i.test(item.message)) return true;
        current = item.cause;
    }
    return false;
}

function unavailableComfyNetworkCode(error: unknown) {
    const pending = [error];
    const visited = new Set<unknown>();
    while (pending.length) {
        const current = pending.pop();
        if (!current || typeof current !== "object" || visited.has(current)) continue;
        visited.add(current);
        const item = current as { code?: unknown; cause?: unknown; errors?: unknown };
        if (typeof item.code === "string" && UNAVAILABLE_COMFY_NETWORK_CODES.has(item.code)) return item.code;
        if (item.cause && typeof item.cause === "object") pending.push(item.cause);
        if (Array.isArray(item.errors)) pending.push(...item.errors);
    }
    return null;
}

function comfyUnavailableMessage(promptId: string, code: string) {
    return `ComfyUI 已停止或当前不可达（${code}）；目标 promptId ${promptId} 未收到终态回执，画布任务已停止等待。请检查 ComfyUI 输出目录，确认是否已有可恢复的部分结果。`;
}

export type ComfyHistoryRead = { kind: "history"; history: Record<string, any> } | { kind: "missing" } | { kind: "retry" } | { kind: "unavailable"; code: string };

export type ComfyPromptSubmission = { prompt_id: string; node_errors?: unknown };

/**
 * POST /prompt：只在「可证明请求没有到达 ComfyUI」时重试。
 *
 * 旧实现把首发失败一律冻结成 unknown 等人工核对。ComfyUI 重启窗口里提交必然连接失败，
 * 于是任务永远停在 5%，既没有远端任务可核对，也不会自己恢复。连接级失败（端口未监听、
 * 主机不可达、DNS 失败）证明请求从未发出，重试不会产生重复任务，也不需要人工核对；
 * 一旦请求可能已经发出（超时、连接被重置、读响应失败），仍然冻结为 unknown 交给回查。
 */
export async function submitComfyPrompt(options: {
    comfyUrl: string;
    workflow: unknown;
    clientId: string;
    signal: AbortSignal;
    attempts?: number;
    delayMs?: number;
    /** 每次出现「确定没发出」的失败时回调，调用方借此把提交记录退回 not_submitted。 */
    onNotSent?: (error: unknown, attempt: number) => void;
}): Promise<ComfyPromptSubmission> {
    const attempts = Math.max(1, options.attempts ?? 12);
    const delayMs = Math.max(0, options.delayMs ?? 2500);
    for (let attempt = 1; ; attempt += 1) {
        options.signal.throwIfAborted();
        try {
            const response = await fetch(`${options.comfyUrl}/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: options.workflow, client_id: options.clientId }), signal: options.signal });
            if (!response.ok) { const raw = (await response.text()).trim().replace(/\s+/g, " ").slice(0, 4000); const details = formatComfyPromptErrorDetails(raw); throw new Error(`ComfyUI /prompt failed: HTTP ${response.status}${details ? `: ${details}` : ""}`); }
            const body = await response.json() as { prompt_id?: string; node_errors?: unknown };
            if (!body.prompt_id) throw new Error(body.node_errors ? formatComfyNodeErrors(body.node_errors) : "ComfyUI did not return prompt_id");
            return { prompt_id: body.prompt_id, ...(body.node_errors === undefined ? {} : { node_errors: body.node_errors }) };
        } catch (error) {
            const code = notSentCode(error);
            if (!code) throw error;
            options.onNotSent?.(error, attempt);
            if (attempt >= attempts) throw Object.assign(new Error(notSentDiagnostic(code)), { code, cause: error });
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
}

type ComfyPromptIdentity = { clientId?: string; promptId?: string };

/** ComfyUI /queue 的条目是数组、/history 的条目是带 prompt 数组的对象，统一取 client_id。 */
function comfyPromptIdentity(entry: unknown): ComfyPromptIdentity {
    if (Array.isArray(entry)) {
        const promptId = typeof entry[1] === "string" ? entry[1] as string : undefined;
        const extra = entry[3] && typeof entry[3] === "object" ? entry[3] as Record<string, unknown> : undefined;
        const nested = extra?.extra_data && typeof extra.extra_data === "object" ? extra.extra_data as Record<string, unknown> : undefined;
        const clientId = [extra?.client_id, nested?.client_id].find((value): value is string => typeof value === "string" && !!value);
        return { clientId, promptId };
    }
    if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        const inner = record.prompt;
        const found = comfyPromptIdentity(inner);
        return { ...found, promptId: found.promptId || (typeof record.prompt_id === "string" ? record.prompt_id : undefined) };
    }
    return {};
}

/**
 * 按 client_id（提交时用 taskId）在 /queue 与 /history 里找回 promptId。
 * 这是 unknown 的正解：ComfyUI 侧既接受过就能查到，查不到就是这次提交从未落地。
 */
export async function findComfyPromptByClientId(comfyUrl: string, clientId: string, signal: AbortSignal): Promise<string | undefined> {
    const base = comfyUrl.replace(/\/+$/, "");
    const queueResponse = await fetch(`${base}/queue`, { signal });
    if (!queueResponse.ok) throw new Error(`ComfyUI /queue failed: HTTP ${queueResponse.status}`);
    const queue = await queueResponse.json() as { queue_running?: unknown[]; queue_pending?: unknown[] };
    for (const entry of [...(queue.queue_running || []), ...(queue.queue_pending || [])]) {
        const identity = comfyPromptIdentity(entry);
        if (identity.clientId === clientId && identity.promptId) return identity.promptId;
    }
    const historyResponse = await fetch(`${base}/history?max_items=200`, { signal });
    if (!historyResponse.ok) throw new Error(`ComfyUI /history failed: HTTP ${historyResponse.status}`);
    const history = await historyResponse.json() as Record<string, unknown>;
    for (const [promptId, item] of Object.entries(history || {})) {
        if (comfyPromptIdentity({ ...(item as Record<string, unknown>), prompt_id: promptId }).clientId === clientId) return promptId;
    }
    return undefined;
}

/** Read the exact submitted prompt's history without turning transport failures into task failures. */
export async function readComfyHistory(comfyUrl: string, promptId: string, signal: AbortSignal): Promise<ComfyHistoryRead> {
    if (signal.aborted) throw new Error("任务已取消");
    let response: Response;
    try {
        response = await fetch(`${comfyUrl}/history/${encodeURIComponent(promptId)}`, { signal });
    } catch (error) {
        if (signal.aborted) throw error;
        const unavailableCode = unavailableComfyNetworkCode(error);
        if (unavailableCode) return { kind: "unavailable", code: unavailableCode };
        if (isTransientComfyNetworkError(error)) return { kind: "retry" };
        throw error;
    }
    if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: "missing" };
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (isRetryableComfyHttpStatus(response.status)) return { kind: "retry" };
        throw new Error(`ComfyUI /history failed: HTTP ${response.status}`);
    }
    try {
        return { kind: "history", history: await response.json() as Record<string, any> };
    } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof SyntaxError || isTransientComfyNetworkError(error)) return { kind: "retry" };
        throw error;
    }
}

/** 有界重试：输出可能尚未落盘；临时服务错误也不能伪装成成功媒体。 */
async function fetchWithRetry(url: string, signal: AbortSignal, attempts = 4, delayMs = 400): Promise<Response> {
    let lastError: unknown;
    for (let i = 0; i < attempts; i += 1) {
        if (signal.aborted) throw new Error("任务已取消");
        try {
            const res = await fetch(url, { signal });
            if (res.ok) return res;
            if (isRetryableComfyHttpStatus(res.status) && i < attempts - 1) {
                await res.body?.cancel().catch(() => undefined);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
                continue;
            }
            return res;
        } catch (error) {
            if (signal.aborted) throw new Error("任务已取消");
            lastError = error;
            if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
    }
    if (lastError) throw lastError;
    throw new Error(`fetch ${url} 失败`);
}

export type CollectedMedia = { url: string; storageKey?: string; mimeType: string; filename: string; sourceUrl?: string };

export async function collectOutputMedia(outputs: Record<string, any>, baseUrl: string, mediaStore: MediaStore, signal: AbortSignal): Promise<CollectedMedia[]> {
    // 对齐旧版 Python 项目的做法：递归遍历 outputs 的所有键，收集任何带 filename 的条目，
    // 不局限于 images/gifs/videos 三个固定键——自定义节点（rgthree 的 a_images/b_images、
    // 各类 Save 节点的自定义键）也能被捞起。仅按 filename+subfolder+type 去重。
    const seen = new Set<string>();
    const items: Array<Record<string, any>> = [];
    const visit = (value: any) => {
        if (!value) return;
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (typeof value !== "object") return;
        if (typeof value.filename === "string" && value.filename) {
            // LoadImage/LoadVideo 等节点会把输入素材以 type=input 写进 history outputs。
            // 一采缓存也位于 input/infinite-canvas-cache/output，不能因目录名含 output 就当成精修结果；
            // 只保留确实来自 H3 VHS `infinite-canvas/output` 子目录的特殊输出。
            const outputType = String(value.type || "").trim().toLowerCase();
            const subfolder = String(value.subfolder || "");
            const isH3VideoOutput = /\.(mp4|webm|mov|m4v|mkv)$/i.test(String(value.filename)) && /(^|[\\/])infinite-canvas[\\/]output([\\/]|$)/i.test(subfolder);
            if (outputType === "input" && !isH3VideoOutput) return;
            const key = `${value.filename}|${value.subfolder || ""}|${value.type || ""}`;
            if (!seen.has(key)) { seen.add(key); items.push(value); }
            return;
        }
        Object.values(value).forEach(visit);
    };
    visit(outputs);
    return (await Promise.all(items.map(async (item) => {
        const query = new URLSearchParams({ filename: String(item.filename), subfolder: String(item.subfolder || ""), type: String(item.type || "output") });
        const sourceUrl = `${baseUrl}/view?${query.toString()}`;
        const response = await fetchWithRetry(sourceUrl, signal);
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`ComfyUI 输出归档失败：HTTP ${response.status}，文件 ${String(item.filename)}`);
        }
        if (!response.body) throw new Error(`ComfyUI 输出没有媒体数据：${String(item.filename)}`);
        const stored = await mediaStore.storeStream(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), { name: String(item.filename), mimeType: mimeForOutput(item), category: "output" });
        return [{ url: mediaStore.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, filename: String(item.filename), sourceUrl }];
    }))).flat();
}

function mimeForOutput(item: Record<string, any>) {
    const name = String(item.filename || "").toLowerCase();
    if (/\.(mp4|webm|mov|m4v|mkv)$/.test(name)) return "video/mp4";
    if (/\.wav$/.test(name)) return "audio/wav";
    if (/\.flac$/.test(name)) return "audio/flac";
    if (/\.ogg$/.test(name)) return "audio/ogg";
    if (/\.opus$/.test(name)) return "audio/opus";
    if (/\.aac$/.test(name)) return "audio/aac";
    if (/\.m4a$/.test(name)) return "audio/mp4";
    if (/\.mp3$/.test(name)) return "audio/mpeg";
    if (/\.gif$/.test(name)) return "image/gif";
    return "image/png";
}

export { PRESETS, buildWorkflow };
