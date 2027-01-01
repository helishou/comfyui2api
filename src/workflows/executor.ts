import { workflowLaunchModel } from "../server/model-launch-plan.js";
import { registerProvision, cancelProvision } from "../runtime/provision-admission.js";
import { workflowResolution } from "./recorded-resolution.js";
import { readExecutionRoute } from "../runtime/execution-route.js";
import { assertStrictValues, proveStrictGraph, validateStrictSubmittedGraph, readExecutionOnlyEvidence, ExecutionOnlyError } from "./execution-only.js";
import { cleanText } from "../runtime/generation-settings.js";
import { captureManualStopFence, pinLocalTask, MANUAL_STOP_REASON } from "../runtime/manual-stop-fence.js";
import { isWorkflowMediaOutput } from "./media-output.js";
import { retainRunInput, type LoggedInput, type InputKind } from "./input-references.js";
import { readTaskState } from "../runtime/task-state.js";
import { comfyWorkflowSwitch } from "../comfyui/workflow-switch.js";
import { createHash } from "node:crypto";
import type { RunningHubBackend } from "../runtime/runninghub.js";
import { resolveComfyTimeoutMs } from "../comfyui/execution-clock.js";
import type { WorkflowConfig, WorkflowField, RuntimeTask, EnginePersistence, ProvisionNotify } from "../contracts.js";
import type { ComfyUiBackend } from "../comfyui/bridge.js";
import { MissingRequiredNodeError, comfyFailurePatch } from "../comfyui/required-node.js";
import { ordinaryWorkflow, recordWorkflowPhase, workflowObservation } from "./workflow-observation.js";
import { isDefiniteRejection } from "../runtime/submission-outcome.js";
import { ComfyUnavailableError, rejectedOutputDiagnostic, submitTrackedPrompt } from "../comfyui/prompt-client.js";
import { ComfyExecution, observePrompt } from "../comfyui/prompt-observer.js";
import { describeWorkflowNodes } from "../comfyui/prompt-events.js";
import type { MediaStore, TaskStore } from "../contracts.js";
import type { EngineEventBus } from "../events.js";
import { redactInlineMedia } from "../runtime/redact-inline-media.js";
import { workflowGenerationSettingsSnapshot } from "../canvas/generation-settings.js";
import { readRunnerCatalog } from "../comfyui/runner-catalog.js";
import { convertComfyWorkflowToApi, removeUiNotes } from "./comfyui-workflow-conversion.js";
import { workflowInputValue } from "./field-value.js";
import { applyWorkflowDuration } from "./duration.js";
import { applyDynamicLoras, parseDynamicLoras, type DynamicLora } from "./dynamic-lora.js";
import { isLoraStrengthField, normalizeLoraStrength } from "./lora-fields.js";
import { applyVideoContinuation, type VideoContinuationSummary } from "./video-continuation.js";
import { findH3ContinuationLatent, h3ContinuationFolder, verifyCompletedH3Export, normalizeH3ContinuationSlot, type H3ContinuationIdentity } from "../comfyui/continuation-seed.js";
import {
    applyLatentContinuation, applyV15LatentContinuation, detectH3AvHooks, findV15Generator,
    type LatentContinuationSummary, type V15LatentContinuationSummary,
} from "./latent-continuation.js";
import { applyV15VideoReference, applyVideoReferenceFallback, findV17VideoGenerator, type VideoReferenceFallbackSummary } from "./video-fallback.js";
import {
    applySegmentWindow, isRemakeConditioningGraph, planRemakeSegments, probeSourceFrames,
    type LongVideoPlan,
} from "./long-video.js";
import {
    clearWorkflowLivePreview, decodeKjPreviewMessage, detectFramePreviewNodeId, detectNodePreviewNodeId, previewImageRefFromOutput,
    publishWorkflowLivePreview,
} from "./live-preview.js";

import { assembleLongVideo, longVideoChildId, persistableComfyEndpoint, segmentReceipt, type SegmentReceipt } from "./long-video-recovery.js";

async function compileLocalUiWorkflow(graph: Record<string,unknown>, endpoint:string, signal:AbortSignal) {
    const catalog=await readRunnerCatalog(endpoint,signal);
    if(!catalog || !Object.keys(catalog).length || Object.values(catalog).some(info=>!info || typeof info.input!=="object" || !Array.isArray(info.output)))
        throw new Error("无法读取当前 ComfyUI object_info，不能可靠转换 UI 工作流；请连接原实例或导入原生 API JSON");
    signal.throwIfAborted();
    return convertComfyWorkflowToApi(graph,catalog);
}
type RunParams = Record<string, unknown>;
type FieldValues = Record<string, unknown>;
/** 动态 LoRA（实验性）本次运行的落图事实，进任务事件与生成日志。 */
type DynamicLoraReport = {
    experimental: true;
    applied: DynamicLora[];
    nodeIds: string[];
    warnings: string[];
    /** 追加到了哪些已有 LoRA 链末端；空数组表示图里原本没有 LoRA。 */
    appendedTo: string[];
    existingLoraIds: string[];
};

export { selectOutputNodes } from "../comfyui/prompt-result.js";

/** 工作流的运行位置是否在云端（RunningHub）。 */
function isCloudRun(config: WorkflowConfig): boolean {
    return config.runTarget === "cloud";
}

/**
 * 本地字段值 → RunningHub 归档参数：媒体走 url，其余按字段 id/名字原样传，
 * 由档案自己的字段映射决定最终落在平台的哪个输入。
 */
function runningHubValues(fieldValues: FieldValues): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fieldValues ?? {})) {
        if (value === undefined || value === null || value === "") continue;
        values[key] = value;
    }
    return values;
}

type RunResult = {
    taskId: string;
    promptId: string;
    outputs: Record<string, unknown>;
    media: Array<{ url: string; storageKey?: string; mimeType: string; filename: string }>;
    status: { status_str: string; completed: boolean };
    /**
     * 整体工作流失败、但指定的输出节点已有产物时的说明。
     * 有值表示结果来自抢救，仍然算成功。
     */
    warning?: string;
    /** 本次实际落图的 seed：-1 随机哨兵已被替换，固定 seed 原样回传；50bit 整数不截断。 */
    seed?: number;
};

/** OOM 判据与 backend/src/error-taxonomy.ts 的 DEVICE_OUT_OF_MEMORY 保持一致。 */
function isComfyOomError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /OOM|out of memory|OutOfMemory|显存不足|CUDA error/i.test(message);
}

/** 与 backend/src/error-taxonomy.ts fixForCode(DEVICE_OUT_OF_MEMORY).summary 同一文案。 */
const COMFY_OOM_FIX = "降低分辨率/帧数或释放显存后作为新意图提交；原样重提必定再次 OOM";

function workflowRequestError(action: string, url: string, error: unknown) {
    const reason = error instanceof Error ? `${error.name ? `${error.name}: ` : ""}${error.message}` : String(error);
    const hint = /fetch failed|failed to fetch|networkerror|econnrefused|enotfound|etimedout|socket/i.test(reason)
        ? "请确认 ComfyUI 已启动、地址可访问，且端口没有被防火墙拦截"
        : "请检查 ComfyUI 返回的错误和当前工作流配置";
    return new Error(`${action}失败：${url}（${reason}）。${hint}。`, { cause: error });
}


/**
 * 工作流重新保存后字段 ID 会重新生成（f_<时间戳>_<后缀>），而节点 metadata.comfyParams
 * 里存的还是旧 ID。buildParams 按 `field.id in values` 取值，旧 ID 不在其中就会被静默丢弃，
 * 生成时回落到字段默认值 —— 表现为「面板改了参数但输出没变」。
 *
 * 这里在默认值铺开之前，把已失效的 ID 迁到当前字段定义上。旧 ID 本身不携带任何语义
 * （它只是时间戳），所以用**值**反查：只有当恰好一个字段把这个值列为合法取值
 * （default 或 dropdown options）时才迁移。
 *
 * 宁可漏迁也不误迁：
 * - 键不像工作流字段 ID → 是 channelId / size 这类渠道键，不碰；
 * - 命中 0 个 → 字段已被删除，保持孤儿不动；
 * - 命中 ≥2 个 → 定义有歧义（如两个 slider 默认值相同），跳过；
 * - 目标 ID 已有值 → 用户改过新字段，不覆盖。
 */
// 前端生成字段 ID 的格式：`f_${Date.now()}_${random}`（见 web/src/pages/workflows/workflow-graph-panel.tsx）。
// 只有这种 ID 会因工作流重新保存而失效；内置的稳定 ID（reference_audio / text 等）不参与。
const WORKFLOW_FIELD_ID_RE = /^f_\d+_[a-z0-9]{4}$/;

export function migrateStaleFieldValues(fields: WorkflowField[], values: FieldValues): FieldValues {
    if (!values || typeof values !== "object") return values;
    const knownIds = new Set(fields.map((field) => field.id));
    const orphans = Object.keys(values).filter((id) => !knownIds.has(id));
    if (!orphans.length) return values;

    const accepts = (field: WorkflowField, value: unknown) => {
        if (field.default === value) return true;
        return Array.isArray(field.options) && field.options.some((option) => option === value);
    };

    const migrated: FieldValues = { ...values };
    for (const orphan of orphans) {
        const value = values[orphan];
        if (value === undefined || value === null) continue;
        // 只迁「看起来是工作流字段 ID」的孤儿。comfyParams 里还混着 channelId / size /
        // quality 这类渠道级键，它们不是工作流字段 ID（后端不会生成 f_ 前缀），
        // 若不排除，一个恰好等于某个 dropdown 选项的渠道值就会被误当成字段参数搬走。
        if (!WORKFLOW_FIELD_ID_RE.test(orphan)) continue;
        const candidates = fields.filter((field) => field.input && accepts(field, value));
        if (candidates.length !== 1) continue;
        const [target] = candidates;
        if (target.id in migrated) continue;
        migrated[target.id] = value;
        delete migrated[orphan];
    }
    return migrated;
}

/**
 * 展开流的可选自定义 Sigma：图里 ManualSigmas 节点用 _meta.fallbackSigmaLink 指向默认调度器。
 * 字段留空 → 把下游 sigmas 链接改回调度器并剪掉该节点（保持原有 steps/scheduler 行为）；
 * 填写 → 校验序列（至少两个值、以 0 结尾）并归一化写回，让采样真正走手动 sigma。
 * 这是画布合并流「H3完整Sigma序列」在展开流上的等价形态。
 */
export function resolveOptionalManualSigmas(workflow: Record<string, unknown>): void {
    type Wf = { class_type?: string; inputs?: Record<string, unknown>; _meta?: { fallbackSigmaLink?: unknown } };
    const nodes = workflow as Record<string, Wf>;
    for (const [id, node] of Object.entries(nodes)) {
        if (!node || node.class_type !== "ManualSigmas") continue;
        const fallback = node._meta?.fallbackSigmaLink;
        if (!Array.isArray(fallback) || fallback.length !== 2) continue;
        const raw = node.inputs?.sigmas;
        const text = typeof raw === "string" ? raw.trim() : "";
        if (!text) {
            for (const consumer of Object.values(nodes)) {
                const inputs = consumer?.inputs;
                if (!inputs || typeof inputs !== "object") continue;
                for (const [input, link] of Object.entries(inputs)) {
                    if (Array.isArray(link) && link[0] === id) inputs[input] = [...fallback];
                }
            }
            delete nodes[id];
            continue;
        }
        const tokens = text.match(/[-+]?(?:\d*\.)?\d+(?:[eE][-+]?\d+)?/g);
        const values = tokens ? tokens.map(Number) : [];
        if (values.length < 2 || values.some((value) => !Number.isFinite(value))) {
            throw new Error(`自定义 Sigma 序列无效：至少要两个数值，收到「${text}」`);
        }
        if (values[values.length - 1] !== 0) {
            throw new Error("自定义 Sigma 序列必须以 0 结尾");
        }
        node.inputs!.sigmas = values.join(", ");
    }
}

/**
 * 将用户字段值转换为 {node_id: {input_name: value}} 格式
 * 对应 Python run_workflow() L15690-15711
 */
/** 导出给测试用：字段值 → {node_id: {input: value}} 的归一化（LoRA 强度、slider 小数都在这里收敛）。 */
export function buildParams(fields: WorkflowField[], values: FieldValues, workflow: Record<string, unknown>): RunParams {
    const params: RunParams = {};
    for (const field of fields) {
        if (!field.input) continue;
        if (!(field.id in values)) continue;
        // 跳过多节点字段（在 run() 中单独处理）
        if (field.node.includes(",")) continue;
        let value = values[field.id];
        if (isMediaField(field, workflow)) {
            // LoadImage / LoadAudio / LoadVideo 字段即使配置类型被错误保存，也必须按媒体文件名处理。
        } else if (field.type === "number" || field.type === "slider") {
            const num = typeof value === "number" ? value : Number(value);
            if (!Number.isNaN(num)) {
                // LoRA 强度是小数：既不能被 Math.round 抹成整数（0.7 → 1 就是"强度过高"），
                // 也不能把 7 这种跑飞的值直接塞进图里。统一走 0~1 的收敛逻辑。
                if (isLoraStrengthField(field)) {
                    const normalized = normalizeLoraStrength(field, num);
                    if (normalized !== null) value = normalized;
                } else {
                    // 工作流的百万像素字段可能没有 step，按整数取整会把 480p 的 0.4 MP 清零。
                    const fractional = field.step === undefined ? /(?:^|_)megapixels$/i.test(field.input) : field.step < 1;
                    value = field.type === "slider" || fractional ? num : Math.round(num);
                }
            }
        } else if (field.type === "boolean") {
            value = Boolean(value);
        } else if (field.type === "dropdown") {
            // ComfyUI COMBO 的选项可能是字符串，也可能是数字（如 H3 Fusion 的 0/1/2 模式）。
            // 按字符串比对命中后写回选项原值，不能把 "1" 强转成数字，也不能因为 options
            // 是数字数组就把合法值 1 当成非法值回退到第一项——那会把 4 步 LoRA 悄悄变成 20 步。
            // 值确实不在列表里时回退到字段自己的 default，没有合法 default 才用第一项。
            const str = typeof value === "string" ? value : String(value);
            const opts = field.options;
            if (Array.isArray(opts) && opts.length > 0) {
                const hit = opts.find((option) => String(option) === str);
                if (hit !== undefined) value = hit;
                else if (field.default !== undefined && opts.some((option) => String(option) === String(field.default))) value = field.default;
                else value = opts[0];
            } else {
                value = str;
            }
        }
        if (!params[field.node]) params[field.node] = {};
        (params[field.node] as Record<string, unknown>)[field.input] = value;
    }
    return params;
}

function isImageField(field: WorkflowField, workflow: Record<string, unknown>) {
    if (field.type === "image") return true;
    return field.node.split(",").some((id) => (workflow[id] as { class_type?: string } | null | undefined)?.class_type === "LoadImage");
}

function isAudioField(field: WorkflowField, workflow: Record<string, unknown>) {
    if (field.type === "audio") return true;
    return field.node.split(",").some((id) => (workflow[id] as { class_type?: string } | null | undefined)?.class_type === "LoadAudio");
}

function isVideoField(field: WorkflowField, workflow: Record<string, unknown>) {
    if (field.type === "video") return true;
    return field.node.split(",").some((id) => /(?:^|_)LoadVideo/.test((workflow[id] as { class_type?: string } | null | undefined)?.class_type || ""));
}

function isMediaField(field: WorkflowField, workflow: Record<string, unknown>) {
    return isImageField(field, workflow) || isAudioField(field, workflow) || isVideoField(field, workflow);
}

/**
 * 收集标记为「提示词」的文本字段值，用于任务与生成日志的 prompt 字段。
 */
function buildPrompt(fields: WorkflowField[], values: FieldValues): string | undefined {
    const prompts: string[] = [];
    for (const field of fields) {
        if (field.type !== "text" || !field.isPrompt) continue;
        const value = values[field.id];
        if (typeof value === "string" && value.trim()) prompts.push(value.trim());
    }
    return prompts.length > 0 ? prompts.join("\n") : undefined;
}

/**
 * 空视频参考时，把 LoadVideo 分支从下游 ReferenceToVideo 断开。
 * LoadVideo.file 是 required COMBO，直接删会产生「Exception when validating inner node」；
 * 视频参考本可选，正确做法是从消费它的 ReferenceToVideo 节点移除对应 ref_videos 输入，
 * 让 LoadVideo / GetVideoComponents 变成孤立节点被剪枝。
 */
function detachEmptyVideoReference(graph: Record<string, unknown>, loadVideoNodeId: string): void {
    const linkIds = (inputs: Record<string, unknown>): string[] => {
        const ids: string[] = [];
        const collect = (v: unknown) => {
            if (Array.isArray(v) && v.length >= 2 && typeof v[0] === "string") ids.push(v[0]);
            else if (Array.isArray(v)) v.forEach(collect);
        };
        Object.values(inputs || {}).forEach(collect);
        return ids;
    };
    // 从 LoadVideo 出发，只沿「视频分支节点」(LoadVideo/GetVideoComponents) 向下找消费者，
    // 遇到 ReferenceToVideo 即停——不能一路走到采样/输出链，否则会把主链误删。
    const consumers = new Set<string>([loadVideoNodeId]);
    const isVideoBranch = (n: Record<string, any>) => /LoadVideo|GetVideoComponents/i.test(String(n.class_type || ""));
    for (let pass = 0; pass < 6; pass += 1) {
        let added = false;
        for (const [id, node] of Object.entries(graph)) {
            if (consumers.has(id) || !node || typeof node !== "object") continue;
            if (!isVideoBranch(node as Record<string, any>)) continue;
            const inputs = (node as Record<string, any>).inputs || {};
            if (linkIds(inputs).some((linkId) => consumers.has(linkId))) {
                consumers.add(id);
                added = true;
            }
        }
        if (!added) break;
    }
    // 在所有 ReferenceToVideo 节点里，断开指向这条分支的 ref_videos / ref_video_audios 输入。
    for (const [id, node] of Object.entries(graph)) {
        if (!node || typeof node !== "object") continue;
        const n = node as Record<string, any>;
        if (!/ReferenceToVideo|ReferenceVideo/i.test(String(n.class_type || ""))) continue;
        const inputs = n.inputs as Record<string, unknown> | undefined;
        if (!inputs) continue;
        for (const key of Object.keys(inputs)) {
            if (!key.startsWith("ref_videos.") && !key.startsWith("ref_video_audios.") && key !== "ref_videos" && key !== "ref_video_audios") continue;
            const ids = linkIds({ [key]: inputs[key] });
            if (ids.some((linkId) => consumers.has(linkId))) delete inputs[key];
        }
    }
    // 删除整条孤立视频分支（LoadVideo + GetVideoComponents 等下游），
    // 否则下游节点仍引用被删的 LoadVideo，裁剪校验会报「指向不存在的节点」。
    for (const id of consumers) {
        const n = graph[id] as Record<string, any> | undefined;
        if (n && /ReferenceToVideo|ReferenceVideo/i.test(String(n.class_type || ""))) continue;
        delete graph[id];
    }
}

/**
 * 注入参数到 workflow JSON 副本
 * 对应 Python generate() L15098-15108
 */
export function injectParams(
    workflow: Record<string, unknown>,
    params: RunParams,
): Record<string, unknown> {
    const result: Record<string, unknown> = JSON.parse(JSON.stringify(workflow));
    for (const [nodeId, nodeInputs] of Object.entries(params)) {
        if (!(nodeId in result)) continue;
        const node = result[nodeId] as Record<string, unknown> | null;
        if (!node || typeof node !== "object") continue;
        if (!node.inputs) node.inputs = {};
        for (const [inputName, value] of Object.entries(nodeInputs as Record<string, unknown>)) {
            if (value === null) {
                // 原生 H3 把空媒体槽定义为必选 COMBO；保持其合法空值，不能删掉必需的 input。
                if ((node.class_type === "NanFengH3MultiReferenceGeneratorV15" || node.class_type === "NanFengH3MultiReferenceGeneratorV17") && /^(图片[1-9]|视频[1-3]|音频[1-3])$/.test(inputName)) {
                    (node.inputs as Record<string, unknown>)[inputName] = "未选择";
                } else if (node.class_type === "LoadVideo") {
                    // 视频参考是可选的：LoadVideo.file 是 required COMBO，删掉它会导致
                    // ComfyUI 校验失败（Exception when validating inner node）。正确做法是
                    // 把这条视频分支从下游 ReferenceToVideo 的 ref_videos 输入上断开，
                    // 让 LoadVideo / GetVideoComponents 变成孤立节点被剪枝，ReferenceToVideo
                    // 照常用图片参考工作（它支持 0-N 个视频参考）。
                    detachEmptyVideoReference(result, nodeId);
                    delete result[nodeId];
                } else delete (node.inputs as Record<string, unknown>)[inputName];
            } else {
                (node.inputs as Record<string, unknown>)[inputName] = value;
            }
        }
    }
    return result;
}

type WfNode = { class_type?: string; inputs?: Record<string, unknown> } | null;

/** 媒体加载器节点类型 → 承载文件名的输入名。 */
const MEDIA_LOADER_INPUTS: Record<string, string> = {
    LoadImage: "image",
    LoadAudio: "audio",
    // ComfyUI 原生 LoadVideo 的文件输入名是 file（不是 video）；VHS_LoadVideo 才是 video。
    LoadVideo: "file",
    VHS_LoadVideo: "video",
};

/** MiniMaxH3ReferenceToVideo 的自动增长参考输入，全部可选。 */
const H3_OPTIONAL_REF_INPUT = /^ref_(?:images|videos|video_audios|audios)\./;

/**
 * 从「注入参数后的最终 graph」判定哪些媒体加载器节点真正“被提供”。
 * 这是 ComfyUI 实际会看到的真相来源：只要某加载器节点的文件输入
 * （LoadImage.image / LoadAudio.audio / VHS_LoadVideo.video）是非空字符串
 * （上传后得到的文件名，或工作流预置文件名），即视为已提供。
 *
 * 之所以不直接用 processedValues 判断，是因为上传失败/返回异常时
 * processedValues 可能为 null，进而 injectParams 会把该节点的输入删掉，
 * 此时 graph 才是唯一可靠的“是否提供”判据。
 */
function getPresentMediaLoaders(workflow: Record<string, unknown>): Set<string> {
    const present = new Set<string>();
    for (const [id, node] of Object.entries(workflow)) {
        if (!node || typeof node !== "object") continue;
        const item = node as WfNode;
        const inputName = item!.class_type ? MEDIA_LOADER_INPUTS[item!.class_type] : undefined;
        if (!inputName) continue;
        const value = item!.inputs?.[inputName];
        if (typeof value === "string" && value.trim().length > 0) present.add(id);
    }
    return present;
}

/** 仅图片加载器的“已提供”集合（尺寸路由只关心图片）。 */
function getPresentLoadImages(workflow: Record<string, unknown>): Set<string> {
    const present = new Set<string>();
    for (const id of getPresentMediaLoaders(workflow)) {
        if ((workflow[id] as WfNode)?.class_type === "LoadImage") present.add(id);
    }
    return present;
}

/**
 * 判断某个媒体加载器的所有下游连线是否都是 H3 的可选参考槽。
 * 视频/音频裁剪只在满足该条件时进行：把空音频接到输出节点这类流保持原样，
 * 交给 ComfyUI 报缺失输入，而不是在裁剪阶段被整条误删。
 * 没有下游的孤岛节点视为安全（本来就不会执行）。
 */
function consumersAreOptionalH3Refs(workflow: Record<string, unknown>, id: string): boolean {
    for (const node of Object.values(workflow)) {
        if (!node || typeof node !== "object") continue;
        const item = node as WfNode;
        for (const [name, value] of Object.entries(item!.inputs || {})) {
            if (!Array.isArray(value) || String(value[0]) !== id) continue;
            if (item!.class_type !== "MiniMaxH3ReferenceToVideo" || !H3_OPTIONAL_REF_INPUT.test(name)) return false;
        }
    }
    return true;
}

/**
 * 清理空视频参考裁剪后的悬空组件节点。
 *
 * 原生 H3 链路里每个参考视频由 injectParams 注入 LoadVideo(nf_video_N) + GetVideoComponents(nf_video_parts_N)，
 * 后者引用前者。视频参考为空时，removeEmptyMediaNodes 会把 LoadVideo 当作空媒体加载器删掉，
 * 但 GetVideoComponents 不在级联豁免名单之外——它可能因引用类型未被级联删除，
 * 于是 validatePromptGraph 报「nf_video_parts_N 的 video 指向不存在的节点 nf_video_N」。
 *
 * 这里在校验前收尾：组件节点的 video 源已不存在 → 删掉组件节点，并摘掉存活节点上指向它的
 * ref_videos.* / ref_video_audios.* 连线。只处理悬空的视频组件链，不动其它节点。
 */
export function detachDanglingVideoComponents(graph: Record<string, unknown>): void {
    const isNode = (id: unknown): boolean => {
        if (typeof id !== "string") return false;
        const n = graph[id];
        return !!n && typeof n === "object" && typeof (n as WfNode)?.class_type === "string";
    };
    const linkIds = (inputs: Record<string, unknown> | undefined, key: string): string[] => {
        const value = inputs?.[key];
        const ids: string[] = [];
        const collect = (v: unknown) => {
            if (Array.isArray(v) && v.length >= 2 && typeof v[0] === "string") ids.push(v[0]);
            else if (Array.isArray(v)) v.forEach(collect);
        };
        collect(value);
        return ids;
    };
    const danglingParts: string[] = [];
    for (const [id, node] of Object.entries(graph)) {
        if (!node || typeof node !== "object") continue;
        const item = node as WfNode;
        if (item?.class_type !== "GetVideoComponents") continue;
        const sources = linkIds(item.inputs, "video");
        // video 输入存在但指向的节点已被裁剪 → 该组件节点也要随之移除。
        if (sources.length && sources.every(source => !isNode(source))) danglingParts.push(id);
    }
    if (!danglingParts.length) return;
    for (const id of danglingParts) delete graph[id];
    // 存活节点上指向已删组件的 ref_videos/ref_video_audios 连线一并摘掉，
    // 让 MiniMaxH3ReferenceToVideo 这类可选槽按 0 个视频参考工作。
    for (const node of Object.values(graph)) {
        if (!node || typeof node !== "object") continue;
        const inputs = (node as WfNode)?.inputs;
        if (!inputs) continue;
        for (const key of Object.keys(inputs)) {
            if (!key.startsWith("ref_videos.") && !key.startsWith("ref_video_audios.")) continue;
            if (linkIds(inputs, key).some(id => danglingParts.includes(id))) delete inputs[key];
        }
    }
}

/**
 * 判断 workflow 中某个节点 id 是否真实存在（非空对象、有 class_type）。
 * 用于容忍原始 workflow JSON 里可能存在的 null 节点。
 */
function isNodePresent(workflow: Record<string, unknown>, id: string): boolean {
    const n = workflow[id] as WfNode;
    return !!n && typeof n === "object" && typeof (n as { class_type?: string }).class_type === "string";
}

/**
 * 字段级裁剪（替代原先的“全图递归删除”）。
 *
 * 关键修正：原实现用 `some` 判定——只要某个节点的「任一」连线输入指向已删除节点
 * 就把它整节点删掉，结果会把 ComfySwitchNode、尺寸链、甚至输出路径一起误删，
 * 导致 ComfyUI 返回 HTTP 400 / Prompt has no outputs。
 *
 * 正确规则（对齐参考项目 rhPruneWorkflowForMissingFields 的“只删字段所在节点及直接连接”思路，
 * 并修正 Flux2-Klein 这类多分支共用输出/尺寸链的工作流）：
 * 1. 只移除空媒体字段对应的加载器节点本身（LoadImage / LoadAudio / VHS_LoadVideo）。
 *    视频/音频只在“下游全是 H3 可选参考槽”时裁剪，避免误删把空音频接到输出节点的流。
 * 2. 级联裁剪：
 *    - 普通节点：只要「任一」必需连线输入指向已删除节点就移除；
 *      Qwen 图像编码、提示词增强和 MiniMaxH3ReferenceToVideo 的参考槽位可选。
 *    - ComfySwitchNode：仅当「选中分支」指向已删除节点才移除；未选中分支悬空不影响执行。
 *    - SaveImage / PreviewImage 永远保留（但其悬空输入会在提交前被校验捕获）。
 * 3. 清理存活节点上指向已删除节点的悬空连线（删除该 input 而不是删节点）。
 */
export function removeEmptyMediaNodes(workflow: Record<string, unknown>, fields: WorkflowField[], values: FieldValues) {
    // Goohai's loader represents an absent image with its native empty selection.
    // Keep its IMAGE/MASK outputs connected so its downstream optional chain survives.
    const emptySelections: Record<string, Record<string, unknown>> = {};
    for (const field of fields) {
        if (field.type !== "image") continue;
        for (const id of field.node.split(",").map(value => value.trim())) {
            const node = workflow[id] as WfNode;
            if (node?.class_type !== "LoadImageGoohai" || field.input !== "image") continue;
            const image = node.inputs?.image;
            if (typeof image === "string" && image.trim() && image !== "无") continue;
            if (field.required === true) throw new Error(`工作流缺少必选媒体：${field.name || field.id}`);
            emptySelections[id] = { image: "无" };
        }
    }
    if (Object.keys(emptySelections).length) workflow = injectParams(workflow, emptySelections);
    // 用 graph 真相判断“哪些加载器未被提供”：只要节点的文件输入为空即视为缺失。
    // 不再依赖 values[field.id]（processedValues 在上传异常时可能为 null）。
    const present = getPresentMediaLoaders(workflow);
    const removed = new Set<string>();
    // 1) 收集空媒体字段对应的加载器节点（field.node 可能是逗号分隔的多个 id）
    for (const field of fields) {
        if (!isMediaField(field, workflow)) continue;
        let fieldMissing = false;
        for (const id of field.node.split(",").map((value) => value.trim())) {
            if (!isNodePresent(workflow, id)) continue;
            const item = workflow[id] as WfNode;
            const loaderInput = item!.class_type ? MEDIA_LOADER_INPUTS[item!.class_type] : undefined;
            if (!loaderInput || present.has(id)) continue;
            // 可选媒体字段（如视频续写的上一段视频）：为空时无条件剪掉，交给下游兜底分支。
            if (field.optionalWhenEmpty === true) {
                removed.add(id);
                fieldMissing = true;
                continue;
            }
            // 图片沿用既有裁剪行为；视频/音频仅在其下游全部是 H3 可选参考槽时裁剪。
            if (item!.class_type !== "LoadImage" && !consumersAreOptionalH3Refs(workflow, id)) continue;
            removed.add(id);
            fieldMissing = true;
        }
        if (fieldMissing && field.required === true) {
            throw new Error(`工作流缺少必选媒体：${field.name || field.id}`);
        }
    }
    if (!removed.size) return workflow;

    const result: Record<string, unknown> = JSON.parse(JSON.stringify(workflow));
    for (const id of removed) delete result[id];

    // 2) 级联裁剪
    let changed = true;
    while (changed) {
        changed = false;
        for (const [nodeId, node] of Object.entries(result)) {
            if (removed.has(nodeId) || !node || typeof node !== "object") continue;
            const item = node as WfNode;
            const cls = item!.class_type;
            if (cls === "SaveImage" || cls === "PreviewImage") continue;
            const inputs = item!.inputs;
            if (!inputs) continue;
            const linkEntries = Object.entries(inputs).filter(
                ([name, v]) =>
                    Array.isArray(v) &&
                    typeof (v as unknown[])[0] === "string" &&
                    !isOptionalMediaLink(workflow, cls, name, v as unknown[]),
            );
            if (!linkEntries.length) continue;
            let shouldRemove = false;
            if (cls === "ComfySwitchNode") {
                const sel = selectedSwitchBranch(result, item!);
                if (sel === null) {
                    // 开关接的是表达式/运行时节点（例如“是否续段”的 ComfyMathExpression），
                    // 静态无法判定走哪一支：只要开关来源还在、且两支里至少一支仍可用，就保留。
                    // 之前一律视为无效会把整条链级联删掉（H3 无限接流这类动态开关工作流会整图消失）。
                    const swLink = inputs.switch;
                    const dynamicSwitch = Array.isArray(swLink) && typeof swLink[0] === "string" && isNodePresent(result, String(swLink[0]));
                    if (!dynamicSwitch) {
                        // 开关来源真的缺失 -> 视为无效，移除并级联
                        shouldRemove = true;
                    } else {
                        const branchAlive = (name: "on_true" | "on_false") => {
                            const link = inputs[name];
                            return Array.isArray(link) && typeof link[0] === "string" && isNodePresent(result, String(link[0]));
                        };
                        shouldRemove = !branchAlive("on_true") && !branchAlive("on_false");
                    }
                } else {
                    const selLink = inputs[sel] as unknown[];
                    if (Array.isArray(selLink) && removed.has(String(selLink[0]))) shouldRemove = true;
                }
            } else if (cls === "easy anythingIndexSwitch") {
                // 与 ComfySwitchNode 同口径：仅选中分支 (value<index>) 决定开关存活。
                // 未选分支被裁剪只会在第 3 步被断开连线，不能把开关连带级联删除，
                // 否则单参考时未选的 MiniMaxH3ImageToVideo 分支会拖死采样器/VideoCombine。
                const sel = selectedIndexSwitchBranch(result, item!);
                if (sel === null) {
                    // index 接的运行时节点静态不可判：来源还在且至少一分支存活则保留（同 ComfySwitchNode 口径）。
                    const idx = inputs.index;
                    const dynamicIndex = typeof idx === "number"
                        || (Array.isArray(idx) && typeof idx[0] === "string" && isNodePresent(result, String(idx[0])));
                    if (!dynamicIndex) {
                        shouldRemove = true;
                    } else {
                        const branchAlive = Object.entries(inputs)
                            .filter(([name]) => /^value\d+$/.test(name))
                            .some(([, link]) => Array.isArray(link) && typeof link[0] === "string" && isNodePresent(result, String(link[0])));
                        shouldRemove = !branchAlive;
                    }
                } else {
                    const selLink = inputs[sel];
                    if (Array.isArray(selLink) && removed.has(String(selLink[0]))) shouldRemove = true;
                }
            } else {
                shouldRemove = linkEntries.some(([, v]) => removed.has(String((v as unknown[])[0])));
            }
            if (shouldRemove) {
                removed.add(nodeId);
                delete result[nodeId];
                changed = true;
            }
        }
    }

    // 3) 清理存活节点上指向已删除节点的悬空连线（含 ComfySwitchNode 的未选中分支）
    for (const node of Object.values(result)) {
        if (!node || typeof node !== "object") continue;
        const inputs = (node as WfNode)!.inputs;
        if (!inputs) continue;
        for (const [name, value] of Object.entries(inputs)) {
            if (Array.isArray(value) && typeof value[0] === "string" && removed.has(value[0])) {
                delete inputs[name];
            }
        }
    }
    return result;
}

function isOptionalMediaLink(workflow: Record<string, unknown>, classType: string | undefined, inputName: string, link: unknown[]) {
    // MiniMaxH3ReferenceToVideo 的参考图/视频/音频槽位全是可选自动增长输入：
    // 未提供参考时只断开连线，不能把 H3 节点本身级联删掉。
    if (classType === "MiniMaxH3ReferenceToVideo" && H3_OPTIONAL_REF_INPUT.test(inputName)) return true;
    // MiniMaxH3ImageToVideo 首尾帧同口径可选：同类文生分支 (H3全功能Fusion 节点12) 本就没有
    // first_frame/last_frame 两项；单参考未提供的尾帧被剪只应断开 last_frame 连线，
    // 不能把首尾帧节点整体级联删掉。仅豁免 first_frame/last_frame 这两项，其它必填输入仍照常级联。
    if (classType === "MiniMaxH3ImageToVideo" && (inputName === "first_frame" || inputName === "last_frame")) return true;
    // easy-for-loop 的循环初值全是可选槽：上一段视频这类输入为空时只断线，不能把循环体级联删掉。
    if ((classType === "easy forLoopStart" || classType === "forLoopStart") && /^initial_value\d+$/.test(inputName)) return true;
    if (classType === "TextEncodeQwenImage21" && inputName.startsWith("images.")) return true;
    if (classType === "TextEncodeQwenImage21GH" && /^image_\d{2}$/.test(inputName)) return true;
    if (classType === "QwenImagePromptOptimizer" && /^图像_\d{2}$/.test(inputName)) return true;
    // ComfyUI declares every image input on this prompt enhancer optional. Removing
    // an unused LoadImage must clear that link, not delete the prompt/output chain.
    if (classType === "TE_Qwen_Image_2_1_Prompt_Enhancer"
        && (workflow[String(link[0])] as WfNode)?.class_type === "LoadImage") return true;
    // Viggle Remake 的 ref_2..ref_4 在节点里是可选用参考图：画布只传 1 张时对应 LoadImage
    // 会被剪掉，这里只能断开连线；否则 RemakeConditioning 被级联删除，整图裁到没有输出节点。
    if (classType === "RemakeConditioning" && /^ref_[2-9]$/.test(inputName)) return true;
    return false;
}

/**
 * 解析 ComfySwitchNode 当前选中的分支名（on_true / on_false）。
 * 支持 API 图里的直接布尔值，也支持追溯 PrimitiveBoolean 节点；来源缺失/不可判定时返回 null。
 */
export function selectedSwitchBranch(graph: Record<string, unknown>, node: WfNode): "on_true" | "on_false" | null {
    const sw = node!.inputs?.switch;
    if (typeof sw === "boolean") return sw ? "on_true" : "on_false";
    if (Array.isArray(sw) && isNodePresent(graph, String(sw[0]))) {
        const swNode = graph[String(sw[0])] as WfNode;
        if (swNode && swNode.class_type === "PrimitiveBoolean") {
            return swNode.inputs?.value === true ? "on_true" : "on_false";
        }
    }
    return null;
}

/**
 * 解析 easy anythingIndexSwitch 当前选中的分支名（value<index>）。
 * 字段依据：H3全功能Fusion4步.json 节点176/177 输入为 index + value0..value3，
 * index 来自节点189 `easy int`（inputs.value=2）。支持直接数值、整数节点（easy int 的
 * value 输入）与 PrimitiveInt；来源缺失/超出 value 分支范围/不可判定时返回 null。
 */
export function selectedIndexSwitchBranch(graph: Record<string, unknown>, node: WfNode): string | null {
    const raw = resolveIndexValue(graph, node!.inputs?.index);
    if (raw === null) return null;
    const name = `value${raw}`;
    return Object.prototype.hasOwnProperty.call(node!.inputs || {}, name) ? name : null;
}

function resolveIndexValue(graph: Record<string, unknown>, v: unknown): number | null {
    if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
    if (Array.isArray(v) && typeof v[0] === "string" && isNodePresent(graph, String(v[0]))) {
        const src = graph[String(v[0])] as WfNode;
        const cls = src?.class_type || "";
        const val = src!.inputs?.value;
        if ((cls === "easy int" || cls === "PrimitiveInt" || cls === "easy anyInt") && typeof val === "number" && Number.isFinite(val)) {
            return Math.trunc(val);
        }
    }
    return null;
}

/**
 * 智能路由（Flux2-Klein 类「尺寸/主参考来自单一图片」工作流的容错）。
 *
 * 某些工作流的输出尺寸由 `GetImageSize` 取自某一张参考图（本例为 LoadImage 278 -> ImageScaleToTotalPixels 291），
 * 且默认开关下主参考 latent 也来自同一张图。若用户只提供了其它参考图（270/292）而未提供该「尺寸源」图，
 * 直接裁剪会让尺寸链 / 主参考链断裂。这里在裁剪前把 `GetImageSize` 上游 scaler 的 image 输入改接到
 * 用户实际提供的某张图上，使「任意单图」都能拼出有效工作流。
 *
 * 仅当检测到 GetImageSize -> ImageScaleToTotalPixels 结构、且尺寸源 LoadImage 确实缺失但存在其它已提供
 * 的 LoadImage 时才生效；否则原样返回（对其它工作流零影响）。
 */
function routeSizeImage(workflow: Record<string, unknown>, presentLoadImages: Set<string>): void {
    const getImgEntry = Object.entries(workflow).find(
        ([, n]) => n && typeof n === "object" && (n as WfNode)!.class_type === "GetImageSize",
    );
    if (!getImgEntry) return;
    const gnode = getImgEntry[1] as WfNode;
    const imgLink = gnode!.inputs?.image;
    if (!Array.isArray(imgLink) || typeof imgLink[0] !== "string") return;
    const scaNode = workflow[String(imgLink[0])] as WfNode;
    if (!scaNode || scaNode.class_type !== "ImageScaleToTotalPixels") return;
    const srcLoad = scaNode.inputs?.image;
    if (!Array.isArray(srcLoad) || typeof srcLoad[0] !== "string") return;
    const srcId = String(srcLoad[0]);
    if (presentLoadImages.has(srcId)) return; // 尺寸源已提供，无需改接
    const alt = [...presentLoadImages].find((id) => id !== srcId);
    if (!alt) return;
    (scaNode.inputs as Record<string, unknown>).image = [alt, 0];
}

/**
 * 提交给 ComfyUI 前的静态图校验。
 *
 * 注意：被检查的对象必须是**裁剪 + 清理后**的最终 workflow（prepared），不是裁剪前的 full。
 * 原因：`removeEmptyMediaNodes` 第 3 步会清掉存活节点上指向已删节点的悬空 input，
 * 拿裁剪前的 full 校验会把「已经被清掉的」悬空引用再次当错报上来。
 *
 * 校验内容：
 *   1) 兜底：prepared 至少要有一个图片、视频或音频输出节点，否则
 *      ComfyUI 会返回 400 "Prompt has no outputs"，提前抛更清晰。
 *   2) 兜底悬空：prepared 里若还存在「input 引用了不在 prepared 中的节点」（说明第 3
 *      步漏掉），按 ComfySwitchNode 选中分支例外放过；其它情况列出。
 *
 * @param prepared 裁剪 + 清理后的最终 workflow（即将提交给 ComfyUI）
 */
export function validatePromptGraph(prepared: Record<string, unknown>, full?: Record<string, unknown>): void {
    // 1) 兜底：没有任何媒体输出节点
    const hasOutput = Object.values(prepared).some(isWorkflowMediaOutput);
    if (!hasOutput) {
        throw new Error(
            "工作流裁剪后没有任何媒体输出节点，无法提交 ComfyUI。" +
                "（请检查工作流输出节点，以及媒体输入、开关和分支依赖是否完整）",
        );
    }
    // 2) 兜底悬空：prepared 中还存在的 input 是否指向 prepared 中不存在的节点 id
    const dangling: string[] = [];
    for (const [id, node] of Object.entries(prepared)) {
        if (!node || typeof node !== "object" || !(node as WfNode)!.inputs) continue;
        const item = node as WfNode;
        const cls = item!.class_type;
        const sel = cls === "ComfySwitchNode" ? selectedSwitchBranch(prepared, item!) : null;
        const idxSel = cls === "easy anythingIndexSwitch" ? selectedIndexSwitchBranch(prepared, item!) : null;
        for (const [name, value] of Object.entries(item!.inputs!)) {
            if (!Array.isArray(value) || typeof (value as unknown[])[0] !== "string") continue;
            const target = String((value as unknown[])[0]);
            if (!isNodePresent(prepared, target)) {
                // ComfySwitchNode 未选中分支悬空是允许的
                if (cls === "ComfySwitchNode" && (name === "on_true" || name === "on_false") && name !== sel) continue;
                // easy anythingIndexSwitch 未选分支 (value<n> !== value<index>) 悬空同样允许；
                // 注：裁剪第3步通常已断开该连线，此处兜底直接校验未清理图的情况。
                if (cls === "easy anythingIndexSwitch" && /^value\d+$/.test(name) && name !== idxSel) continue;
                dangling.push(`节点 ${id} (${cls}) 的输入 ${name} 指向不存在的节点 ${target}`);
            }
        }
    }
    if (dangling.length) {
        throw new Error(
            `工作流裁剪后存在未满足的依赖，无法提交 ComfyUI：\n- ${dangling.join("\n- ")}\n` +
                `（说明：当前传入的参考图不足以覆盖工作流开关/分支依赖，请检查已提供的图片槽位与开关配置是否匹配）`,
        );
    }
    // 3) 输出节点被剪掉了必填输入键（典型：没提供参考图 → LoadImage 被剪 →
    //    removeEmptyMediaNodes 第 3 步清掉 SaveImage.inputs.images）。这种情况第 2 步查不到
    //    悬空引用（键已经没了），但提交给 ComfyUI 会回原始 400
    //    "Required input is missing: images"。这里对照裁剪前的图提前拦下并给出可操作提示。
    if (full) {
        const missing: string[] = [];
        for (const [id, node] of Object.entries(full)) {
            if (!isWorkflowMediaOutput(node)) continue;
            const after = prepared[id] as WfNode | undefined;
            if (!after) continue;
            const beforeKeys = Object.keys((node as WfNode)?.inputs || {});
            const afterKeys = new Set(Object.keys(after.inputs || {}));
            for (const key of beforeKeys) {
                if (!afterKeys.has(key)) missing.push(`节点 ${id} (${(node as WfNode)?.class_type}) 的输入 ${key}`);
            }
        }
        if (missing.length) {
            throw new Error(
                `工作流裁剪后输出节点缺少输入：${missing.join("、")}。请补上工作流需要的参考图/媒体，` +
                    `或改用不需要该输入的工作流（例如用文生图模型而不是放大/图生图工作流）。`,
            );
        }
    }
}

/** ComfyUI /object_info/{class} 的最小形状：只用到 input.required / input.optional。 */
export type ComfyObjectInfo = { input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> } };

/** 下拉输入的可选值：兼容旧格式（第一项直接是选项数组）和新格式 ["COMBO", { options }]。 */
export function comboChoicesOf(spec: unknown): string[] | null {
    if (!Array.isArray(spec) || spec.length === 0) return null;
    const first = spec[0];
    if (Array.isArray(first)) return first.map(String);
    if (typeof first === "string" && first.toUpperCase() === "COMBO") {
        const cfg = spec[1] as Record<string, unknown> | undefined;
        if (Array.isArray(cfg?.options)) return (cfg.options as unknown[]).map(String);
    }
    return null;
}

/**
 * 干跑（mock）用：按 ComfyUI object_info 核对最终提交图能不能通过 ComfyUI 的静态校验 ——
 * 节点类已注册、必填输入齐全、下拉值在可选范围内。map 里没有的类视为未核对，不误报。
 * 只覆盖提交前就能确定的错误；节点内部语义（如「文生视频不允许带图」）要到节点执行才会报。
 */
export function comfyGraphIssues(prepared: Record<string, unknown>, objectInfo: Map<string, ComfyObjectInfo | null>, skipCombo?: Set<string>): string[] {
    const issues: string[] = [];
    for (const [id, raw] of Object.entries(prepared)) {
        const node = raw as WfNode;
        const cls = node?.class_type;
        if (!cls || !objectInfo.has(cls)) continue;
        const info = objectInfo.get(cls);
        if (!info) { issues.push(`ComfyUI 没有注册节点 ${cls}（节点 ${id}）`); continue; }
        const inputs = (node?.inputs ?? {}) as Record<string, unknown>;
        const required = info.input?.required ?? {};
        for (const name of Object.keys(required)) {
            if (!(name in inputs)) issues.push(`节点 ${id}（${cls}）缺少必填输入「${name}」`);
        }
        const declared = { ...required, ...(info.input?.optional ?? {}) };
        for (const [name, value] of Object.entries(inputs)) {
            if (Array.isArray(value) || value === null || value === undefined || !(name in declared)) continue; // 连线 / 空值不做取值校验
            if (skipCombo?.has(`${id}.${name}`)) continue; // 媒体槽：值刚上传/刚落盘，选项列表可能还没刷新
            const choices = comboChoicesOf(declared[name]);
            if (choices && !choices.includes(String(value))) {
                const shown = String(value);
                issues.push(`节点 ${id}（${cls}）的「${name}」值不在 ComfyUI 可选范围内：${shown.length > 60 ? shown.slice(0, 57) + "…" : shown}`);
            }
        }
    }
    return issues;
}

/**
 * 把一个显式媒体引用（data: / http(s):// / /media/）上传到 ComfyUI input 目录，返回文件名。
 * 媒体字段与视频续写的上一段成片共用这一条上传链。
 */
export async function uploadMediaRefToComfy(
    value: string,
    label: string,
    comfyUrl: string,
    signal: AbortSignal,
    stageLocal?: (data: Uint8Array, filename: string) => string | null,
    mediaBaseUrl?: string,
    onStaged?: (bytes: Uint8Array, mimeType: string) => void,
): Promise<string> {
    let bytes: Uint8Array;
    let mimeType: string;
    if (value.startsWith("data:")) {
        const match = value.match(/^data:([^;]+);base64,(.*)$/);
        if (!match) throw new Error(`无效的媒体 dataURL：${label}`);
        mimeType = match[1] || "application/octet-stream";
        bytes = Buffer.from(match[2], "base64");
    } else {
        let url = value;
        if (value.startsWith("/media/")) {
            // /media/ 路径由宿主媒体服务提供；未注入时退回画布 Backend 默认端口。
            url = `${mediaBaseUrl ?? `http://127.0.0.1:${process.env.PORT || 17370}`}${value}`;
        }
        let resp: Response;
        try {
            resp = await fetch(url, { signal });
        } catch (error) {
            throw workflowRequestError(`读取${label}`, url, error);
        }
        if (!resp.ok) throw new Error(`为${label}拉取媒体失败: HTTP ${resp.status}`);
        const blob = await resp.blob();
        mimeType = blob.type || "application/octet-stream";
        bytes = new Uint8Array(await blob.arrayBuffer());
    }
    const ext = mimeType.split("/")[1]?.split(";")[0] || "mp4";
    const filename = `workflow_${label.replace(/[^\w.\-]+/g, "_")}_${Date.now()}.${ext}`;
    // 本地实例直接平铺落盘 input/，绕开新版 ComfyUI /upload/image 对真实视频的资产注册崩溃；
    // 远程实例或未配置本地根目录时 stageLocal 返回 null，回退 HTTP 上传。
    const staged = stageLocal?.(bytes, filename);
    if (staged) { onStaged?.(bytes, mimeType); return staged; }
    const form = new FormData();
    form.set("image", new Blob([bytes as BlobPart], { type: mimeType }), filename);
    form.set("overwrite", "true");
    const uploadEndpoint = `${comfyUrl.replace(/\/$/, "")}/upload/image`;
    let uploadResp: Response;
    try {
        uploadResp = await fetch(uploadEndpoint, { method: "POST", body: form, signal });
    } catch (error) {
        throw workflowRequestError(`上传${label}到 ComfyUI`, uploadEndpoint, error);
    }
    if (!uploadResp.ok) {
        const text = await uploadResp.text().catch(() => "");
        throw new Error(`ComfyUI 上传失败: HTTP ${uploadResp.status} ${text.slice(0, 200)}`);
    }
    const body = (await uploadResp.json()) as { name?: string };
    if (!body.name) throw new Error("ComfyUI 未返回文件名");
    onStaged?.(bytes, mimeType);
    return body.name;
}

/**
 * 处理 image / audio / video 类型字段：dataURL 或媒体 URL 会先上传到 ComfyUI input 目录。
 */
async function processMediaFields(
    fields: WorkflowField[],
    workflow: Record<string, unknown>,
    fieldValues: FieldValues,
    comfyUrl: string,
    signal: AbortSignal,
    stageLocal?: (data: Uint8Array, filename: string) => string | null,
    mediaBaseUrl?: string,
    onStaged?: (field: WorkflowField, kind: InputKind, value: string, bytes: Uint8Array, mime: string) => void,
): Promise<FieldValues> {
    const result: FieldValues = { ...fieldValues };
    for (const field of fields) {
        if (!isMediaField(field, workflow)) continue;
        const kind = isAudioField(field, workflow) ? "audio" : isVideoField(field, workflow) ? "video" : "image";
        const mediaKind = { image: "图片", video: "视频", audio: "音频" }[kind];
        const value = fieldValues[field.id];
        if ((!value || typeof value !== "string") && field.required === true) {
            throw new Error(`工作流缺少必选${mediaKind}：${field.name || field.id}`);
        }
        // 空媒体槽位必须显式删除工作流中的原始文件名，否则 ComfyUI 会继续校验模板文件。
        if (!value || typeof value !== "string") {
            result[field.id] = null;
            continue;
        }
        // 媒体字段只接受显式媒体引用（data: / http(s):// / /media/）。
        // 工作流节点图里写死的裸文件名（如 "jk美少女 (1).png"）或字段残留的默认文件名
        // 不是用户显式传入的媒体，必须视为“未提供”并清空，否则会被原样发到 ComfyUI
        // 导致“所有图都被传入”。这是“图片参数必须显式传入”的硬约束。
        const isExplicitMediaRef =
            value.startsWith("data:image") || value.startsWith("data:audio") || value.startsWith("data:video") ||
            /^https?:\/\//.test(value) || value.startsWith("/media/");
        if (!isExplicitMediaRef) {
            result[field.id] = null;
            continue;
        }
        result[field.id] = await uploadMediaRefToComfy(value, `字段「${field.name || field.id}」的${mediaKind}`, comfyUrl, signal, stageLocal, mediaBaseUrl,
            onStaged && ((bytes, mime) => onStaged(field, kind, value, bytes, mime)));
    }
    return result;
}

export function applyWorkflowFieldDefaults(
    fields: WorkflowField[],
    values: FieldValues,
    workflow?: Record<string, unknown>,
): FieldValues {
    const merged: FieldValues = {};
    for (const field of fields || []) {
        // 留空默认值（undefined/null/空串）时读取工作流节点里写死的值；
        // 媒体字段例外：图里的裸文件名不是用户显式传入的媒体，不能进默认铺开。
        if (field.default !== undefined && field.default !== null && field.default !== "") {
            merged[field.id] = field.default;
        } else if (workflow && !isMediaField(field, workflow)) {
            const graphValue = workflowInputValue(workflow, field);
            if (graphValue !== undefined) merged[field.id] = graphValue;
        }
    }
    // Explicit values, including false/0/null, are intentional overrides.
    Object.assign(merged, values || {});
    return merged;
}

export class WorkflowRequestConflict extends Error {
    constructor() { super("clientTaskId 已用于其他工作流请求，或旧任务无法核对参数；请先查看已有任务"); }
}

/** Bind the console's clientTaskId to the request before defaults, uploads or random seeds. */
export function workflowRequestSignature(name: string, workflow: Record<string, unknown>, config: WorkflowConfig, values: FieldValues): string {
    const sorted = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
        : value;
    return createHash("sha256").update(JSON.stringify([name, workflow, config, values], sorted)).digest("hex");
}

export class WorkflowExecutor {
    private readonly backgroundSubmissions = new Map<string, {
        kind: "workflow" | "runninghub:workflow";
        profile: string;
        requestSignature?: string;
        executionOnly?: ReturnType<typeof readExecutionOnlyEvidence>;
        submission: Promise<{ taskId: string }>;
    }>();
    private readonly comfyExecutions = new Map<string, ComfyExecution>();
    constructor(
        private readonly bridge: ComfyUiBackend,
        private readonly tasks: TaskStore,
        private readonly media: MediaStore,
        private readonly events?: EngineEventBus,
        private readonly db?: EnginePersistence,
        private readonly mediaBaseUrl?: string,
        /** 运行位置=cloud 的工作流交给它跑；未配置时本地流完全不受影响。 */
        private readonly runningHub?: RunningHubBackend,
    ) {}

    private updateCanvasImageWorkflowSettingsLog(parentTaskId: string | undefined, workflowName: string | undefined, fields: WorkflowField[], values: FieldValues) {
        if (!parentTaskId || !workflowName || !this.db) return;
        const log = this.db.listGenerationLogs({ runtimeTaskId: parentTaskId, platform: "canvas-image", limit: 1 })[0];
        if (!log || log.workflow !== workflowName) return;
        const currentFieldIds = new Set(fields.map((field) => field.id));
        const staleFieldIds = Object.keys(values).filter((key) => key.startsWith("f_") && !currentFieldIds.has(key));
        const historicalFields = this.db.getWorkflowFieldDefinitionsByIds(staleFieldIds)
            .map(({ workflowName: sourceWorkflow, field }) => ({ ...field, sourceWorkflow }));
        const params = log.params && typeof log.params === "object" ? log.params : {};
        this.db.updateGenerationLog(log.id, {
            params: {
                ...params,
                generationSettings: workflowGenerationSettingsSnapshot(values, [...fields, ...historicalFields]),
            },
        });
    }

    /** 把续写实际追加/改写的事实合并进父生成日志（不限平台）：H3 自选模型日志平台是
     *  selected-video-model、workflow 是模型名，按 runtimeTaskId 定位才能命中。只追加
     *  对应事实键，保留已有 generationSettings/submission，证明动态节点已进入本次执行图。 */
    private recordContinuationLogParam(parentTaskId: string | undefined, key: "videoContinuation" | "latentContinuation", summary: object | undefined) {
        if (!parentTaskId || !summary || !this.db) return;
        const log = this.db.listGenerationLogs({ runtimeTaskId: parentTaskId, limit: 1 })[0];
        if (!log) return;
        const params = log.params && typeof log.params === "object" ? log.params : {};
        this.db.updateGenerationLog(log.id, { params: { ...params, [key]: summary } });
    }

    /**
     * 准备一次工作流运行：应用默认值、上传媒体、注入参数、裁剪、校验、创建任务。
     * 同步部分（媒体上传 + 校验）可能抛错，由调用方捕获。
     * 返回执行所需的上下文；真正提交给 ComfyUI 并等待结果的动作在 executeAndFinalize 中。
     */
    /** 预置任务行在进入执行前的失败：立即以任务失败呈现，不留悬挂的 queued 行。 */
    private failProvisionTask(id: string, error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        try {
            if (this.tasks.getState?.(id)?.status === "queued") this.tasks.update(id, { status: "failed", error: message });
        } catch { /* 收账失败不掩盖原始错误 */ }
    }

    /**
     * 惰性预置任务行：第一条引擎启动事件（如「触发自动启动」）到达时才落库，
     * 保证它成为任务日志第一条；纯资源拒绝（未走到启动阶段）不产生任何任务行。
     */
    private provisionSink(clientTaskId: string | undefined, name: string | undefined,
        fieldValues: FieldValues, plan: Record<string, unknown> | undefined, requestSignature?: string) {
        let row: RuntimeTask | undefined;
        const controller = new AbortController();
        let finish = () => {};
        const executionRoute = readExecutionRoute(fieldValues.__executionRoute);
        const strictEvidence = readExecutionOnlyEvidence(fieldValues.__executionOnly);
        const prompt = strictEvidence ? cleanText(String(fieldValues[strictEvidence.prompt.fieldId] ?? "")) : typeof fieldValues.prompt === "string" ? fieldValues.prompt : null;
        const input = plan ? { prompt, longVideo: plan } : { workflow: "custom", prompt };
        const params = {
            model: name ?? "", provisionPhase: "waiting",
            ...(executionRoute ? { executionRoute } : {}),
            ...(strictEvidence ? {executionOnly:strictEvidence}:{}),
            ...(plan ? { longVideo: plan } : {}),
            ...(requestSignature ? { workflowRequestSignature: requestSignature } : {}),
        };
        return {
            get task() { return row; },
            notify: Object.assign((event: string, detail?: Record<string, unknown>) => {
                try {
                    if (controller.signal.aborted) return;
                    if (!row) {
                        row = this.tasks.create(clientTaskId ?? crypto.randomUUID(), "workflow", input, params);
                        finish = registerProvision(this.tasks, row.id, controller);
                        // 预置行也标好模型与执行器：即使后续校验失败，任务页也能归属到模型。
                        if (name) this.tasks.update(row.id, { model: name, executor: "comfyui" });
                    }
                    this.tasks.addEvent(row.id, event, detail ?? {});
                } catch { /* 日志失败不阻断启动 */ }
            }, { signal: controller.signal }),
            finish: () => finish(),
            fail: (error: unknown) => { finish(); if (row) this.failProvisionTask(row.id, error); },
        };
    }

    private async prepareRun(
        workflowJson: Record<string, unknown>,
        config: WorkflowConfig,
        fieldValues: FieldValues,
        _clientId: string,
        comfyUrl: string | undefined,
        name: string | undefined,
        clientTaskId: string | undefined,
        projectId: string | undefined,
        nodeId: string | undefined,
        parentTaskId: string | undefined,
        requestSignature?: string,
        /** 预置任务行（runBackground 在触发引擎启动前已落库）：复用它，不重复建行。 */
        existingTask?: RuntimeTask,
    ): Promise<{
        task: RuntimeTask;
        prepared: Record<string, unknown>;
        execution: ComfyExecution;
        promptText: string;
        persistedFieldValues: FieldValues;
        /** 本次实际上传的媒体；可预览的原件由归档键定位。 */
        inputRefs: LoggedInput[];
        projectId: string | undefined;
        nodeId: string | undefined;
        name: string | undefined;
        configTitle: string;
        /** 用户指定的输出节点；空数组表示不过滤。 */
        outputNodes: string[];
        /** 预览桥节点；空串表示该节点已被裁剪或从未选择，本次运行不采集预览。 */
        previewNodeId: string;
        parentTaskId: string | undefined;
        legacyV15SlotFolder?: string;
        /** 前置 LLM 解析报告（提示词原文/结果/参数/耗时），写进任务事件与生成日志。 */
        llmReport?: Record<string, unknown>;
        /** 全能模型路由信息：原始请求模型名 + omni 路由详情，写进生成日志。 */
        routeInfo?: { requestedModel: string; omni: Record<string, unknown> };
        /** 动态 LoRA（实验性）本次运行的落图事实。 */
        dynamicLora?: DynamicLoraReport;
        /** 本次实际落图 seed（随机已解哨兵 / 固定原样），供网关回执与日志使用。 */
        seed?: number;
    }> {
        // Compile the current authoritative source on every run, including UI graphs
        // saved before this version. Never write the derived prompt back to the store.
        if (Array.isArray(workflowJson.nodes)) workflowJson = await compileLocalUiWorkflow(workflowJson, comfyUrl ?? this.bridge.getUrl(), AbortSignal.timeout(25_000));
        // __llm / __route 是 http 层塞进 values 的内部报告：取出来后必须从字段副本里摘掉，
        // 否则它们会混进 persistedFieldValues → 任务/生成日志的 fields 里出现一份重复的长 JSON。
        const incomingValues = { ...(fieldValues as Record<string, unknown>) };
        // Validate the native executable graph, not UI-only or inferred bindings.
        const strictEvidence=assertStrictValues(workflowJson,config,incomingValues);
        delete incomingValues.__executionOnly;
        const engineContinuation = incomingValues.__engineContinuation as { workflow: string; revision: string | null; saveRequested: boolean; sourceTaskId?: string; latentSource?: string; requestedMode: string; latentCapability?:string } | undefined;
        delete incomingValues.__engineContinuation;
        const llmReport = incomingValues.__llm as Record<string, unknown> | undefined;
        delete incomingValues.__llm;
        // 动态 LoRA（实验性）走独立隐藏键，不能混进字段值被 buildParams 注入节点。
        const rawDynamicLoras = incomingValues.__loras;
        delete incomingValues.__loras;
        const requestedResolution = incomingValues.__requestedResolution;
        delete incomingValues.__requestedResolution;
        const rawRoute = incomingValues.__route as { requestedModel?: unknown; omni?: unknown } | undefined;
        delete incomingValues.__route;
        const executionRoute = readExecutionRoute(incomingValues.__executionRoute);
        delete incomingValues.__executionRoute;
        const routeInfo = rawRoute && typeof rawRoute === "object"
            ? {
                  requestedModel: String(rawRoute.requestedModel ?? ""),
                  omni: rawRoute.omni && typeof rawRoute.omni === "object" ? rawRoute.omni as Record<string, unknown> : {},
              }
            : undefined;
        const controller = new AbortController();
        const url = comfyUrl ?? this.bridge.getUrl();
        const checkStop = captureManualStopFence(this.tasks, "comfyui", url);
        // 先把工作流重新保存后失效的旧字段 ID 迁回当前字段定义，再铺默认值。
        // 顺序不能反：applyWorkflowFieldDefaults 会用 default 占位每个字段，
        // 之后再迁就会因为「目标 ID 已有值」而被跳过。
        const resolvedFieldValues = migrateStaleFieldValues(config.fields || [], incomingValues as FieldValues);
        const effectiveFieldValues = applyWorkflowFieldDefaults(config.fields || [], resolvedFieldValues, workflowJson);
        // 时长输入节点（与 isPrompt 同构）：声明过就以请求里的秒数为准，换算后直接写图，
        // 并把手填的时长字段从本次运行的配置副本里摘掉——否则 buildParams 的 Math.round
        // 会把 6.5s 抹成 7s。独立服务没有画布可以先算好再传图，所以注入必须发生在这里。
        const duration = applyWorkflowDuration(workflowJson, config.fields || [], config.durationTarget, effectiveFieldValues);
        if (duration.injected) {
            workflowJson = duration.workflow;
            config = { ...config, fields: duration.fields as typeof config.fields };
        }
        for (const field of config.fields || []) {
            const value = effectiveFieldValues[field.id];
            if (field.required === true && !isMediaField(field, workflowJson) && (value === undefined || value === null || value === "")) {
                throw new Error(`工作流缺少必填字段：${field.name || field.id}`);
            }
        }
        // 先处理媒体字段：上传 dataURL → 获取 ComfyUI input 文件名
        // 本地实例优先平铺落盘 input/，绕开新版 ComfyUI /upload/image 对真实视频的资产注册崩溃。
        const stageLocal = (data: Uint8Array, filename: string) => this.bridge.stageLocalInput(data, filename, url);
        const inputRefs: LoggedInput[] = [];
        const processedValues = await processMediaFields(config.fields, workflowJson, effectiveFieldValues, url, controller.signal, stageLocal, this.mediaBaseUrl,
            !parentTaskId && this.db ? (field, type, value, bytes, mime) => {
                const ref: LoggedInput = { type, name: field.name || field.id, fieldId: field.id };
                inputRefs.push(ref);
                try {
                    const key = retainRunInput(this.media, value, bytes, mime, type);
                    if (key) ref.storageKey = key;
                } catch {
                    // A preview is optional; it must never turn a successfully staged run into a failure.
                    console.warn("[workflows:run] 输入原件未能归档，仍继续生成");
                }
            } : undefined);
        // 潜空间续写（H3 节点集成，非侵入）：源段开关让本次运行把采样器 AV latent 无损存进
        // 自己运行目录；上一段开关让本次运行从上一段运行目录载入种子。只动本次执行的克隆图，
        // 存储的原工作流从不改动。仅本机 ComfyUI 适用；缺种子或探测不到结构时回退到加载视频续写。
        const continuationVideo = engineContinuation ? incomingValues.prev_video : processedValues.prev_video;
        const resumePrev = (engineContinuation ? incomingValues.resume_prev : processedValues.resume_prev) === true && typeof continuationVideo === "string" && Boolean(continuationVideo.trim());
        const latentSave = (engineContinuation ? incomingValues.latent_save : processedValues.latent_save) === true;
        const previousLatent = engineContinuation ? incomingValues.latent_prev_task : processedValues.latent_prev_task;
        const latentPrevTask = typeof previousLatent === "string" ? previousLatent.trim() : "";
        // A verified latent-only request deliberately omits the predecessor MP4.
        const wantsLatent = Boolean(engineContinuation?.latentSource && latentPrevTask);
        const continuationActive = latentSave || resumePrev || wantsLatent;
        const v15 = continuationActive ? findV15Generator(workflowJson) : null;
        const hooks = continuationActive && !v15 ? detectH3AvHooks(workflowJson) : null;
        let latentSummary: LatentContinuationSummary | V15LatentContinuationSummary | undefined;
        let latentLoaded = false;
        let legacyV15SlotFolder: string | undefined;
        const localDirect = this.bridge.localH3DirectConfig();
        const gatewayRun = engineContinuation ? existingTask?.id || clientTaskId : undefined;
        const continuationIdentity = gatewayRun && engineContinuation
            ? { workflow: engineContinuation.workflow, group: "media2api-video", run: gatewayRun }
            : parentTaskId && projectId && nodeId ? { workflow: projectId, group: nodeId, run: parentTaskId } : undefined;
        const latentLocal = Boolean(continuationIdentity && localDirect.ready && this.bridge.isLocalUrl(url));
        if (latentLocal && continuationActive && (v15 || hooks)) {
            const target: H3ContinuationIdentity = continuationIdentity!;
            const folder = h3ContinuationFolder(target);
            let loadFile: string | null = null;
            let source: H3ContinuationIdentity | undefined;
            if (resumePrev || wantsLatent) {
                source = latentPrevTask ? { ...target, run: latentPrevTask } : undefined;
                loadFile = source ? await findH3ContinuationLatent(localDirect.rootDir, h3ContinuationFolder(source)) : null;
            }
            if (v15 && (latentSave || loadFile)) {
                const index = loadFile ? 2 : 1;
                if (loadFile && source) await this.bridge.prepareH3ContinuationSeed(source, target, 1);
                const applied = applyV15LatentContinuation(workflowJson, {
                    descriptor: JSON.stringify({ workflow: target.workflow, node: "nf_v15", group: target.group, run: target.run, index }),
                    folder, index,
                });
                workflowJson = applied.workflow;
                latentSummary = applied.summary;
                // 改号后字段/输出/预览仍引用旧 ID 会被 injectParams 静默跳过，必须在本次
                // 运行的配置副本上同步改号（存储的 config 不动）。
                if (applied.summary.renamedFrom) {
                    const oldId = applied.summary.renamedFrom;
                    const remap = (id: string) => id.split(",").map((part) => part.trim() === oldId ? "nf_v15" : part).join(",");
                    config = {
                        ...config,
                        fields: (config.fields || []).map((field) => ({ ...field, node: remap(field.node) })),
                        ...(Array.isArray(config.outputNodes) ? { outputNodes: config.outputNodes.map((id) => remap(String(id))) } : {}),
                        ...(typeof config.previewNodeId === "string" ? { previewNodeId: remap(config.previewNodeId) } : {}),
                    };
                }
                latentLoaded = Boolean(loadFile);
                if(loadFile&&!engineContinuation)legacyV15SlotFolder=folder;
            } else if (hooks && (loadFile || (latentSave && (!resumePrev || Boolean(hooks.loopId))))) {
                // 非循环流缺种子的续写不在此单独导出：下方像素回退会把导出与加载视频续写一次性接好，避免 lc_save 重复。
                // 循环流缺种子时仍挂导出侧支（采样器尾帧干净），续写交给下方原生循环种子机制。
                const applied = applyLatentContinuation(workflowJson, hooks, {
                    folder, save: latentSave,
                    ...(loadFile ? { load: { file: loadFile, contextLength: "22", audioContextLength: 24 } } : {}),
                });
                workflowJson = applied.workflow;
                latentSummary = applied.summary;
                latentLoaded = Boolean(loadFile);
            }
        }
        if (wantsLatent && !latentLoaded && !resumePrev) throw new Error("原任务 latent 文件缺失或不可用，未执行本段；请使用已选视频续接");
        // 加载视频续写（非侵入式）：显式 resume_prev + 上一段成片才触发，潜空间载入已生效时跳过。
        // 按图结构选载入点：非循环 H3 AV 图走 MotionContext 像素路径（尾帧/尾音频编码钉帧，可顺带导出）；
        // 循环流走原生循环种子机制；V15 填视频参考槽；其余 H3 参考流填/替换视频加载器。
        let continuationSummary: VideoContinuationSummary | VideoReferenceFallbackSummary | undefined;
        if (resumePrev && !latentLoaded) {
            const prevRef = String(continuationVideo).trim();
            const prevVideoFile = /^(https?:\/\/|\/media\/|data:)/.test(prevRef)
                ? await uploadMediaRefToComfy(prevRef, "视频续写上一段成片", url, controller.signal, stageLocal, this.mediaBaseUrl, engineContinuation ? (bytes, mime) => {
                    const storageKey = retainRunInput(this.media, prevRef, bytes, mime, "video");
                    inputRefs.push({ fieldId: "continuation_source", name: "续接上一段视频", type: "video", ...(storageKey ? { storageKey } : {}) });
                } : undefined)
                : prevRef;
            if (hooks && !hooks.loopId) {
                const folder = latentLocal && continuationIdentity ? h3ContinuationFolder(continuationIdentity) : undefined;
                const applied = applyLatentContinuation(workflowJson, hooks, {
                    ...(folder ? { folder } : {}), save: latentSave && Boolean(folder),
                    loadVideo: { file: prevVideoFile, contextLength: "22", audioContextLength: 24 },
                });
                workflowJson = applied.workflow;
                latentSummary = applied.summary;
            } else if (hooks?.loopId) {
                const continuation = applyVideoContinuation(workflowJson, prevVideoFile);
                workflowJson = continuation.workflow;
                continuationSummary = continuation.summary;
            } else if (v15 || (engineContinuation && findV17VideoGenerator(workflowJson))) {
                if (engineContinuation) {
                    workflowJson = injectParams(workflowJson, buildParams(config.fields, processedValues, workflowJson));
                }
                const applied = applyV15VideoReference(workflowJson, prevVideoFile);
                workflowJson = applied.workflow;
                continuationSummary = applied.summary;
            } else {
                if (engineContinuation) workflowJson = injectParams(workflowJson, buildParams(config.fields, processedValues, workflowJson));
                const applied = applyVideoReferenceFallback(workflowJson, prevVideoFile);
                if (engineContinuation && applied.summary.replaced) throw new Error("视频续接不能覆盖已提供的普通视频参考，请保留空槽或选用原生续接工作流");
                workflowJson = applied.workflow;
                continuationSummary = applied.summary;
            }
        }
        if (engineContinuation && continuationSummary) {
            const selected = continuationSummary as VideoReferenceFallbackSummary;
            if (selected.mode === "reference-slot" || selected.mode === "v15-reference" || selected.mode === "v17-reference") {
                const node = workflowJson[selected.targetNode] as WfNode;
                const input = selected.mode !== "reference-slot" ? selected.slot : node?.class_type === "VHS_LoadVideo" ? "video" : "file";
                for (const field of config.fields || []) {
                    if (field.input === input && field.node.split(",").map(id=>id.trim()).includes(selected.targetNode)) {
                        processedValues[field.id] = selected.prevVideoFile;
                        effectiveFieldValues[field.id] = continuationVideo;
                    }
                }
            }
        }
        // Strict receipt identifies the exact input separately from a bounded,
        // credential-redacted display string; never archive a second raw copy.
        const promptText = strictEvidence ? cleanText(String(processedValues[strictEvidence.prompt.fieldId] ?? "")) : buildPrompt(config.fields, processedValues) || config.title;
        const persistedFieldValues = redactInlineMedia(effectiveFieldValues);
        if(strictEvidence) {
            for(const proof of [strictEvidence.prompt,strictEvidence.negativePrompt]) {
                if(proof && typeof persistedFieldValues[proof.fieldId]==="string")
                    persistedFieldValues[proof.fieldId]=cleanText(persistedFieldValues[proof.fieldId] as string);
            }
        }
        // Never retain a signed source URL or inline bytes in this log's diagnostic fields.
        // The archive key was bound above to the actual staged bytes, not guessed from the URL.
        for (const ref of inputRefs) persistedFieldValues[ref.fieldId] = ref.storageKey
            ? `/media/${encodeURIComponent(ref.storageKey)}` : `[input:${ref.type}]`;
        // 处理 seed=-1 随机化：-1 是「让引擎随机」的哨兵，绝不原样回传；
        // 把实际落图值记住，供网关回执与画布「实际提交配置」日志使用（seed=0 合法，用 ?? 不用 ||）。
        let actualSeed: number | undefined;
        for (const field of config.fields || []) {
            if ((field.id === "seed" || field.id === "noise_seed") && processedValues[field.id] === -1) {
                const randomSeed = Math.floor(Math.random() * 1125899906842624);
                processedValues[field.id] = randomSeed;
                actualSeed = randomSeed;
            }
        }
        if (actualSeed === undefined) {
            for (const field of config.fields || []) {
                if (field.id !== "seed" && field.id !== "noise_seed") continue;
                const fixed = processedValues[field.id];
                if (typeof fixed === "number" && Number.isFinite(fixed) && fixed >= 0) { actualSeed = fixed; break; }
            }
        }
        this.updateCanvasImageWorkflowSettingsLog(parentTaskId, name, config.fields || [], processedValues);
        this.recordContinuationLogParam(parentTaskId, "videoContinuation", continuationSummary);
        this.recordContinuationLogParam(parentTaskId, "latentContinuation", latentSummary);

        // 处理多节点字段（node 含逗号，如 Flux2-Klein 的 width/height 需同时注入到 152 和 156）
        const multiNodeParams: RunParams = {};
        for (const field of config.fields || []) {
            if (!field.node.includes(",")) continue;
            const value = processedValues[field.id];
            if (value === undefined) continue;
            for (const nodeId of field.node.split(",")) {
                if (!multiNodeParams[nodeId]) multiNodeParams[nodeId] = {};
                (multiNodeParams[nodeId] as Record<string, unknown>)[field.input] = value;
            }
        }

        // 动态 LoRA（实验性）：按本次请求传入的 [{name,strength}] 在图的副本上重建 LoRA 链。
        // 必须在 injectParams 之前：新增的 LoRA 节点要进入 prepared，才会被提交给 ComfyUI。
        let dynamicLora: DynamicLoraReport | undefined;
        if (rawDynamicLoras !== undefined) {
            const parsed = parseDynamicLoras(rawDynamicLoras);
            const applied = applyDynamicLoras(workflowJson, parsed.loras);
            workflowJson = applied.workflow;
            dynamicLora = {
                experimental: true,
                applied: applied.applied,
                nodeIds: applied.nodeIds,
                warnings: parsed.warnings,
                appendedTo: applied.appendedTo,
                existingLoraIds: applied.existingLoraIds,
            };
        }

        const params = buildParams(config.fields, processedValues, workflowJson);
        // 合并多节点参数
        for (const [nodeId, inputs] of Object.entries(multiNodeParams)) {
            if (!params[nodeId]) params[nodeId] = {};
            Object.assign(params[nodeId] as Record<string, unknown>, inputs);
        }
        const full = injectParams(workflowJson, params);
        // Typed continuation owns the V15 control fields; saved workflow defaults
        // must not turn the graft off or replace the engine-owned descriptor.
        if (engineContinuation && latentSummary?.family === "v15") {
            const node = full[latentSummary.generatorNode] as WfNode;
            const original = workflowJson[latentSummary.generatorNode] as WfNode;
            if (node?.inputs && original?.inputs) {
                node.inputs["启用潜空间续写"] = true;
                node.inputs["潜空间续写任务"] = original.inputs["潜空间续写任务"];
            }
        }
        if(engineContinuation?.latentCapability==="v17_unverified"){
            const node=findV17VideoGenerator(full)?.node;
            if(node?.inputs&&Object.hasOwn(node.inputs,"启用潜空间续写")){
                node.inputs["启用潜空间续写"]=false;
                if(Object.hasOwn(node.inputs,"潜空间续写任务"))node.inputs["潜空间续写任务"]="";
            }
        }
        // 展开流可选自定义 Sigma：空序列回退默认调度器，填写则校验后生效（不改其它工作流）
        resolveOptionalManualSigmas(full);
        // 关键修复「image_qwen_image_2_1_image_edit 传入所有图」：
        // 节点图里 LoadImage 写死了旧文件名（如 "jk美少女 (1).png"），getPresentLoadImages 仅靠
        // graph 真相判定“已提供”，会把这些写死文件名当成已提供 → 全部发到 ComfyUI。
        // 这里把「用户未显式提供」的 LoadImage 节点 inputs.image 显式置空，使 graph 真相 = “未提供”，
        // 下游 getPresentMediaLoaders / removeEmptyMediaNodes 据此把它们剪掉。
        // “显式提供”= 原始字段值是 data:/http(s):// /media/ 这三类媒体引用（processMediaFields 之后
        // 已转成 ComfyUI 文件名，故必须用 processMediaFields 之前的 effectiveFieldValues 判定）。
        for (const field of config.fields || []) {
            if (!isImageField(field, workflowJson)) continue;
            const raw = effectiveFieldValues[field.id];
            const provided =
                typeof raw === "string" &&
                raw.length > 0 &&
                (raw.startsWith("data:") || /^https?:\/\//.test(raw) || raw.startsWith("/media/"));
            if (provided) continue;
            for (const id of field.node.split(",").map((x) => x.trim())) {
                const node = full[id] as WfNode | undefined;
                if (!node || node.class_type !== "LoadImage") continue;
                if (!node.inputs) node.inputs = {};
                node.inputs.image = null;
            }
        }
        // 智能路由：若尺寸源 LoadImage 缺失但用户提供了其它参考图，把尺寸链(GETImageSize 上游 scaler)
        // 改接到用户提供的图上，使 Flux2-Klein 这类工作流在任意单图下都能拼出有效图。
        // 用 graph 真相（LoadImage.inputs.image 是否非空）判定“已提供”，不再依赖 processedValues。
        const presentLoadImages = getPresentLoadImages(full);
        routeSizeImage(full, presentLoadImages);
        // 调试：打印注入后各 LoadImage 的 inputs.image，确认“已提供”判定是否准确
        console.log("[workflows:run] image presence", {
            name,
            present: [...presentLoadImages],
            loadImageInputs: Object.fromEntries(
                Object.entries(full)
                    .filter(([, n]) => (n as WfNode)?.class_type === "LoadImage")
                    .map(([id, n]) => [id, (n as WfNode)!.inputs?.image]),
            ),
        });
        const prepared = removeUiNotes(removeEmptyMediaNodes(full, config.fields, processedValues));
        // 空视频参考裁剪后，原生 H3 的 GetVideoComponents 可能残留为指向已删 LoadVideo 的悬空节点，
        // 校验前收尾清掉，避免「video 指向不存在的节点」误拦截（只清悬空视频组件链）。
        detachDanglingVideoComponents(prepared);
        const enginePromptEvidence = strictEvidence ? proveStrictGraph(prepared,config,strictEvidence) : undefined;
        // 提交前静态校验：必须用「裁剪+清理后」的最终图 prepared，不能用裁剪前的 full；
        // 否则 removeEmptyMediaNodes 第 3 步已经清掉的悬空 input 会被误判为「指向已被裁剪的节点」。
        try {
            validatePromptGraph(prepared, full);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error("[workflows:run] graph validation failed", {
                name,
                remainingNodes: Object.keys(prepared).length,
            });
            throw new Error(`工作流裁剪校验未通过：${msg}`);
        }
        console.log("[workflows:run] pruned graph", {
            name,
            remainingNodeCount: Object.keys(prepared).length,
            saveImagePresent: Object.values(prepared).some((n) => (n as WfNode)?.class_type === "SaveImage"),
        });
        // 长片分段准备可能经历异步上传，期间取消的父任务不能启动新段。
        if (parentTaskId && readTaskState(this.tasks, parentTaskId)?.status === "cancelled") throw new Error("父任务已取消");
        checkStop();
        const gatewayContinuation = engineContinuation ? {
            ...engineContinuation, loaded: latentLoaded, saved: false,
            mechanism: latentLoaded ? "latent" : resumePrev ? "video" : "source",
            ...(latentSummary ? { latent: latentSummary } : {}), ...(continuationSummary ? { video: continuationSummary } : {}),
        } : undefined;
        const taskParams:Record<string,unknown> = { ...params, ...(strictEvidence ? {executionOnly:strictEvidence,enginePromptEvidence}:{}), ...(gatewayContinuation ? { engineContinuation: gatewayContinuation } : {}), ...(executionRoute ? { executionRoute } : {}), ...(parentTaskId ? { parentTaskId } : {}), ...(requestSignature ? { workflowRequestSignature: requestSignature } : {}) };
        if(strictEvidence && enginePromptEvidence) for(const address of [...enginePromptEvidence.prompt,...(enginePromptEvidence.negativePrompt ?? [])]) {
            // Clone only the logged params; prepared remains the authoritative
            // exact outgoing graph.
            const saved = taskParams[address.nodeId] as Record<string,unknown> | undefined;
            if(saved && typeof saved[address.input]==="string") taskParams[address.nodeId]={...saved,[address.input]:cleanText(saved[address.input] as string)};
        }
        const taskInput = { workflow: "custom", fields: persistedFieldValues, prompt: promptText, resolutionSnapshot: workflowResolution(config.fields || [], prepared, requestedResolution) };
        if (existingTask && !["queued","running"].includes(readTaskState(this.tasks, existingTask.id)?.status ?? "")) throw new Error("任务已经终止，未提交生成");
        const task = existingTask
            ?? (clientTaskId
                ? this.tasks.create(clientTaskId, "workflow", taskInput, taskParams)
                : this.tasks.create("workflow", taskInput, taskParams));
        let actualTask = task;
        if (existingTask) {
            // 预置行只有最小 input/params（模型名 + 触发启动事件）；进入执行前重写为真实值。
            actualTask = this.tasks.update(task.id, { input: taskInput, params: taskParams });
        }
        pinLocalTask(this.tasks, task.id, "comfyui", url);

        // 任务列表要能看出「这条跑的是哪个工作流」：子任务原先只把名字放在 params 里，
        // tasks.model 一直为空，任务页「工作流」列整列显示「—」。
        if (name) actualTask = this.tasks.update(task.id, { model: String(name), executor: "comfyui" });
        // 预览桥节点只做展示，节点被裁剪/改号时降级为「无预览」，绝不阻断生成。
        // 本地链 convertComfyWorkflowToApi 与 removeEmptyMediaNodes 都保持节点原 id。
        const requestedPreviewNodeId = typeof config.previewNodeId === "string" ? config.previewNodeId : "";
        const configuredPreviewNodeId = requestedPreviewNodeId && Object.hasOwn(prepared, requestedPreviewNodeId) ? requestedPreviewNodeId : "";
        // 未声明预览桥的工作流：图里恰好有一个 KJ 逐帧桥时自动采用。
        // 新增 H3 视频工作流不必再手工配 previewNodeId；多于一个则不猜，防止并发串台。
        const autoFramePreviewNodeId = configuredPreviewNodeId ? "" : detectFramePreviewNodeId(prepared);
        // 没有逐帧桥时，图里恰好一个 PreviewImage 就取它的节点完成帧（source=node）。
        const autoNodePreviewNodeId = configuredPreviewNodeId || autoFramePreviewNodeId ? "" : detectNodePreviewNodeId(prepared);
        const previewNodeId = configuredPreviewNodeId || autoFramePreviewNodeId || autoNodePreviewNodeId;
        if (requestedPreviewNodeId && !configuredPreviewNodeId) {
            this.tasks.addEvent(task.id, "preview_node_missing", { requestedNodeId: requestedPreviewNodeId });
        } else if (!requestedPreviewNodeId && previewNodeId) {
            this.tasks.addEvent(task.id, "preview_node_auto", { nodeId: previewNodeId });
        }
        if (strictEvidence && enginePromptEvidence) this.tasks.addEvent(task.id,"execution_only_inputs_verified",{...strictEvidence,enginePromptEvidence});
        if (llmReport) this.tasks.addEvent(task.id, "llm_preparse", llmReport);
        if (dynamicLora) this.tasks.addEvent(task.id, "dynamic_loras", dynamicLora);
        const execution = new ComfyExecution(url, controller, target => this.bridge.cancelPromptExecution(url, target, task.id));
        this.comfyExecutions.set(task.id, execution);
        this.events?.publish({ type: "task.updated", entityId: task.id, payload: task });
        return { task: actualTask, prepared, execution, promptText, persistedFieldValues, inputRefs, projectId, nodeId, name, configTitle: config.title, outputNodes: Array.isArray(config.outputNodes) ? config.outputNodes : [], previewNodeId, parentTaskId, ...(legacyV15SlotFolder?{legacyV15SlotFolder}:{}), llmReport, routeInfo, dynamicLora, seed: actualSeed };
    }

    /**
     * 提交给 ComfyUI 并等待结果，更新任务状态与生成日志。
     * 设计为「后台执行」：调用方通常不 await（runBackground 立即返回 taskId），
     * 但 run() 会 await 它以保持同步契约（画布视频分发依赖同步结果）。
     */
    private async executeAndFinalize(ctx: {
        task: RuntimeTask;
        prepared: Record<string, unknown>;
        execution: ComfyExecution;
        promptText: string;
        persistedFieldValues: FieldValues;
        /** 本次实际上传的媒体；可预览的原件由归档键定位。 */
        inputRefs: LoggedInput[];
        projectId: string | undefined;
        nodeId: string | undefined;
        name: string | undefined;
        configTitle: string;
        /** 用户指定的输出节点；空数组表示不过滤。 */
        outputNodes: string[];
        /** 预览桥节点；空串表示本次运行不采集预览。 */
        previewNodeId: string;
        /** 画布父任务已自行写过生成日志时，内层不再重复写。 */
        parentTaskId: string | undefined;
        legacyV15SlotFolder?: string;
        /** 前置 LLM 解析报告，写进任务事件与生成日志。 */
        llmReport?: Record<string, unknown>;
        /** 全能模型路由信息：原始请求模型名 + omni 路由详情，写进生成日志。 */
        routeInfo?: { requestedModel: string; omni: Record<string, unknown> };
        /** 动态 LoRA（实验性）本次运行的落图事实。 */
        dynamicLora?: DynamicLoraReport;
        /** 本次实际落图 seed，写进 RunResult / task.result 供网关与画布日志读取。 */
        seed?: number;
    }): Promise<RunResult> {
        const { task, prepared, execution, promptText, persistedFieldValues, inputRefs, projectId, nodeId, name, configTitle, outputNodes, previewNodeId, parentTaskId, legacyV15SlotFolder, llmReport, routeInfo, dynamicLora, seed } = ctx;
        const { controller, url } = execution;
        const runStartedAt = Date.now();
        // 画布任务（image/video/audio）已经写过一条更完整的生成日志时，这里不再重复写。
        // 否则同一次生图会在日志面板出现「生图」+「工作流」两条几乎一致的记录：
        // 同一 nodeId、同一 prompt、同一产物 storageKey，只有耗时和任务 ID 不同。
        // 父日志（platform:"canvas-image"）字段更全：模型、参考图、loopInputImages、t2i/i2i。
        const skipLog = Boolean(parentTaskId);
        // 生成日志的公共字段：运行中与终态共用，终态只补结果字段，保证同一条记录从
        // running 演进到 success/failed/cancelled —— 日志页因此能看到「正在运行中」。
        const baseFields = {
            projectId: projectId || "workflow",
            nodeId,
            runtimeTaskId: task.id,
            platform: "workflow",
            workflow: name || "unknown",
            ...(task.params.executionRoute ? { model: readExecutionRoute(task.params.executionRoute)?.requestedModel } : routeInfo ? { model: routeInfo.requestedModel } : {}),
            prompt: promptText,
            references: inputRefs,
            inputCounts: inputRefs.reduce<Record<string, number>>((counts, ref) => { counts[ref.type] = (counts[ref.type] || 0) + 1; return counts; }, {}),
            startedAt: new Date(runStartedAt).toISOString(),
        };
        const baseParams: Record<string, unknown> = {
            fields: persistedFieldValues,
            inputRefVersion: 2,
            resolutionSnapshot: task.input.resolutionSnapshot,
            configTitle,
            ...(llmReport ? { llm: llmReport } : {}),
            ...(routeInfo ? { omni: routeInfo.omni } : {}),
            ...(task.params.executionRoute ? { executionRoute: readExecutionRoute(task.params.executionRoute) } : {}),
            ...(task.params.executionOnly ? {executionOnly:readExecutionOnlyEvidence(task.params.executionOnly),enginePromptEvidence:task.params.enginePromptEvidence}:{}),
            ...(dynamicLora ? { dynamicLora } : {}),
            ...(task.params.engineContinuation ? { engineContinuation: task.params.engineContinuation } : {}),
        };
        let logId: string | undefined;
        let oomRetried = false;
        let released = false;
        try {
            controller.signal.throwIfAborted();
            this.tasks.update(task.id, { status: "running", progress: 0 });
            recordWorkflowPhase(this.tasks, task.id, "preparing", { url: persistableComfyEndpoint(url), outputNodes });
            // 任务一开始就落一条 running 日志；否则日志页在运行期间根本看不到这个任务，
            // 只有跑完才突然冒出一条 success/failed（实测库里 running 记录恒为 0）。
            if (!skipLog) {
                try {
                    logId = this.db?.createGenerationLog({
                        ...baseFields,
                        status: "running",
                        durationMs: 0,
                        outputs: [],
                        params: baseParams,
                    })?.id;
                } catch (error) {
                    // 日志写失败不能拖垮生成本身，终态再补写一条完整记录。
                    console.warn(`[workflows:run] running 生成日志写入失败: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            const previewTarget = previewNodeId ? { nodeId: previewNodeId, taskIds: [task.id, parentTaskId] } : undefined;
            const runOnce = () => this.executeWorkflow(task, prepared, execution, outputNodes, name, previewTarget);
            let finalResult: Awaited<ReturnType<typeof runOnce>> & { seed?: number };
            try {
                finalResult = await runOnce();
            } catch (firstError) {
                // OOM：先 POST /free 彻底释放模型与执行缓存，再原样重跑一次。只重试一次，避免死循环。
                if (task.params.executionOnly || firstError instanceof MissingRequiredNodeError || /Prompt outputs failed validation/.test(String(firstError)) || this.bridge.hasArchiveReceipt(task.id) || !isComfyOomError(firstError) || oomRetried || controller.signal.aborted) throw firstError;
                oomRetried = true;
                const firstMessage = firstError instanceof Error ? firstError.message : String(firstError);
                this.tasks.addEvent(task.id, "oom_retry", { attempt: 1, error: firstMessage });
                try {
                    await this.bridge.releaseComfyModels(url);
                } catch (freeError) {
                    console.warn(`[workflows:run] OOM 后释放模型失败: ${freeError instanceof Error ? freeError.message : String(freeError)}`);
                }
                finalResult = await runOnce();
            }
            // seed 在 prepareRun 里已解随机哨兵，写进 RunResult → task.result → 网关/画布日志。
            if (seed !== undefined) finalResult = { ...finalResult, seed };
            // 必须在标记成功之前归一槽位：父任务一旦成功，下一段立刻按 clip_00001 取种子。
            // 归一失败不判任务失败（视频已产出），留事件并让下一段取种时给出明确报错。
            if(legacyV15SlotFolder){
                try{await normalizeH3ContinuationSlot(this.bridge.localH3DirectConfig().rootDir,legacyV15SlotFolder);}
                catch(error){this.tasks.addEvent(task.id,"latent_slot_normalize_failed",{error:error instanceof Error?error.message:String(error)});}
            }
            const continuation = task.params.engineContinuation as Record<string,unknown> | undefined;
            if (continuation?.saveRequested===true) {
                let saved=false;
                try{const direct=this.bridge.localH3DirectConfig();if(direct.ready&&this.bridge.isLocalUrl(url))saved=await verifyCompletedH3Export(direct.rootDir,task.id,continuation);}
                catch(error){
                    const message=error instanceof Error?error.message:String(error);
                    this.tasks.addEvent(task.id,"latent_slot_normalize_failed",{error:message});
                }
                this.tasks.update(task.id,{params:{engineContinuation:{...continuation,saved}}});
                baseParams.engineContinuation={...continuation,saved};
            }
            if (controller.signal.reason !== MANUAL_STOP_REASON) await this.releaseAfterRun(url);
            released = true;
            // 取消可能发生在最后一帧下载、槽位归一或 /free 期间，不能把 cancelled 覆写为成功。
            if (controller.signal.aborted || readTaskState(this.tasks, task.id)?.status === "cancelled") throw new Error("任务已取消");
            const llmMs = Number(llmReport?.ms ?? 0) || 0;
            const genMs = Date.now() - runStartedAt;
            const timing = {
                llmMs,
                generationMs: genMs,
                totalMs: llmMs + genMs,
                finishedAt: new Date().toISOString(),
            };
            if (llmReport) this.tasks.addEvent(task.id, "generation_timing", timing);
            this.tasks.update(task.id, { status: "succeeded", progress: 1, result: finalResult });
            this.events?.publish({ type: "task.completed", entityId: task.id, payload: finalResult });
            const mediaDimensions = new Map<string, {width:number; height:number}>();
            for (const m of finalResult.media) {
                try {
                    const file=m.storageKey && this.media.meta(m.storageKey);
                    if (file && file.width && file.height) mediaDimensions.set(file.storageKey,{width:file.width,height:file.height});
                } catch { /* A metrics read must never affect a completed task. */ }
            }
            const successResult = {
                status: "success" as const,
                finishedAt: timing.finishedAt,
                durationMs: timing.totalMs,
                outputs: finalResult.media.map((m) => ({
                    url: m.url,
                    storageKey: m.storageKey,
                    mimeType: m.mimeType,
                    name: m.filename,
                    ...(m.storageKey ? mediaDimensions.get(m.storageKey) : {}),
                })),
                params: { ...baseParams, timing },
            };
            try {
                if (logId) {
                    this.db?.updateGenerationLog(logId, successResult);
                } else if (!skipLog) {
                    this.db?.createGenerationLog({ ...baseFields, ...successResult });
                }
            } catch (logError) {
                // The task result and media are already committed. A log write failure
                // must never turn a successful provider call into a retryable task.
                console.warn("[workflows:run] 成功任务的生成日志写入失败", logError);
            }
            return { taskId: task.id, ...finalResult };
        } catch (error) {
            let message = error instanceof Error ? error.message : String(error);
            // OOM 重试仍失败：用 error-taxonomy 的中文 fix 覆盖写回执，原始错误留在事件里。
            if (oomRetried && isComfyOomError(error)) {
                this.tasks.addEvent(task.id, "oom_retry_exhausted", { originalError: message, fix: COMFY_OOM_FIX });
                message = COMFY_OOM_FIX;
            }
            if(this.bridge.hasArchiveReceipt(task.id)) message=`ComfyUI 已确认原任务完成，但归档失败：${message}；仅取回原产物，勿重新生成。`;
            const observed = this.tasks.get(task.id);
            const phase = observed && workflowObservation(observed)?.phase;
            if (observed && !controller.signal.aborted && observed.status === "running" &&
                ((phase === "submitting" && !(error instanceof MissingRequiredNodeError) && !isDefiniteRejection(error))
                    || (execution.promptId && error instanceof ComfyUnavailableError))) {
                // Detach first so a GET-only recovery observer can take the exact original receipt.
                this.comfyExecutions.delete(task.id);
                queueMicrotask(() => { void this.bridge.recoverWorkflowObservation(task.id); });
                throw error;
            }
            if (controller.signal.reason !== MANUAL_STOP_REASON && !released && (oomRetried || !(error instanceof MissingRequiredNodeError))) await this.releaseAfterRun(url);
            const observedState = readTaskState(this.tasks, task.id);
            // 引擎崩溃收敛（local-engines failTasksBoundToEngineCrash）已写入 engine_crashed 失败终态时，
            // 不用执行器自身的连接错误覆盖它——那条信息指明了真实死因。
            const crashReported = typeof this.tasks.get(task.id)?.error === "string" &&
                (this.tasks.get(task.id)?.error ?? "").startsWith("engine_crashed");
            if (observedState?.status !== "cancelled" && !crashReported) {
                this.tasks.update(task.id, { status: "failed", error: message, ...comfyFailurePatch(error, () => this.tasks.get(task.id)?.result) });
                this.events?.publish({ type: "task.failed", entityId: task.id, payload: { error: message } });
                this.bridge.scheduleArchiveRecovery(task.id);
            }
            const failedAt = new Date().toISOString();
            const llmMs = Number(llmReport?.ms ?? 0) || 0;
            const generationMs = Date.now() - runStartedAt;
            const failureTiming = { llmMs, generationMs, totalMs: llmMs + generationMs, finishedAt: failedAt };
            if (llmReport) this.tasks.addEvent(task.id, "generation_timing", failureTiming);
            // 取消的任务记为 cancelled（原先统一记 failed，与任务表状态不一致）。
            const finalStatus: "cancelled" | "failed" =
                readTaskState(this.tasks, task.id)?.status === "cancelled" ? "cancelled" : "failed";
            const failedResult = {
                status: finalStatus,
                finishedAt: failedAt,
                durationMs: failureTiming.totalMs,
                outputs: [],
                error: message,
                params: { ...baseParams, timing: failureTiming },
            };
            try {
                if (logId) {
                    this.db?.updateGenerationLog(logId, failedResult);
                } else if (!skipLog) {
                    this.db?.createGenerationLog({ ...baseFields, ...failedResult });
                }
            } catch (logError) {
                console.warn("[workflows:run] 失败任务的生成日志写入失败", logError);
            }
            throw error;
        } finally {
            clearWorkflowLivePreview([task.id, parentTaskId]);
            try { await execution.cancellation; }
            finally { this.comfyExecutions.delete(task.id); }
        }
    }

    /**
     * 自定义工作流连续分段：任务一结束（成功、失败或取消）就把模型与执行缓存放掉。
     * 默认关闭；开启后同一流程的第二段不再继承上一段驻留的文本编码器 + DiT，
     * 加载与采样速度与第一段一致。
     * 必须在标记终态之前完成：父任务成功后调用方会立刻提交下一段，晚一步就又会撞上残留显存。
     * 释放失败或队列里还有别的 prompt 时只跳过清理，不影响任务结果；超时上限保证 ComfyUI 无响应时仍能收尾。
     */
    private async releaseAfterRun(url: string) {
        if (!this.bridge.releaseBeforeRepeat()) return;
        try {
            const released = await comfyWorkflowSwitch.releaseIfIdle(url, AbortSignal.timeout(15_000));
            if (!released) console.log("[workflows:run] 队列非空，跳过任务结束后的模型释放", { url });
        } catch (error) {
            console.warn(`[workflows:run] 任务结束后的模型释放失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * @param parentTaskId 画布任务已自行写过生成日志时传入（如图片生成走 comfy-workflow）。
     *   内层不再重复写 platform:"workflow" 日志——同一次生图会在日志面板出现两条几乎
     *   一致的记录（同一 nodeId、同一 prompt、同一产物 storageKey），只有耗时和任务 ID 不同。
     *   父日志（platform:"canvas-image"）字段更全：模型、参考图、loopInputImages、t2i/i2i。
     */
    async run(
        workflowJson: Record<string, unknown>,
        config: WorkflowConfig,
        fieldValues: FieldValues,
        clientId: string,
        comfyUrl?: string,
        name?: string,
        clientTaskId?: string,
        // 画布生成日志关联：项目 id + 触发节点 id（为空时仍允许走，但没有日志）
        projectId?: string,
        nodeId?: string,
        parentTaskId?: string,
    ): Promise<RunResult> {
        assertStrictValues(workflowJson,config,fieldValues);
        if (isCloudRun(config)) return this.runOnRunningHub(config, fieldValues, clientTaskId, true) as Promise<RunResult>;
        const ctx = await this.prepareRun(workflowJson, config, fieldValues, clientId, comfyUrl, name, clientTaskId, projectId, nodeId, parentTaskId);
        return this.executeAndFinalize(ctx);
    }

    /**
     * 长片自动分段（只对视频改片链生效）：RemakeConditioning 单次最多吃 345 帧（14.375s），
     * 源片更长时按 17n+5 网格切段、逐段各跑一次工作流再拼接，避免静默截短成 14 秒。
     * 其它工作流、已在单段上限内、或源片不是 data URL 时返回 null，走原路径零影响。
     */
    private async planLongVideoRun(
        workflowJson: Record<string, unknown>,
        config: WorkflowConfig,
        fieldValues: FieldValues,
    ): Promise<{ plan: LongVideoPlan; sourceFieldId: string; source: string } | null> {
        if (isCloudRun(config) || !isRemakeConditioningGraph(workflowJson)) return null;
        const field = (config.fields || []).find((item) => item.type === "video");
        if (!field) return null;
        const value = fieldValues[field.id];
        if (typeof value !== "string" || !value.trim()) return null;
        const frames = await probeSourceFrames(value);
        if (!frames) return null;
        const plan = planRemakeSegments(frames);
        if (plan.segments.length < 2) return null;
        return { plan, sourceFieldId: field.id, source: value };
    }

    /** 分段生成：父任务只负责进度与终态，每段仍是一次完整工作流运行（各自留任务与日志）。 */
    private async runLongVideo(options: {
        parent: RuntimeTask;
        workflowJson: Record<string, unknown>;
        config: WorkflowConfig;
        fieldValues: FieldValues;
        clientId: string;
        comfyUrl?: string;
        name?: string;
        plan: LongVideoPlan;
    }): Promise<void> {
        const { parent, workflowJson, config, fieldValues, clientId, comfyUrl, name, plan } = options;
        const receipts: SegmentReceipt[] = [];
        const stillActive = () => {
            const state = readTaskState(this.tasks, parent.id);
            return state?.status === "queued" || state?.status === "running";
        };
        try {
            for (const segment of plan.segments) {
                const current = readTaskState(this.tasks, parent.id);
                if (!current || current.status === "cancelled") throw new Error("长片分段任务已取消");
                const childId = longVideoChildId(parent.id, segment.index);
                this.tasks.update(parent.id, {
                    status: "running",
                    progress: Math.min(0.95, 0.05 + 0.9 * (segment.index / plan.segments.length)),
                });
                const windowed = applySegmentWindow(workflowJson, segment);
                // 子任务 id 固定为 <父任务>-segN：取消时还会核对 parentTaskId，避免仅凭前缀误伤同名任务。
                const result = await this.run(windowed.workflow, config, fieldValues, clientId, comfyUrl, name, childId, undefined, undefined, parent.id);
                const receipt = segmentReceipt(childId, segment, result);
                receipts.push(receipt);
                this.tasks.addEvent(parent.id, "long_video_segment_ready", receipt);
            }
            const result = await assembleLongVideo(parent.id, plan, receipts, this.media, stillActive);
            if (!result || !stillActive()) return;
            this.tasks.update(parent.id, { status: "succeeded", progress: 1, result });
            this.tasks.addEvent(parent.id, "result", { longVideo: { segments: plan.segments.length } });
        } catch (error) {
            const latest = readTaskState(this.tasks, parent.id);
            if (latest && latest.status !== "cancelled") {
                this.tasks.update(parent.id, { status: "failed", error: error instanceof Error ? error.message : String(error), ...comfyFailurePatch(error, () => this.tasks.get(parent.id)?.result) });
            }
        }
    }

    /**
     * 后台运行：准备完成后立即返回 taskId，ComfyUI 执行在后台进行。
     * 用于 HTTP /api/workflows/:name/run——避免长连接（生图可能耗时数分钟）被中断导致
     * 前端收到 "Failed to fetch" 而后端实际已提交 ComfyUI，进而用户误以为失败重复点击、堆积任务。
     * 前端应通过 taskId 轮询任务状态获取结果。
     */
    async runBackground(
        workflowJson: Record<string, unknown>,
        config: WorkflowConfig,
        fieldValues: FieldValues,
        clientId: string,
        target?: string | ((notify?: ProvisionNotify) => Promise<string>),
        name?: string,
        clientTaskId?: string,
        projectId?: string,
        nodeId?: string,
        parentTaskId?: string,
        requestSignature?: string,
    ): Promise<{ taskId: string }> {
        // 一个 clientTaskId 对应同一次执行，包含规划、上传、云端准备期及已有终态。
        const strictEvidence=assertStrictValues(workflowJson,config,fieldValues);
        const kind = isCloudRun(config) ? "runninghub:workflow" : "workflow";
        const profile = isCloudRun(config) ? String(config.runningHubProfileId || "").trim() : "";
        if (clientTaskId) {
            const existing = this.tasks.get(clientTaskId);
            if (existing) {
                if (requestSignature && existing.params.workflowRequestSignature !== requestSignature) throw new WorkflowRequestConflict();
                if (JSON.stringify(readExecutionOnlyEvidence(existing.params.executionOnly))!==JSON.stringify(strictEvidence))
                    throw new WorkflowRequestConflict();
                if (existing.kind !== kind || (kind === "runninghub:workflow" && existing.params.runninghubProfileId !== profile)) {
                    throw new Error("clientTaskId belongs to a different task kind or profile");
                }
                return { taskId: existing.id };
            }
            const pending = this.backgroundSubmissions.get(clientTaskId);
            if (pending) {
                if (requestSignature && pending.requestSignature !== requestSignature) throw new WorkflowRequestConflict();
                if(JSON.stringify(pending.executionOnly)!==JSON.stringify(strictEvidence)) throw new WorkflowRequestConflict();
                if (pending.kind !== kind || pending.profile !== profile) throw new Error("clientTaskId belongs to a different task kind or profile");
                return pending.submission;
            }
        }
        // 在第一次 await 之前公布占位，准备失败也释放，以便修正参数后重试。
        const submission = Promise.resolve().then(async () => {
            if (isCloudRun(config)) {
                const started = await this.runOnRunningHub(config, fieldValues, clientTaskId, false, requestSignature) as { taskId: string };
                return { taskId: started.taskId };
            }
            // Source files can be UI graphs. Plan and window the executable graph,
            // not the editor's top-level nodes/links container.
            let graph = workflowJson;
            let longVideo = Array.isArray(graph.nodes) ? null : await this.planLongVideoRun(graph, config, fieldValues);
            if (longVideo && strictEvidence) throw new ExecutionOnlyError("execution_only_workflow_unverified","纯执行不自动扩大生成段，需显式拆分并授权","author_segments");
            if (longVideo && fieldValues.__engineContinuation) throw new Error("自动长片分段与显式续接暂不能混用");
            // 本地提交的引擎启动阶段事件先落一条任务行：「触发自动启动」成为任务日志第一条；
            // 未走到启动阶段的纯资源拒绝不产生任务行，保持原有无任务语义。
            const provision = typeof target === "function"
                ? this.provisionSink(clientTaskId, name, fieldValues, longVideo?.plan, requestSignature)
                : undefined;
            let comfyUrl: string;
            try {
                // Only fresh, non-cloud submissions reach this point. Pin one URL for
                // warmup, media uploads, all video segments and the actual prompt.
                if (provision) (provision.notify as ProvisionNotify).launchModel = workflowLaunchModel(graph, config.fields || [], migrateStaleFieldValues(config.fields || [], fieldValues));
                comfyUrl = (typeof target === "function" ? await target(provision?.notify) : target) ?? this.bridge.getUrl();
            } catch (error) {
                provision?.fail(error);
                throw error;
            }
            try {
                provision?.notify.signal.throwIfAborted();
                const checkStop = captureManualStopFence(this.tasks, "comfyui", comfyUrl);
                checkStop();
                if(provision?.task)this.tasks.update(provision.task.id,{params:{provisionPhase:"admitted"}});

                if (Array.isArray(graph.nodes)) {
                    const signal = provision?.notify.signal ?? AbortSignal.timeout(25_000);
                    graph = await compileLocalUiWorkflow(graph, comfyUrl, signal);
                    longVideo = await this.planLongVideoRun(graph, config, fieldValues);
                    if (longVideo && strictEvidence) throw new ExecutionOnlyError("execution_only_workflow_unverified","纯执行不自动扩大生成段，需显式拆分并授权","author_segments");
                    if (longVideo && fieldValues.__engineContinuation) throw new Error("自动长片分段与显式续接暂不能混用");
                }
                if (longVideo) {
                    const parent = provision?.task ?? this.tasks.create(clientTaskId || crypto.randomUUID(), "workflow",
                        { prompt: typeof fieldValues.prompt === "string" ? fieldValues.prompt : null, longVideo: longVideo.plan },
                        { model: name ?? "", longVideo: longVideo.plan, ...(readExecutionRoute(fieldValues.__executionRoute) ? { executionRoute: readExecutionRoute(fieldValues.__executionRoute) } : {}), ...(requestSignature ? { workflowRequestSignature: requestSignature } : {}) },
                    );
                    pinLocalTask(this.tasks, parent.id, "comfyui", comfyUrl);

                    this.tasks.update(parent.id, { model: name ?? undefined, executor: "comfyui" });
                    provision?.finish();
                    void this.runLongVideo({ parent, workflowJson: graph, config, fieldValues, clientId, comfyUrl, name, plan: longVideo.plan });
                    return { taskId: parent.id };
                }
                const ctx = await this.prepareRun(graph, config, fieldValues, clientId, comfyUrl, name, clientTaskId, projectId, nodeId, parentTaskId, requestSignature, provision?.task);
                // executeAndFinalize owns terminal state and logs; a detached caller must not rerun it.
                provision?.finish();
                void this.executeAndFinalize(ctx).catch(() => {});
                return { taskId: ctx.task.id };
            } catch (error) { provision?.fail(error); throw error; }
            finally { provision?.finish(); }
        });
        if (clientTaskId) this.backgroundSubmissions.set(clientTaskId, { kind, profile, requestSignature, executionOnly:strictEvidence, submission });
        try { return await submission; }
        finally { if (clientTaskId) this.backgroundSubmissions.delete(clientTaskId); }
    }

    /**
     * 调试模拟模式（mock）的干跑：走与真实提交同一套准备流程（字段默认值、媒体上传、参数注入、
     * 裁剪与提交前图校验），再按 ComfyUI /object_info 核对节点是否注册、必填输入与下拉值。
     * 不提交 /prompt、不进入执行；失败抛错，成功返回最终图摘要。
     */
    async dryRun(
        workflowJson: Record<string, unknown>,
        config: WorkflowConfig,
        fieldValues: FieldValues,
        clientId: string,
        comfyUrl: string | undefined,
        name: string | undefined,
        task: RuntimeTask,
    ): Promise<{ nodes: number; inputs: number; outputs: string[]; logId?: string; logParams?: Record<string, unknown> }> {
        const ctx = await this.prepareRun(workflowJson, config, fieldValues, clientId, comfyUrl, name, undefined, undefined, undefined, undefined, undefined, task);
        // 没有真实提交：不保留执行上下文，否则任务会被当成可取消/接回的并执行。
        this.comfyExecutions.delete(ctx.task.id);
        const graph = ctx.prepared as Record<string, WfNode>;
        const url = (ctx.execution.url || this.bridge.getUrl()).replace(/\/$/, "");
        const classes = [...new Set(Object.values(graph).map((node) => node?.class_type).filter((cls): cls is string => Boolean(cls)))];
        const objectInfo = new Map<string, ComfyObjectInfo | null>();
        for (const cls of classes) {
            let body: Record<string, ComfyObjectInfo>;
            try {
                const response = await fetch(`${url}/object_info/${encodeURIComponent(cls)}`, { signal: AbortSignal.timeout(20_000) });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                body = await response.json() as Record<string, ComfyObjectInfo>;
            } catch (error) {
                throw new Error(`干跑校验读取 ComfyUI 节点信息失败（${cls}）：${error instanceof Error ? error.message : String(error)}`);
            }
            objectInfo.set(cls, body?.[cls] ?? null);
        }
        // 媒体字段的值是本次刚上传/落盘的文件名，object_info 的枚举可能还没刷新，不参与下拉值比对。
        const skipCombo = new Set<string>();
        for (const field of config.fields || []) {
            if (!isMediaField(field, workflowJson)) continue;
            for (const id of field.node.split(",").map((part) => part.trim())) skipCombo.add(`${id}.${field.input}`);
        }
        const issues = comfyGraphIssues(graph, objectInfo, skipCombo);
        if (issues.length) throw new Error(`工作流干跑校验未通过：${issues.slice(0, 4).join("；")}${issues.length > 4 ? ` 等 ${issues.length} 项` : ""}`);
        const inputs = Object.values(graph).reduce((total, node) => total + Object.keys(node?.inputs ?? {}).length, 0);
        // 与真跑同口径落一条生成日志：任务详情的「生成内容」要能看到本次引用的素材和字段值。
        // （prepareRun 已经把 -1 随机器解开并把媒体引用归档成 /media/... 形式）
        let logId: string | undefined;
        let logParams: Record<string, unknown> | undefined;
        if (this.db) {
            try {
                logParams = { fields: ctx.persistedFieldValues, inputRefVersion: 2, configTitle: ctx.configTitle, mock: true,
                    ...(ctx.task.params.executionRoute ? { executionRoute: readExecutionRoute(ctx.task.params.executionRoute) } : {}),
                    ...(ctx.task.params.executionOnly ? {executionOnly:readExecutionOnlyEvidence(ctx.task.params.executionOnly),enginePromptEvidence:ctx.task.params.enginePromptEvidence}:{}) };
                logId = this.db.createGenerationLog({
                    projectId: "workflow",
                    runtimeTaskId: ctx.task.id,
                    platform: "workflow",
                    workflow: name || "unknown",
                    ...(ctx.task.params.executionRoute ? { model: readExecutionRoute(ctx.task.params.executionRoute)?.requestedModel } : {}),
                    prompt: ctx.promptText,
                    references: ctx.inputRefs,
                    inputCounts: ctx.inputRefs.reduce<Record<string, number>>((counts, ref) => { counts[ref.type] = (counts[ref.type] || 0) + 1; return counts; }, {}),
                    startedAt: new Date().toISOString(),
                    status: "running",
                    durationMs: 0,
                    outputs: [],
                    params: logParams,
                })?.id;
            } catch (error) {
                console.warn(`[workflows:dryRun] 生成日志写入失败: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return { nodes: Object.keys(graph).length, inputs, outputs: ctx.outputNodes, ...(logId ? { logId } : {}), ...(logParams ? { logParams } : {}) };
    }

    /**
     * 运行位置=cloud：工作流绑了 RunningHub 档案时整条流交给平台执行，
     * 本地 ComfyUI 完全不参与（画布那边也不再认识 comfy / RunningHub 这两个后端）。
     */
    private async runOnRunningHub(
        config: WorkflowConfig,
        fieldValues: FieldValues,
        clientTaskId: string | undefined,
        wait: boolean,
        requestSignature?: string,
    ): Promise<RunResult | { taskId: string }> {
        if (!this.runningHub) throw new Error("执行引擎没有启用 RunningHub，无法运行「运行位置=cloud」的工作流");
        const profileId = String(config.runningHubProfileId || "").trim();
        if (!profileId) throw new Error("这个工作流的运行位置是 cloud，但没有绑定 RunningHub 工作流档案：请在基本配置里选择「RunningHub 档案」");
        const { __requestedResolution: _resolution, __executionRoute: route, __route: _legacyRoute, ...providerFields } = fieldValues;
        const executionRoute = readExecutionRoute(route);
        const values = runningHubValues(providerFields);
        const task = await this.runningHub.runWorkflow(profileId, providerFields, values, {
            outputNodes: config.outputNodes ?? [],
            ...(executionRoute ? { executionRoute } : {}),
            ...(requestSignature ? { workflowRequestSignature: requestSignature } : {}),
        }, clientTaskId);
        if (!wait) return { taskId: task.id };

        const deadline = Date.now() + 30 * 60 * 1000;
        while (Date.now() < deadline) {
            const current = this.tasks.get(task.id);
            if (!current) throw new Error(`RunningHub 任务 ${task.id} 记录丢失`);
            if (current.status === "succeeded") {
                const media = Array.isArray(current.result?.media) ? (current.result.media as Array<Record<string, unknown>>) : [];
                return {
                    taskId: current.id,
                    promptId: String((current.params as Record<string, unknown>)?.remoteId ?? ""),
                    outputs: {},
                    media: media.map((item) => ({
                        url: String(item.url ?? ""),
                        ...(item.storageKey ? { storageKey: String(item.storageKey) } : {}),
                        mimeType: String(item.mimeType ?? "application/octet-stream"),
                        filename: String(item.filename ?? ""),
                    })),
                    status: { status_str: "success", completed: true },
                };
            }
            if (["failed", "cancelled"].includes(current.status)) throw new Error(current.error || `RunningHub 任务${current.status === "cancelled" ? "已取消" : "失败"}`);
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        throw new Error("RunningHub 任务超时（30 分钟）");
    }

    /** 本执行器是否正在跟踪该任务：取消必须由持有 controller/promptId 的一方下发。 */
    owns(id: string) {
        return this.comfyExecutions.has(id) || this.backgroundSubmissions.get(id)?.kind === "workflow";
    }

    detachAfterManualStop(id: string) {
        this.comfyExecutions.get(id)?.controller.abort(MANUAL_STOP_REASON);
    }

    cancel(id: string) {
        const task = this.tasks.get(id);
        if (!task || !["queued", "running"].includes(task.status)) throw new Error(`任务状态 ${task?.status || "unknown"} 不可取消`);
        cancelProvision(this.tasks, id);
        const updated = this.tasks.cancel(id);
        void this.comfyExecutions.get(id)?.cancel();
        this.events?.publish({ type: "task.updated", entityId: id, payload: updated });
        // 取消时 executeWorkflow 的等待链可能被 abort 静默打断、终态落库走不到；
        // 这里兜底把 running 生成日志收敛成 cancelled，避免日志页永久卡「运行中」。
        if (this.db) {
            const runningLog = this.db.listGenerationLogs({ runtimeTaskId: id, status: "running", limit: 1 })[0];
            if (runningLog) {
                const now = new Date().toISOString();
                this.db.updateGenerationLog(runningLog.id, {
                    status: "cancelled",
                    finishedAt: now,
                    durationMs: Date.now() - new Date(runningLog.startedAt).getTime(),
                    error: "任务已取消",
                });
            }
        }
        return updated;
    }

    private async executeWorkflow(
        task: RuntimeTask,
        workflow: Record<string, unknown>,
        execution: ComfyExecution,
        /** 用户指定的输出节点；空数组表示不过滤。 */
        outputNodes: string[] = [],
        workflowName = "custom",
        /** 预览桥节点 + 任务别名（子任务 id 与画布父任务 id 双写）。 */
        preview?: { nodeId: string; taskIds: Array<string | undefined> },
    ) {
        const previewNodeId = preview?.nodeId || "";
        const previewTaskIds = preview?.taskIds || [];
        let previewSeq = 0;
        let publishedPreviewSeq = 0;
        const { url: comfyUrl, controller } = execution;
        const previewLife = new AbortController();

        /** PreviewImage/SaveImage 的 `executed` 只给 temp 文件名，取回 bytes 再转成可直接显示的 dataUrl。 */
        const captureNodePreview = (output: unknown, promptId: string) => {
            if (!previewNodeId) return;
            const ref = previewImageRefFromOutput(output);
            if (!ref) return;
            const seq = ++previewSeq;
            void (async () => {
                try {
                    const view = `${comfyUrl}/view?filename=${encodeURIComponent(ref.filename)}&subfolder=${encodeURIComponent(ref.subfolder)}&type=${encodeURIComponent(ref.type)}`;
                    const response = await fetch(view, { signal: AbortSignal.any([controller.signal, previewLife.signal, AbortSignal.timeout(8000)]) });
                    if (!response.ok) return;
                    const mime = (response.headers.get("content-type") || "image/png").split(";")[0];
                    const bytes = Buffer.from(await response.arrayBuffer());
                    // 预览帧走 1.5s 轮询，超大图直接放弃；正式产物仍由 collectOutputMedia 归档。
                    if (!bytes.length || bytes.length > 4 * 1024 * 1024) return;
                    if (seq <= publishedPreviewSeq || previewLife.signal.aborted || controller.signal.aborted) return;
                    publishedPreviewSeq = seq;
                    publishWorkflowLivePreview(previewTaskIds, {
                        dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
                        mime,
                        nodeId: previewNodeId,
                        source: "node",
                        promptId,
                    });
                } catch { /* 预览是尽力而为，取不到不影响生成 */ }
            })();
        };

        try {
            return await observePrompt({
                taskId: task.id, execution, outputNodes, media: this.media, tasks: this.tasks,
                nodes: describeWorkflowNodes(workflow),
                recoverableWorkflow: ordinaryWorkflow(task, this.tasks),

                timeoutMs: resolveComfyTimeoutMs(process.env.COMFY_WORKFLOW_TIMEOUT_MS),
                onQueuePhase: (phase, promptId) => {
                    const old = this.tasks.get(task.id);
                    if (old && !(phase === "executing" && workflowObservation(old)?.phase === "sampling"))
                        recordWorkflowPhase(this.tasks, task.id, phase, { promptId });
                },
                onExecuting: promptId => { recordWorkflowPhase(this.tasks, task.id, "executing", { promptId }); },
                onProgress: (_normalized, value, total, promptId) => {
                    const record = recordWorkflowPhase(this.tasks, task.id, "sampling", { value, total, promptId });
                    if (record) this.events?.publish({ type: "task.updated", entityId: task.id, payload: record });
                },
                onNode: (nodeId, output, promptId) => {
                    if (previewNodeId && nodeId === previewNodeId) captureNodePreview(output, promptId);
                },
                onPreview: (message, promptId) => {
                    const frame = decodeKjPreviewMessage(message, previewNodeId, promptId);
                    if (!frame) return;
                    publishedPreviewSeq = ++previewSeq;
                    publishWorkflowLivePreview(previewTaskIds, frame);
                },
                submit: async connect => {
                    const body = await submitTrackedPrompt({
                        comfyUrl, workflow, outputNodes, switchKey: `workflow:${workflowName}`, clientId: task.id, signal: controller.signal, attempts: 1,
                        receiptTimeoutMs: 60_000,
                        ...(task.params.executionOnly ? {validatePrepared:(finalGraph:unknown)=>validateStrictSubmittedGraph(finalGraph as Record<string,unknown>,task.params.enginePromptEvidence)}:{}),
                        beforeSend: () => {
                            const endpoint=persistableComfyEndpoint(comfyUrl);
                            if(endpoint)this.tasks.addEvent(task.id,"comfy.submit_intent",{comfyUrl:endpoint});
                            recordWorkflowPhase(this.tasks, task.id, "submitting", { promptId: undefined, outputNodes });
                            connect();
                        },
                        requestError: error => workflowRequestError("提交 ComfyUI 工作流", `${comfyUrl}/prompt`, error),
                    });
                    const promptId = body.prompt_id;
                    const endpoint = persistableComfyEndpoint(comfyUrl);
                    this.tasks.addEvent(task.id, "submitted", { promptId, outputNodes, ...(endpoint ? { comfyUrl: endpoint } : {}) });
                    recordWorkflowPhase(this.tasks, task.id, "accepted", { promptId });
                    const rejected = rejectedOutputDiagnostic(body.node_errors, outputNodes);
                    if (body.node_errors && Object.keys(body.node_errors as object).length) this.tasks.addEvent(task.id, "comfy.validation_nodes", { promptId, diagnostic: rejected || "仅非目标分支被忽略" });
                    if (rejected) {
                        // Retain the accepted ID. Other branches may still be
                        // executing; never globally interrupt a shared runner.
                        execution.promptId = promptId;
                        throw new Error(rejected);
                    }
                    return promptId;
                },
            });
        } finally {
            previewLife.abort();
        }
    }
}
