import { registerProvision, cancelProvision } from "./provision-admission.js";
import { readResolution, type RecordedResolution } from "../workflows/recorded-resolution.js";
import { captureManualStopFence, pinLocalTask } from "./manual-stop-fence.js";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { MediaStore, RuntimeTask, TaskStore } from "../contracts.js";
import { mediaToolPath } from "./media-tools.js";
import { calibrateTelaContinuationVideo } from "./tela-video-color-calibration.js";

import { retainRunInput, type LoggedInput } from "../workflows/input-references.js";
import { safeSettings } from "./generation-settings.js";
import { telaRefOptions, telaRequestParameters, type TelaRefOptions } from "./tela-request-parameters.js";
import { isTelaSize, normalizeTelaKnots, telaSamplerChoices, type TelaFrame } from "./tela-options.js";
import { resolveTelaSchedule } from "./tela-schedule.js";
import { sharedLogger } from "../logger.js";
import { readExecutionRoute, type ExecutionRoute } from "./execution-route.js";
import { executionOnlyRequested, ExecutionOnlyError, strictTelaEvidence, type ExecutionOnlyEvidence } from "../workflows/execution-only.js";

const telaLog = () => sharedLogger("tela");

import { TELA_DATA as DATA, telaMediaInput, withTelaRefImageSize, type TelaPart } from "./tela-media.js";

import {advance, LateQueue, nativeCancelled, observationPolicy, statusReadTimeout, type ReceiptWatch, type LateWatch, type TelaJob, type TelaObservationPolicy} from "./tela-observation.js";

export const TELA_H3_MODEL = "tela-h3";
/** AIwood MAGI-2 Tela 服务的默认模型 id（与 H3 分开的第二套 Tela 端点）。 */
export const TELA_MAGI_MODEL = "tela-magi2";
/** Tela 家族：决定默认尺寸/帧率/采样参数校验，不影响 TelaH3 类本身。 */
export type TelaFamily = "h3" | "magi2";
export const TELA_TASK_KIND = "tela:video";
/** Tela rejects any `model` containing path separators or traversal with HTTP 400;
 * ComfyUI workflows may still store prefixed names such as `H3\\xxx.safetensors`.
 * Strip directories at the single boundary that builds Tela wire requests. */
export function bareTelaCheckpoint(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const bare = value.trim().split(/[\\/]/).pop();
    return bare && bare !== "." && bare !== ".." ? bare : undefined;
}
/** Match the public Tela serve preview grammar, excluding paths/URLs. No option
 * means inherit the server's configuration (off by default); never enable it
 * on behalf of an ordinary generation request. */
export function normalizeTelaPreview(value: unknown): boolean | string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
        const [base, modifier, ...extra] = value.trim().toLowerCase().split(":");
        const mode = ["true", "1"].includes(base) ? "on" : ["false", "0", "none"].includes(base) ? "off" : base;
        if (["auto", "on", "off", "linear", "vae"].includes(mode) && !extra.length) {
            if (modifier === undefined) return mode === "on" ? true : mode === "off" ? false : mode;
            if (["auto", "on", "vae"].includes(mode) && /^fps=(?:full|auto|(?:\d+(?:\.\d+)?|\.\d+))$/.test(modifier)) {
                const fps = modifier.slice(4);
                if (fps === "full" || fps === "auto" || (Number(fps) > 0 && Number(fps) <= 24)) return mode + ":" + modifier;
            }
        }
    }
    throw new Error("preview 必须为布尔值或 auto/on/off/linear/vae（auto/on/vae 可附加 :fps=(0,24]、full 或 auto）");
}

export function telaPreviewEnabled(task: RuntimeTask) {
    if (task.kind !== TELA_TASK_KIND || (task.status !== "queued" && task.status !== "running")) return false;
    try {
        const mode = normalizeTelaPreview(task.params.preview);
        if (mode !== undefined) return Boolean(mode);
        // Inherited Tela startup settings may already generate previews. When
        // a verified job reports a frame sequence, expose its existing frames
        // without requesting any additional computation.
        const watch = task.result?.telaReceiptWatch as ReceiptWatch | undefined;
        return Boolean(watch?.stage === "in_progress" && Number.isSafeInteger(watch.preview) && watch.preview >= 0);
    } catch { return false; } // Do not forward invalid legacy database values.
}
export function telaH3Input(body: Record<string, unknown>, uploads: Array<{ field: string; sourceField?: string; mimeType: string; data: Buffer }>, frameSlots: TelaFrame[] = [], parts?: TelaPart[], boundMedia?: ReturnType<typeof telaMediaInput>) {
    return telaInput(body, uploads, frameSlots, parts, boundMedia, "h3");
}
export function telaInput(body: Record<string, unknown>, uploads: Array<{ field: string; sourceField?: string; mimeType: string; data: Buffer }>, frameSlots: TelaFrame[] = [], parts?: TelaPart[], boundMedia?: ReturnType<typeof telaMediaInput>, family: TelaFamily = "h3") {
    if (body.shots !== undefined && body.shots !== null) {
        throw new Error("Media2API 暂不支持 Tela 原生多镜头参数 shots；本次未提交生成");
    }
    const executionOnly=executionOnlyRequested(body.executionOnly);
    const authored = typeof body.prompt === "string" ? body.prompt : "";
    const prompt = executionOnly ? authored : authored.trim();
    if (!prompt.trim()) {
        if (executionOnly) throw new ExecutionOnlyError("execution_only_prompt_missing","缺少已创作提示词","author_prompt",{},422);
        throw new Error(family === "magi2" ? "Tela MAGI-2 需要提示词" : "Tela H3 需要提示词");
    }
    const width = body.width, height = body.height;
    if ((width === undefined) !== (height === undefined)) throw new Error("width 和 height 必须同时指定");
    const dimensions = width === undefined ? undefined : `${width}x${height}`;
    if (dimensions && body.size !== undefined && body.size !== dimensions) throw new Error("size 与 width/height 不一致");
    const size = body.size ?? dimensions ?? (family === "magi2" ? "608x352" : "1280x704");
    if (typeof size !== "string" || !/^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(size)) throw new Error("size 必须是 宽x高");
    if (family === "magi2") {
        const [w, h] = size.split("x").map(Number);
        if (w > 4096 || h > 4096) throw new Error("Tela MAGI-2 尺寸超出支持范围（最大 4096）");
    } else if (!isTelaSize(size)) throw new Error("Tela H3 宽高必须是 32 的倍数");
    if (family === "h3") {
        if (body.fps !== undefined && Number(body.fps) !== 24) throw new Error("Tela H3 仅支持 24 fps");
    }
    const out: Record<string, unknown> = { prompt, size };
    const preview = normalizeTelaPreview(body.preview);
    if (preview !== undefined) out.preview = preview;
    if (family === "magi2" && body.fps !== undefined) {
        const n = typeof body.fps === "string" && body.fps.trim() ? Number(body.fps) : body.fps;
        if (typeof n !== "number" || !Number.isFinite(n) || n < 1 || n > 120) throw new Error("fps 超出支持范围（1–120）");
        out.fps = n;
    }
    const number = (k: string, min: number, max: number, int = true) => {
        const val = body[k];
        if (val === undefined) return;
        const n = typeof val === "string" && val.trim() ? Number(val) : val;
        if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) throw new Error(`${k} 超出支持范围`);
        out[k] = n;
    };
    number("seconds", 0.01, 120, false);
    number("frames", 5, 1024);
    number("seed", -1, 0xffffffff);
    number("steps", 1, 100);
    number("cfg", 0, 3.4028234663852886e38, false);
    if (body.sampler !== undefined) {
        if (!telaSamplerChoices(family).some(name => name === body.sampler)) throw new Error(`不支持的 Tela ${family === "magi2" ? "MAGI-2" : "H3"} 采样器；可选：${telaSamplerChoices(family).join(", ")}`);
        out.sampler = body.sampler;
    }
    if (body.knots !== undefined) {
        if (body.steps !== undefined) throw new Error("steps 和 knots 只能指定一项");
        const knots = normalizeTelaKnots(body.knots);
        if (!knots) throw new Error("knots 必须是从 1 严格递减到 0 的 Sigma 序列（最多 100 步）");
        out.knots = knots;
    }
    if (out.seconds !== undefined && out.frames !== undefined) throw new Error("seconds 和 frames 只能指定一项");
    if (out.seconds === undefined && out.frames === undefined) out.seconds = family === "magi2" ? 1 : 6;
    if (body.audio !== undefined) {
        if (!["generate", "forced", "none"].includes(String(body.audio))) throw new Error("audio 模式无效");
        out.audio = body.audio;
    }
    const negativeKeys = ["negative_prompt", "prompt_neg", "prompt-neg"] as const;
    const negatives = negativeKeys.flatMap(key => {
        const value = body[key];
        if (value === undefined) return [];
        if (typeof value !== "string") throw new Error(`${key} 必须是文本`);
        return [executionOnly ? value : value.trim()];
    });
    if (new Set(negatives).size > 1) throw new Error("负面提示词的多个参数值不一致");
    // Always emit the same key, regardless of which public spelling the caller used.
    if (negatives[0] || executionOnly && negatives.length) out["prompt-neg"] = negatives[0];
    return Object.assign(out, withTelaRefImageSize(boundMedia ?? telaMediaInput(body, uploads, frameSlots, parts), body.ref_image_size));
}

/** Snapshot the final bridge inputs, including anchors consumed from ordered refs. */
type TelaLoggedInput = LoggedInput & { options?: TelaRefOptions };
function snapshotTelaInputs(input: Record<string, unknown>, media: MediaStore): TelaLoggedInput[] {
    const result: TelaLoggedInput[] = [];
    const add = (raw: unknown, fieldId: string, type: LoggedInput["type"], name: string, descriptor?: unknown) => {
        const match = typeof raw === "string" ? DATA.exec(raw) : null;
        if (!match || typeof raw !== "string") return;
        let storageKey: string | undefined;
        try { storageKey = retainRunInput(media, raw, Buffer.from(match[2], "base64"), match[1], type); }
        catch { /* A preview archive failure must not break the provider submission. */ }
        const options = telaRefOptions(descriptor);
        result.push({ fieldId, type, name, ...(storageKey ? { storageKey } : {}), ...(options ? { options } : {}) });
    };
    for (const [key, type, name] of [["refs", "image", "参考图"], ["videos", "video", "参考视频"], ["audios", "audio", "参考音频"]] as const) {
        const entries = input[key];
        if (!Array.isArray(entries)) continue;
        entries.forEach((entry, index) => add(typeof entry === "string" ? entry : entry?.data, `${key}:${index + 1}`, type, `${name} ${index + 1}`, entry));
    }
    add(input["first-frame"], "first-frame", "image", "首帧");
    add(input["last-frame"], "last-frame", "image", "尾帧");
    return result;
}

/** Read only this task's archived reference descriptors. Never expose inline payloads or file paths. */
export function readTelaInputSnapshot(value: unknown, media: MediaStore): TelaLoggedInput[] | undefined {
    if (!Array.isArray(value)) return;
    return value.flatMap(ref => {
        if (!ref || typeof ref.fieldId !== "string") return [];
        const match = /^(refs|videos|audios):([1-9]\d*)$/.exec(ref.fieldId);
        const labels = { refs: ["image", "参考图"], videos: ["video", "参考视频"], audios: ["audio", "参考音频"] } as const;
        const slot = match ? labels[match[1] as keyof typeof labels] : undefined;
        const type = slot?.[0] ?? "image";
        const name = slot && match ? `${slot[1]} ${match[2]}` : ref.fieldId === "first-frame" ? "首帧" : ref.fieldId === "last-frame" ? "尾帧" : undefined;
        if (!name || ref.type !== type) return [];
        const key = typeof ref.storageKey === "string" && /^input:workflow-[a-f0-9]{64}-[a-z0-9_]+$/.test(ref.storageKey) ? ref.storageKey : undefined;
        const options = telaRefOptions(ref.options);
        return [{ fieldId: ref.fieldId, type, name, ...(options ? { options } : {}), ...(key && media.meta(key)?.mimeType.startsWith(type + "/") ? { storageKey: key } : {}) }];
    });
}

export type TelaOptions = {
    url: string; model?: string; key?: string; family?: TelaFamily; observation?: Partial<TelaObservationPolicy>;
    /** 可选：执行前确保服务在线（本机端点按需启动）。仅由网关在受管本机 MAGI-2 时注入。 */
    ensureService?: (signal?: AbortSignal) => Promise<void>;
    /** 是否允许网关按需拉起本机服务（由 createEngine 转成 ensureService）。 */
    autostart?: boolean;
};
type RemoteState = TelaJob & {
    /** 运行中任务的可读进度：已用秒数、帧数与实际加载的模型。旧适配器可能不返回。 */
    elapsed_s?: number; frames?: number; model?: string;
};


// Node fetch can fail before headers, or while reading an accepted response body.
function interruptedRead(error: unknown) {
    return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"
        || error instanceof TypeError && (error.message === "fetch failed" || error.message === "terminated"));
}

function temporaryReadStatus(status: number) {
    return status === 408 || status === 429 || status >= 500;
}

export type TelaCancellation = {
    provider: "tela"; state: "awaiting_receipt" | "awaiting_state" | "sending" | "confirmed" | "running_not_interruptible" | "already_terminal" | "unconfirmed";
    message: string; taskId?: string; mechanism?: "native_delete" | "managed_process_exit";
};

export type ManagedTelaStop = "exited" | "busy" | "identity" | "unknown" | "exit_timeout";
type ManagedTela = { identity?(instance:string):"same"|"recovered"|"gone"; capture(): string | undefined; stop(id: string, remote: string, instance: string, signal: AbortSignal): Promise<ManagedTelaStop> };
/** 将 Tela 0.6.1 的确定性环境故障转换成可操作诊断，避免外层重复提交。 */
export function describeTelaFailure(reason: string | undefined): string {
    const detail = reason?.slice(0, 600) || "未返回原因";
    if (/cannot upgrade shared ledger gate/i.test(detail)) return `Tela 生成失败：${detail}（确定性环境故障：Tela 0.6.1 共享准入闸门在本机不可用，已验证 0.5.26 可正常生成；请勿重复重试，改用已验证版本或检查 ProgramFiles/NVML 环境）`;
    return `Tela 生成失败：${detail}`;
}

export class TelaH3 {
    /** 本实例服务哪个 Tela 家族：H3 与 MAGI-2 由两个独立进程/端口提供。 */
    readonly family: TelaFamily;
    private managed?: ManagedTela;
    private readonly policy:TelaObservationPolicy;
    private readonly late=new LateQueue(id=>this.checkLate(id));
    private readonly archiveChecks=new Set<string>();
    private privateKey?: string;
    private readonly forceGrants = new Set<string>();
    private readonly nextForce = new Map<string,number>();
    bindManaged(hooks:ManagedTela) { this.managed=hooks; }
    managedKey(key:string|undefined) { this.privateKey=key; }
    hasConfiguredKey() { return !!this.options.key; }
    private readonly active = new Map<string, AbortController>();
    private readonly cancelling = new Map<string, Promise<RuntimeTask>>();
    private readonly previewSteps = new Map<string, number>();
    private readonly shutdown = new AbortController();
    private readonly base: string;
    constructor(private readonly options: TelaOptions, private readonly tasks: TaskStore, private readonly media: MediaStore,
        private readonly publish: (task: RuntimeTask) => void, pollMs?: number, overrides:Partial<TelaObservationPolicy> = {}) {
        this.policy=observationPolicy({...options.observation,...(pollMs?{pollMs}:{}),...overrides});
        this.family=options.family==="magi2"?"magi2":"h3";
        const url = new URL(options.url);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new Error("Tela H3 地址必须是没有凭据或查询参数的 HTTP(S) 地址");
        }
        this.base = url.href.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1/videos";
    }

    // Probes and generation must always refer to the same immutable dispatch endpoint.
    serviceUrl() { return this.base.slice(0, -"/v1/videos".length); }

    /** The same configured credential is used for read-only health probes at this exact listener. */
    healthHeaders(base: string): HeadersInit | undefined {
        const configured = new URL(this.serviceUrl());
        const observed = new URL(base);
        const same = configured.origin === observed.origin && configured.pathname.replace(/\/$/, "") === observed.pathname.replace(/\/$/, "");
        const key=this.privateKey ?? this.options.key;
        return same && key ? {authorization:`Bearer ${key}`} : undefined;
    }

    /** /v1/models 原始行；失败抛错，调用方按需决定是否降级。 */
    private async modelRows(): Promise<Array<Record<string, any>>> {
        const response = await this.request(this.base.replace(/\/videos$/, "/models"), { signal: AbortSignal.timeout(10000) });
        if (!response.ok) throw new Error(`Tela 模型目录返回 HTTP ${response.status}`);
        const body = await response.json() as { data?: unknown };
        if (!Array.isArray(body.data)) throw new Error("Tela 模型目录格式无效");
        return body.data as Array<Record<string, any>>;
    }

    async videoCatalog(): Promise<{ data: string[]; loras: string[] }> {
        // One authenticated snapshot, rather than two requests which can race
        // an on-demand engine handoff or discard a successful checkpoint list.
        const rows = (await this.modelRows()).filter(row => row && typeof row === "object");
        const data = [...new Set<string>(rows.flatMap(row => row?.capabilities?.video === true && row.upscaler !== true
            && typeof row.id === "string" && row.id.trim() ? [row.id] : []))].sort();
        // 优先 capabilities.lora，其次非视频、非超分器的 .safetensors 行。
        const loraRows = rows.filter(row => row?.capabilities?.lora === true);
        const picked = loraRows.length
            ? loraRows
            : rows.filter(row => typeof row.id === "string" && /\.safetensors$/i.test(row.id)
                && row.capabilities?.video !== true && row.upscaler !== true);
        const loras = [...new Set<string>(picked.flatMap(row => typeof row.id === "string" && row.id.trim() ? [row.id] : []))].sort();
        return { data, loras };
    }

    async videoCheckpoints(): Promise<string[]> {
        return (await this.videoCatalog()).data;
    }

    async videoLoras(): Promise<string[]> {
        return (await this.videoCatalog()).loras;
    }

    effectiveCheckpoint(override?: string) { return bareTelaCheckpoint(override ?? this.options.model); }

    /** Lazy provision row: the first engine-preparation event creates the task row so
     * the run is visible while waiting, while pure resource refusals create none.
     * Mirrors WorkflowExecutor.provisionSink. */
    provisionSink(input: Record<string, unknown>, model = TELA_H3_MODEL, checkpoint?: string, clientTaskId?: string, requested?: RecordedResolution, route?: ExecutionRoute, strictEvidence?: ExecutionOnlyEvidence, llmReport?: Record<string, unknown>) {
        const chosenCheckpoint = this.effectiveCheckpoint(checkpoint);
        const continuationSummary = input.__canvasVideoContinuation;
        const providerInput = { ...input };
        delete providerInput.__canvasVideoContinuation;
        const submitted: Record<string,unknown> = { ...providerInput, ...(chosenCheckpoint ? { model: chosenCheckpoint } : {}) };
        if (strictEvidence) {
            const actual=strictTelaEvidence(String(submitted.prompt ?? ""),typeof submitted["prompt-neg"]==="string" ? submitted["prompt-neg"]:undefined,strictEvidence.requestSha256);
            if (JSON.stringify(actual)!==JSON.stringify(strictEvidence)) throw new ExecutionOnlyError(
                "execution_only_receipt_conflict","Tela 最终请求与创作原文摘要不同","review_original_task");
        }
        // Store the effective bridge request, without inline media or provider credentials.
        const { size, seconds, prompt, frames, seed, steps, cfg, sampler, knots, audio, options, refs, videos, audios } = providerInput;
        const schedule = resolveTelaSchedule(providerInput);
        const settings = safeSettings({
            prompt, negative_prompt: input["prompt-neg"], size,
            ...(typeof size === "string" && /^\d+x\d+$/.test(size) ? {
                width: Number(size.split("x")[0]), height: Number(size.split("x")[1]),
            } : {}),
            seconds: seconds === undefined ? undefined : String(seconds),
            frames, fps: typeof input.fps === "number" ? input.fps : 24, seed, steps: schedule?.steps ?? steps, cfg, sampler, knots, audio_mode: audio, checkpoint: chosenCheckpoint,
            loras: Array.isArray(options) ? options.filter(value => typeof value === "string" && value.startsWith("lora=")) : undefined,
            reference_count: Array.isArray(refs) ? refs.length : 0,
            video_reference_count: Array.isArray(videos) ? videos.length : 0,
            audio_reference_count: Array.isArray(audios) ? audios.length : 0,
            first_frame: Boolean(input["first-frame"]), last_frame: Boolean(input["last-frame"]),
        });
        const { prompt: safePrompt, ...params } = settings;
        params.provisionPhase="waiting";
        // 两个 Tela 实例共享同一张任务表；重启恢复时按家族认领自己的未完成任务。
        if (this.family !== "h3") params.telaFamily = this.family;
        if (continuationSummary && typeof continuationSummary === "object") params.telaVideoContinuation = continuationSummary;
        const executionRoute = readExecutionRoute(route);
        if (executionRoute) params.executionRoute = executionRoute;
        if (strictEvidence) params.executionOnly=strictEvidence;
        if (typeof input.preview === "boolean" || typeof input.preview === "string") params.preview = input.preview;
        const taskInput = {
            ...(typeof safePrompt === "string" ? { prompt: safePrompt } : {}),
            submittedReferences: snapshotTelaInputs(submitted, this.media),
            requestParameters: telaRequestParameters(submitted),
            resolutionSnapshot: readResolution({ ...requested, submittedSize: size }),
        };
        let row: RuntimeTask | undefined, pinned = false;
        const controller = new AbortController();
        let finish = () => {};
        const ensure = () => {
            if (row) { row = this.tasks.get(row.id) ?? row; return row; }
            captureManualStopFence(this.tasks, "tela", this.serviceUrl());
            row = clientTaskId ? this.tasks.create(clientTaskId, TELA_TASK_KIND, taskInput, params)
                : this.tasks.create(TELA_TASK_KIND, taskInput, params);
            if (llmReport) this.tasks.addEvent(row.id, "llm_preparse", llmReport);
            finish = registerProvision(this.tasks, row.id, controller);
            return row;
        };
        const annotate = (current: RuntimeTask) => {
            // 模型与执行器身份优先落库：交接等待期 capture() 会因原进程仍在退出而拒绝，
            // 不能因此丢掉模型名，也不能提前把 pinned 置真导致后续无法补绑实例。
            this.update(current.id, { model, executor: "tela" });
            if (pinned) return;
            pinLocalTask(this.tasks, current.id, "tela", this.serviceUrl(), this.managed?.capture());
            pinned = true;
        };
        const currentRow = () => (row ? this.tasks.get(row.id) ?? row : undefined);
        return {
            get task() { return currentRow(); },
            notify: Object.assign((event: string, detail?: Record<string, unknown>) => {
                try {
                    if (controller.signal.aborted) return;
                    const current = ensure();
                    this.tasks.addEvent(current.id, event, detail ?? {});
                    annotate(current);
                } catch { /* 日志失败不阻断启动 */ }
            }, { signal: controller.signal }),
            fail: (error: unknown) => {
                finish();
                if (!row) return;
                const message = error instanceof Error ? error.message : String(error);
                if (this.tasks.getState?.(row.id)?.status === "queued") {
                    try { annotate(row); } catch { /* 绑定未完成时模型字段也已写入 */ }
                    this.update(row.id, { status: "failed", error: message });
                }
            },
            submit: () => {
                controller.signal.throwIfAborted();
                const current = ensure();
                if (current.status !== "queued") { finish(); throw new Error("任务已终止，未提交生成"); }
                try { annotate(current); this.tasks.update(current.id,{params:{provisionPhase:"admitted"}}); } finally { finish(); }
                this.submit(current.id, submitted);
                return currentRow() ?? current;
            },
        };
    }
    run(input: Record<string, unknown>, model = this.family === "magi2" ? TELA_MAGI_MODEL : TELA_H3_MODEL, checkpoint?: string, clientTaskId?: string, requested?: RecordedResolution) {
        return this.provisionSink(input, model, checkpoint, clientTaskId, requested).submit();
    }
    /** Start observing and posting an already provisioned task after engine preparation. */
    submit(id: string, input?: Record<string, unknown>) {
        this.start(id, input);
    }

    private receipt(id: string) {
        const events = this.tasks.events(id);
        const submitted = events.findLast(x => x.type === "submitted" && x.payload.provider === "tela");
        if (!submitted) return;
        const { origin, taskId } = submitted.payload;
        if (origin !== this.base) throw new Error("Tela 服务地址已变更，请恢复原地址后查询旧任务");
        if (typeof taskId !== "string") return;
        const outputReady = events.some(x => x.id > submitted.id && x.type === "tela.output_ready"
            && x.payload.taskId === taskId && x.payload.origin === origin);
        return { taskId, outputReady, acceptedAt:Date.parse(submitted.createdAt), created:submitted.payload.remoteCreated, instanceId: typeof submitted.payload.managedInstanceId === "string" ? submitted.payload.managedInstanceId : undefined };
    }

    async livePreview(task: RuntimeTask) {
        if (!telaPreviewEnabled(task) || this.shutdown.signal.aborted) return null;
        // Only the receipt saved by our submission may select the provider and job.
        const receipt = this.receipt(task.id);
        if (!receipt || receipt.outputReady || !await this.original(receipt.instanceId,this.endpoint(receipt.taskId),this.shutdown.signal).catch(()=>false)) return null;
        const response = await this.request(this.endpoint(receipt.taskId) + "/preview", {
            signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(4000)]),
        });
        const maxBytes = 8 * 1024 * 1024;
        if (response.status === 404) {
            await response.body?.cancel().catch(() => {});
            return null;
        }
        if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/png"
            || Number(response.headers.get("content-length")) > maxBytes || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw new Error("Tela 预览响应格式无效");
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                size += chunk.value.byteLength;
                if (size > maxBytes) throw new Error("Tela 预览帧超出大小限制");
                chunks.push(chunk.value);
            }
        } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
        }
        const bytes = Buffer.concat(chunks, size);
        if (size < 24 || !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
            || bytes.toString("ascii", 12, 16) !== "IHDR") throw new Error("Tela 预览不是有效的 PNG");
        const current = this.tasks.getState?.(task.id) ?? this.tasks.get(task.id);
        if (!current || (current.status !== "queued" && current.status !== "running")) return null;
        const headers: Record<string, string> = {};
        for (const key of ["x-tela-preview-step", "x-tela-preview-steps", "x-tela-preview-seq"]) {
            const value = response.headers.get(key);
            if (value && /^\d{1,12}$/.test(value)) headers[key] = value;
        }
        // 预览头带着当前采样步数：顺手写一条执行记录，运行中能看到第几步；跨 5 步或收尾步才记，避免刷屏。
        const step = Number(headers["x-tela-preview-step"]);
        const steps = Number(headers["x-tela-preview-steps"]);
        if (Number.isFinite(step) && Number.isFinite(steps) && steps > 0) {
            const last = this.previewSteps.get(task.id) ?? -1;
            if (step > last && (last < 0 || step - last >= 5 || step === steps)) {
                this.previewSteps.set(task.id, step);
                this.tasks.addEvent(task.id, "tela.preview_step", { step, steps });
                telaLog().info(`Tela 采样第 ${step}/${steps} 步`);
            }
        }
        return { bytes, mime: "image/png", headers };
    }

    recover() {
        for (const status of ["queued", "running"] as const) {
            // Gather first: changing status while paging would skip rows.
            const ids: string[] = [];
            for (let offset = 0;; offset += 100) {
                const page = this.tasks.listSummaries({ kind: TELA_TASK_KIND, status, limit: 100, offset });
                ids.push(...page.map(x => x.id));
                if (page.length < 100) break;
            }
            for (const id of ids) {
                const task = this.tasks.get(id);
                const family = task?.params?.telaFamily === "magi2" ? "magi2" : "h3";
                if (family === this.family) this.start(id);
            }
        }
        // Former releases saved hour-long local timeouts as ordinary failures. Only
        // retry originally receipted observations, never actual generation failures.
        for(let offset=0;;offset+=100){
            const page=this.tasks.listSummaries({kind:TELA_TASK_KIND,status:"failed",limit:100,offset});
            for(const task of page) {
                const prior=task.result?.telaRecovery as LateWatch|undefined;
                if(prior){if(typeof prior.nextAt==="number")this.late.add(task.id,prior.nextAt);continue;}
                try {
                    const receipt=this.receipt(task.id);
                    // Former versions classified an archive/download failure as a
                    // generation failure even after recording exact completion.
                    if(receipt?.outputReady) {
                        this.retire(task.id,receipt.taskId,"原成片尚未完成归档",true,false,true);
                    } else if(receipt && (task.result?.telaObservationArchived===true || /^Tela 等待超时；原任务 /.test(task.error??""))) {
                        this.retire(task.id,receipt.taskId,"旧版等待已结束",true);
                    }
                } catch {/* changed origin: never send the old ID to another endpoint */}
            }
            if(page.length<100)break;
        }
    }

    /** A cancellation request is durable before network I/O. Keep the runtime job live
     * until the provider confirms cancellation or the original job otherwise ends. */
    private readonly cancelCache = new Map<string, TelaCancellation | undefined>();

    cancellation(id: string): TelaCancellation | undefined {
        if (this.cancelCache.has(id)) return this.cancelCache.get(id);
        const e = this.tasks.events(id).findLast(row => row.type === "tela.cancel");
        const value = e?.payload as TelaCancellation | undefined;
        if (this.active.has(id)) this.cancelCache.set(id, value);
        return value;
    }

    private cancelState(id: string, state: TelaCancellation["state"], message: string, taskId?: string, mechanism?: TelaCancellation["mechanism"]) {
        const previous = this.cancellation(id);
        if (previous?.state !== state || previous.taskId !== taskId || previous.message !== message || previous.mechanism !== mechanism) {
            const value: TelaCancellation = { provider: "tela", state, message, ...(taskId ? { taskId } : {}), ...(mechanism ? {mechanism} : {}) };
            this.tasks.addEvent(id, "tela.cancel", { ...value });
            if (this.active.has(id)) this.cancelCache.set(id, value);
        }
        return this.tasks.get(id)!;
    }

    cancel(task: RuntimeTask, allowManagedExit = false): Promise<RuntimeTask> {
        if (!["queued", "running"].includes(task.status) || this.shutdown.signal.aborted) return Promise.resolve(task);
        if (cancelProvision(this.tasks, task.id)) {
            this.tasks.addEvent(task.id, "cancelled_before_submission", { driver: "tela" });
            const cancelled = this.tasks.cancel(task.id);
            this.publish(cancelled);
            return Promise.resolve(cancelled);
        }
        if (allowManagedExit) this.forceGrants.add(task.id);
        const underway = this.cancelling.get(task.id);
        if (underway) return underway;
        if (!this.cancellation(task.id)) this.cancelState(task.id, "awaiting_receipt", "取消意图已保存；收到原 Tela 任务编号后会自动发送。");
        const attempt = this.cancelOnce(task).finally(() => { this.cancelling.delete(task.id); });
        this.cancelling.set(task.id, attempt);
        return attempt;
    }

    private async cancelOnce(task: RuntimeTask) {
        const signal = this.shutdown.signal;
        const current = () => signal.aborted ? task : this.tasks.get(task.id) ?? task;
        let remote: string | undefined, instance:string|undefined, created:unknown;
        try {
            const receipt = this.receipt(task.id);
            if (receipt?.outputReady) return this.cancelState(task.id, "already_terminal", "原任务已出片，不删除成片。", receipt.taskId);
            remote = receipt?.taskId; instance=receipt?.instanceId; created=receipt?.created;
        } catch { return this.cancelState(task.id, "unconfirmed", "原 Tela 地址已变更，未向其他地址发送取消。"); }
        if (!remote) return current(); // The submission observer delivers the intent when the real ID arrives.
        const endpoint = this.endpoint(remote);
        if(!await this.original(instance,endpoint,signal).catch(()=>false)) return this.cancelState(task.id,"awaiting_state","无法核实原 Tela 实例，未向其他进程发送取消。",remote);
        const state = await this.request(endpoint, { signal:this.bounded(signal) }).then(res => this.state(res, "查询")).catch(() => null);
        if (signal.aborted || !["queued", "running"].includes(current().status)) return current();
        if (!state || (state.id !== undefined && state.id !== remote) || (created!==undefined && created!==state.created_at) || (instance && this.managed?.identity?.(instance)==="gone"))
            return this.cancelState(task.id, "awaiting_state", "尚不能核实原 Tela 任务的状态；保留取消意图。", remote);
        if (state.status === "in_progress" && state.id !== remote)
            return this.cancelState(task.id, "awaiting_state", "Tela 未返回原运行任务的编号，未发送取消。", remote);
        if (nativeCancelled(state)) {
            this.cancelState(task.id, "confirmed", "原 Tela 任务已确认取消。", remote);
            const stopped = this.tasks.cancel(task.id); this.active.get(task.id)?.abort(); this.publish(stopped); return stopped;
        }
        if (state.status !== "queued" && state.status !== "in_progress") return this.cancelState(task.id,
            ["completed","failed"].includes(state.status ?? "") ? "already_terminal" : "unconfirmed",
            "原任务已结束或状态无法核实，未删除任务或成片。", remote);
        this.cancelState(task.id, "sending", "正在向 Tela 取消原任务。", remote);
        const response = await this.request(endpoint, { method: "DELETE", signal }).catch(() => null);
        if (signal.aborted) return current();
        const ack = response?.ok ? await response.json().catch(() => null) : null;
        if (!response?.ok) await response?.body?.cancel().catch(() => {});
        if (signal.aborted || !["queued", "running"].includes(current().status)) return current();
        if (response?.status === 409) return this.afterNativeConflict(task,remote);
        if (!ack || ack.deleted !== true || (state.status==="in_progress" && (ack.id!==remote || ack.object!=="video.deleted")) || (ack.id !== undefined && ack.id !== remote)
            || (ack.object !== undefined && ack.object !== "video.deleted")) return this.cancelState(task.id, "unconfirmed",
            "取消已发送，但没有收到对应任务的肯定回执；仍按原编号查询。", remote);
        this.cancelState(task.id, "confirmed", "Tela 已确认取消原任务。", remote, "native_delete");
        const cancelled = this.tasks.cancel(task.id);
        this.active.get(task.id)?.abort();
        this.publish(cancelled);
        return cancelled;
    }

    private async afterNativeConflict(task:RuntimeTask,remote:string) {
        const id=task.id, signal=this.shutdown.signal;
        const receipt=this.receipt(id);
        if (!this.forceGrants.has(id) || !this.managed || receipt?.taskId!==remote || !receipt.instanceId)
            return this.cancelState(id,"running_not_interruptible","Tela 拒绝原生取消；当前不是可安全中断的受管专用实例，原任务仍在运行。",remote);
        const proof=await this.managed.stop(id,remote,receipt.instanceId,signal).catch(()=>"unknown" as const);
        if (signal.aborted || !["queued","running"].includes(this.tasks.get(id)?.status??"")) return task;
        if (proof==="exited") {
            this.cancelState(id,"confirmed","原任务专用 Tela 进程已退出，端口已释放；下次任务会启动新实例。",remote,"managed_process_exit");
            const stopped=this.tasks.cancel(id); this.active.get(id)?.abort(); this.publish(stopped);return stopped;
        }
        if (proof==="busy") this.nextForce.set(id,Date.now()+2500);
        else this.nextForce.delete(id);
        const message=proof==="busy" ? "Tela 拒绝原生取消；当前还有其他工作，暂不结束进程，将继续检查。"
            : proof==="exit_timeout" ? "已要求原进程退出，但尚未同时证实进程和端口释放；未确认任务取消。"
            : proof==="identity" ? "无法确认原任务属于当前受管专用进程，未结束进程。"
            : "无法核实原任务为唯一运行工作，未结束进程。";
        return this.cancelState(id,proof==="exit_timeout"?"unconfirmed":"running_not_interruptible",message,remote);
    }

    private async deliverPendingCancel(id: string) {
        const attempt = this.cancelling.get(id);
        if (attempt) await attempt;
        const intent = this.cancellation(id);
        if (intent?.state !== "awaiting_receipt" && intent?.state !== "awaiting_state") return;
        const task = this.tasks.get(id);
        if (task) await this.cancel(task);
    }

    detachAfterManualStop(id: string) {
        this.active.get(id)?.abort();
        this.nextForce.delete(id);
        this.forceGrants.delete(id);
    }

    close() {
        this.late.close();
        this.shutdown.abort();
        for (const controller of this.active.values()) controller.abort();
    }

    /**
     * 受管 Tela 进程被强制关闭：中止本地观测，并把未完成任务如实标为失败。
     * 没有远端取消回执，所以不能标成已取消或已成功；原回执与远端结果保持未知。
     */
    abandon(message: string) {
        for (const controller of this.active.values()) controller.abort();
        this.active.clear();
        const ids: string[] = [];
        for (const status of ["queued", "running"] as const) {
            for (let offset = 0;; offset += 100) {
                const page = this.tasks.listSummaries({ kind: TELA_TASK_KIND, status, limit: 100, offset });
                ids.push(...page.map(row => row.id));
                if (page.length < 100) break;
            }
        }
        for (const id of ids) {
            const current = this.tasks.get(id);
            if (!current || !["queued", "running"].includes(current.status)) continue;
            this.update(id, { status: "failed", error: message,
                result: { ...(current.result ?? {}), telaForcedStop: true } });
        }
    }

    private endpoint(id: string) { return `${this.base}/${encodeURIComponent(id)}`; }

    private request(url: string, init: RequestInit = {}) {
        const headers = new Headers(init.headers);
        const key=this.privateKey??this.options.key;
        if (key) headers.set("authorization", `Bearer ${key}`);
        const deadline = AbortSignal.timeout(url.endsWith("/content") ? 300_000 : init.method && init.method!=="GET" ? 30_000 : Math.max(30_000,this.policy.statusTimeoutMs));
        return fetch(url, { ...init, headers, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    }

    private async state(response: Response, step: string, hasLoraOptions = false): Promise<RemoteState> {
        const body = await response.json().catch((error: unknown) => {
            if (response.ok && interruptedRead(error)) throw error;
            return null;
        }) as RemoteState | null;
        if (!response.ok || !body) {
            const reason = typeof body?.error === "string" ? body.error : body?.error?.message;
            if (hasLoraOptions && response.status === 400 && typeof reason === "string"
                && /(?:option [\'"]lora[\'"] is not allowed over HTTP|unknown option [\'"]lora[\'"])/i.test(reason)) {
                throw new Error("Tela 当前版本不支持 HTTP 逐请求 LoRA，请升级到包含 Tela PR #419 的版本后重新提交；任务未降级为无 LoRA。");
            }
            throw new Error(`Tela ${step}失败（HTTP ${response.status}）${reason ? `：${reason.slice(0, 600)}` : ""}`);
        }
        return body;
    }

    /** Tela caps JSON bodies at 16 MiB (k_default_max_json_bytes). A large `extend`
     *  data URL can exceed that, so only then switch to multipart /v1/videos: each
     *  upload-only `options` entry is a separate `key=value` text part (no 16 MiB JSON
     *  cap) and preserves the `:39:tail` modifiers.
     *
     *  Tela's multipart parser treats top-level `audio` / `refs` / `videos` / `audios`
     *  parts as media uploads (resolve_media rejects plain mode words like "generate"
     *  as local file paths), so audio mode must travel as an `options` part instead. */
    private multipartBody(input: Record<string, unknown>): { body: Buffer; contentType: string } | null {
        const options = Array.isArray(input.options) ? input.options.filter((value): value is string => typeof value === "string") : [];
        if (!options.some(option => /^extend=data:video\/[^;]+;base64,/i.test(option))) return null;
        // A continuation always goes multipart. Over HTTP Tela reads the top-level `audio`
        // field as a media path, so a small JSON body would send `audio: "generate"` as a
        // path and get rejected ("local file paths are not allowed over HTTP for 'audio'");
        // multipart carries the mode as an `options` part instead.
        const mediaFields = /^(?:audio|audios|refs|images|videos|input_reference|mask|inpaint_mask)$/i;
        // Ordered media arrays must survive the multipart switch: the generic loop below
        // skips every media key, but Tela reads repeated `refs`/`videos`/`audios` text
        // parts (data URI or JSON object with per-ref options). Dropping them made every
        // video-continuation submission upload the extend video while silently omitting
        // all character/scene references.
        const orderedMediaFields = new Set(["refs", "videos", "audios"]);
        const pushMediaItem = (name: string, item: unknown) => {
            if (typeof item === "string") {
                push(name, item);
                return;
            }
            if (item && typeof item === "object") {
                const ref = item as { data?: unknown; size?: unknown; window?: unknown; prompt_only?: unknown };
                if (typeof ref.data !== "string" || !ref.data) {
                    throw new Error(`Tela multipart ${name} 素材缺少 data URI`);
                }
                // Multipart text refs are resolved as raw media references, not JSON
                // objects. JSON.stringify({ data }) is rejected by Tela as a local path.
                // The size/window/prompt_only modifiers are JSON-body ref-object fields;
                // appending their CLI suffix to a data URI also breaks base64 decoding.
                const modifiers = (["size", "window", "prompt_only"] as const)
                    .filter(key => ref[key] !== undefined);
                if (modifiers.length) {
                    throw new Error(`Tela 视频续写 multipart 暂不支持逐素材修饰参数：${modifiers.join(", ")}`);
                }
                push(name, ref.data);
                return;
            }
            throw new Error(`Tela multipart ${name} 包含无法编码的素材项`);
        };
        const wireOptions = [...options];
        if (typeof input.audio === "string" && !wireOptions.some(option => /^audio=/i.test(option))) wireOptions.push(`audio=${input.audio}`);
        const boundary = `----tela-continuation-${randomUUID().replace(/-/g, "")}`;
        const parts: Buffer[] = [];
        const push = (name: string, value: string) => {
            parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`, "utf8"));
        };
        for (const [key, value] of Object.entries(input)) {
            if (value === undefined || value === null) continue;
            if (orderedMediaFields.has(key)) {
                const items = Array.isArray(value) ? value : [value];
                for (const item of items) pushMediaItem(key, item);
                continue;
            }
            if (mediaFields.test(key)) continue;
            if (key === "options") {
                // Each option is a separate `key=value` part; `options=<json array>` would
                // hit the same 16 MiB JSON check in Tela's multipart options parser.
                for (const option of wireOptions) push("options", option);
            } else if (Array.isArray(value)) {
                for (const item of value) if (typeof item === "string") push(key, item);
            } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
                push(key, String(value));
            } else return null;
        }
        if (!("options" in input)) for (const option of wireOptions) push("options", option);
        parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
        return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
    }

    private start(id: string, input?: Record<string, unknown>) {
        if (this.active.has(id)) return;
        const controller = new AbortController();
        this.active.set(id, controller);
        void this.execute(id, controller.signal, input).catch(error => {
            if (!controller.signal.aborted && ["queued", "running"].includes(this.tasks.get(id)?.status ?? "")) {
                const intent = this.cancellation(id);
                if (intent && ["awaiting_receipt", "awaiting_state", "sending", "running_not_interruptible"].includes(intent.state))
                    this.cancelState(id, "unconfirmed", "未能核实原 Tela 任务的最终取消状态，未再次提交生成。", intent.taskId);
                let receipt: ReturnType<TelaH3["receipt"]>;
                try { receipt=this.receipt(id); } catch { /* old endpoint no longer configured */ }
                if(receipt?.outputReady) {
                    const diagnostic = error instanceof Error ? error.message : String(error);
                    // Preserve the specific download/validation failure alongside
                    // the receipt-only recovery state; do not expose arbitrary URLs.
                    const detail = /^Tela 任务 /.test(diagnostic) ? diagnostic.slice(0, 500) : "原成片下载或归档失败";
                    this.retire(id,receipt.taskId,detail,false,false,true);
                    return;
                }
                this.update(id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
            }
        }).finally(() => { this.active.delete(id); this.cancelCache.delete(id); this.forceGrants.delete(id); this.nextForce.delete(id); this.previewSteps.delete(id); });
    }

    private async execute(id: string, signal: AbortSignal, input?: Record<string, unknown>) {
        const prior = this.receipt(id);
        const recordedSteps = Number(this.tasks.get(id)?.params?.steps);
        const steps = Number.isSafeInteger(recordedSteps) && recordedSteps >= 1 && recordedSteps <= 100 ? recordedSteps : undefined;
        const schedule = resolveTelaSchedule(input ?? {});
        let remote = prior?.taskId;
        if (!remote && !input) {
            if (this.cancellation(id)) this.cancelState(id, "unconfirmed", "重启时没有原 Tela 任务编号，远端取消无法核实；没有重新生成。");
            throw new Error("重启前未保存 Tela 任务回执，无法确认是否已提交；请先检查 Tela 队列");
        }
        // Local MAGI-2 endpoint may be offline until the first request: bring it up before submitting or observing.
        if (this.options.ensureService) {
            try { await this.options.ensureService(signal); }
            catch (error) {
                if (signal.aborted) throw error;
                throw new Error(`Tela 服务未就绪：${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (!remote) {
            this.update(id, { status: "running" });
            const instance = this.managed?.capture();
            const multipart = input ? this.multipartBody(input) : null;
            const response = await this.request(this.base, { method: "POST", signal,
                headers: multipart
                    ? { "content-type": multipart.contentType, "content-length": String(multipart.body.length) }
                    : { "content-type": "application/json" },
                body: multipart ? new Uint8Array(multipart.body) : JSON.stringify(input),
            }).catch(() => { throw new Error("Tela 提交结果未知；请先检查 Tela 队列，勿直接重试"); });
            const job = await this.state(response, "提交", Array.isArray(input?.options)).catch(error => {
                // The provider may have accepted the POST even if the response body was truncated
                // or a proxy timed out. A local task ID is not a remote receipt.
                if (response.ok || response.status === 408 || response.status >= 500) {
                    throw new Error(`Tela 提交结果未知（HTTP ${response.status}）；请先检查 Tela 队列，勿直接重试`);
                }
                throw error;
            });
            if (typeof job.id !== "string" || !job.id.trim()) throw new Error("Tela 提交结果未知：未返回任务 ID；请先检查 Tela 队列，勿直接重试");
            remote = job.id;
            this.tasks.addEvent(id, "submitted", { provider: "tela", taskId: remote, origin: this.base, ...(typeof job.created_at === "number" ? {remoteCreated:job.created_at}:{}), ...(instance ? {managedInstanceId:instance} : {}) });
            if (this.family === "magi2") this.tasks.addEvent(id, "tela.window_unverified", {
                taskId: remote, reason: "Tela 未返回可绑定到本任务的分窗回执；单窗或多窗尚未核实。",
            });
            if (steps) this.tasks.addEvent(id, "tela.schedule", { taskId: remote, steps, ...(schedule ? { source: schedule.source } : {}) });
        }
        // Covers cancel during the submission POST, and restart after recording intent.
        // Never replay an interrupted DELETE blindly: a missing row is not a cancellation receipt.
        if (this.cancellation(id)?.state === "sending" && !this.cancelling.has(id))
            this.cancelState(id, "unconfirmed", "网关重启前的取消回执未知；仅跟踪原任务。", remote);
        await this.deliverPendingCancel(id);
        if (signal.aborted) return;
        const bound=this.receipt(id)!;
        const endpoint=this.endpoint(remote);
        if(bound.outputReady) return this.archiveOutput(id,remote,signal,undefined,bound.instanceId);
        const old=this.tasks.get(id)!;
        const stored=old.result?.telaReceiptWatch as ReceiptWatch|undefined;
        let watch:ReceiptWatch=stored??{at:bound.acceptedAt,stage:"",percent:prior?Math.floor(old.progress*100):-1,preview:-1};
        let stalled=false, idleSince=0, idleChecks=0, nextProbe=0;
        let reportedOutage=!!watch.unavailableAt;
        let readBackoff=watch.misses??0;
        // 进度事件按 10% 分桶，模型只在变化时记一次：轮询每秒一次，不能每次都写库。
        let reportedModel: string | undefined;
        let reportedBucket = -1;
        const save=(patch:Parameters<TaskStore["update"]>[1]={})=>this.update(id,{...patch,result:{...this.tasks.get(id)?.result,telaReceiptWatch:watch}});
        while(!signal.aborted){
            let job:RemoteState|null=null, issue="暂时无法读取原任务状态";
            try{
                if(!await this.original(bound.instanceId,endpoint,signal)){
                    const deleting=this.cancelling.get(id);if(deleting){await deleting;if(signal.aborted)return;}
                    if(bound.instanceId && this.managed?.identity?.(bound.instanceId)==="gone"){
                        this.retire(id,remote,"原受管进程已经退出或已更换",false,true);return;

                    }
                    throw new Error("原监听器身份暂不可核实");
                }
                const readStarted=Date.now();
                const response=await this.request(endpoint,{signal:this.bounded(signal,readBackoff)});
                if((response.status===404||response.status===410) && this.cancelling.has(id)){
                    await response.body?.cancel();await this.cancelling.get(id);continue;
                }
                if(response.status===404||response.status===410){
                    await response.body?.cancel();issue=`原编号返回 HTTP ${response.status}，也未找到可取回的原成片`;
                    if(await this.exactContent(id,remote,signal,bound.instanceId))return;
                }else if(!response.ok){issue=`原任务查询返回 HTTP ${response.status}`;await response.body?.cancel();}
                else{
                    job=await this.state(response,"查询");
                    if((job.id!==undefined && job.id!==remote) || (bound.created!==undefined && bound.created!==job.created_at) ||
                        !["queued","in_progress","completed","failed","cancelled","canceled"].includes(job.status??"")){
                        issue="原编号返回的任务身份或状态不匹配";job=null;
                    }
                    if(bound.instanceId && this.managed?.identity?.(bound.instanceId)==="gone")job=null;
                    if(job && Date.now()-readStarted<this.policy.statusTimeoutMs)readBackoff=0;
                }
            }catch(error){if(signal.aborted)return;issue=interruptedRead(error)?"原任务连接中断或查询超时":"无法取得可核实的原任务回执";}
            if(signal.aborted)return;
            if(!job){
                const now=Date.now();
                watch={...watch,unavailableAt:watch.unavailableAt??now,misses:(watch.misses??0)+1};
                readBackoff=Math.min(3,Math.max(readBackoff+1,watch.misses!));
                if(!reportedOutage){
                    reportedOutage=true;
                    this.tasks.addEvent(id,"tela.status_unreachable",{taskId:remote,origin:this.base,message:issue});
                }
                const deleting=this.cancelling.get(id);
                if(deleting){await deleting;if(signal.aborted)return;}
                if(bound.instanceId && this.managed?.identity?.(bound.instanceId)==="gone"){
                    this.retire(id,remote,"原受管进程已经退出或更换",false,true);return;
                }
                if(watch.misses!>=3 && now-watch.unavailableAt!>=this.policy.minUnavailableMs){
                    save();this.retire(id,remote,`${issue}（连续 ${watch.misses} 次检查）`);return;
                }
                save({error:`Tela：${issue}；正在核对原任务，显示最后进度`});
                await sleep(Math.max(watch.misses===1?this.policy.firstRetryMs:this.policy.retryMs,this.policy.pollMs),undefined,{signal});
                continue;
            }
            const wasUnavailable=reportedOutage;
            if(reportedOutage){
                reportedOutage=false;
                delete watch.unavailableAt;delete watch.misses;
                this.tasks.addEvent(id,"tela.status_reachable",{taskId:remote,origin:this.base});
            }
            // A preflight read that failed may now be authoritatively readable.
            if (job.status==="in_progress" && job.id===remote && this.nextForce.has(id) && Date.now()>=this.nextForce.get(id)! && !this.cancelling.has(id)) {
                this.nextForce.delete(id);
                const task=this.tasks.get(id)!;
                const attempt=this.afterNativeConflict(task,remote).finally(()=>this.cancelling.delete(id));
                this.cancelling.set(id,attempt); await attempt;
                if(signal.aborted)return;
            }
            if (this.cancellation(id)?.state === "awaiting_state") {
                await this.deliverPendingCancel(id);
                if (signal.aborted) return;
            }
            // Capture model identity even if the first verified reply is terminal.
            // Keep the submitted model separately: provider choice may differ.
            const model = typeof job.model === "string" && job.model ? job.model : undefined;
            if (model && model !== reportedModel) {
                reportedModel = model;
                const route = readExecutionRoute(this.tasks.get(id)?.params.executionRoute);
                const actualModel = route && readExecutionRoute({ ...route, observedModel: model });
                if (actualModel) this.update(id, { params: { executionRoute: actualModel } });
                this.tasks.addEvent(id, "tela.model", { taskId: remote, model });
                telaLog().info(`Tela 模型 ${model}`);
            }
            if (job.status === "completed") {
                if (this.cancellation(id)) this.cancelState(id, "already_terminal", "原任务已完成，成片仅保留在该历史任务。", remote);
                this.tasks.addEvent(id, "tela.output_ready", { taskId: remote, origin: this.base });
                return this.archiveOutput(id, remote, signal,undefined,bound.instanceId);
            }
            if (nativeCancelled(job)) {
                if (this.cancellation(id)) this.cancelState(id, "confirmed", "原 Tela 任务已确认取消。", remote);
                this.publish(this.tasks.cancel(id));
                return;
            }
            if (job.status === "failed") {
                if (this.cancellation(id)) this.cancelState(id, "already_terminal", "原任务以失败结束，不代表取消成功。", remote);
                const reason = typeof job.error === "string" ? job.error : job.error?.message;
                throw new Error(describeTelaFailure(reason));
            }
            const now=Date.now(), previous=watch;
            watch=advance(watch,job,now);
            // A recovered legacy task lacks a saved stage. Its unchanged first reply
            // is not new work and does not buy another 25 minutes on every restart.
            if(!stored && prior && previous.stage==="" && watch.percent<=previous.percent && watch.preview<=previous.preview)watch.at=previous.at;
            if(watch.at!==previous.at || watch.stage!==previous.stage || wasUnavailable || (old.error && !previous.stage)){
                stalled=false;idleChecks=0;idleSince=0;nextProbe=0;
                const progress=Math.min(0.99,Math.max(0,watch.percent)/100);
                save({error:null,...(progress>(this.tasks.getState?.(id)?.progress??0)?{progress}:{})});
            }
            // 把「第几步、加载了什么」写进执行记录：远端元数据只在变化时落库。
            const elapsed = Number(job.elapsed_s);
            const frames = Number(job.frames);
            const percent = Number.isFinite(job.progress) ? Math.min(100, Math.max(0, Math.round(Number(job.progress)))) : undefined;
            const bucket = percent === undefined ? -1 : Math.floor(percent / 10);
            if (bucket > reportedBucket) {
                reportedBucket = bucket;
                this.tasks.addEvent(id, "tela.progress", {
                    taskId: remote, ...(steps ? { steps } : {}),
                    ...(percent !== undefined ? { progress: percent } : {}),
                    ...(Number.isFinite(elapsed) ? { elapsedS: Math.round(elapsed) } : {}),
                    ...(Number.isFinite(frames) ? { frames } : {}),
                });
                telaLog().info(`Tela 进度 ${percent ?? "?"}%${Number.isFinite(elapsed) ? ` · 已用 ${Math.round(elapsed)}s` : ""}${Number.isFinite(frames) ? ` · ${frames} 帧` : ""}`);
            }
            const quiet=now-watch.at;
            if(quiet>=this.policy.stallWarnMs){
                if(!stalled){
                    stalled=true;this.tasks.addEvent(id,"tela.status_stalled",{taskId:remote,origin:this.base,lastProgressAt:watch.at});
                    this.update(id,{error:"Tela 原任务仍报告"+(job.status==="queued"?"排队":"运行")+"，进度暂未变化；正在自动核对"});
                }
                if(now>=nextProbe){
                    nextProbe=now+this.policy.probeMs;
                    if(await this.idleQueue(signal)){idleSince||=now;idleChecks++;}
                    else{idleSince=0;idleChecks=0;}
                }
                if(signal.aborted)return;
                if((idleChecks>=3 && now-idleSince>=this.policy.minUnavailableMs) || quiet>=this.policy.stallLimitMs){
                    // A stale cached status may hide a completed artifact; content on the exact
                    // receipt is conclusive, queue counters or a fixed percent never are.
                    try{if(await this.exactContent(id,remote,signal,bound.instanceId))return;}catch{if(signal.aborted)return;}
                    if(signal.aborted)return;
                    const deleting=this.cancelling.get(id);if(deleting){await deleting;if(signal.aborted)return;}
                    this.retire(id,remote,idleChecks>=3 && now-idleSince>=this.policy.minUnavailableMs?"原状态与多次空队列读数矛盾":"长时间未见阶段、百分比或预览帧推进");return;
                }
            }
            await sleep(this.policy.pollMs,undefined,{signal});

        }
    }

    private retire(id:string,remote:string,reason:string,legacy=false,noFurtherReads=false,outputReady=false) {
        const task=this.tasks.get(id);
        if(!task || this.shutdown.signal.aborted)return;
        const first=this.policy.lateDelaysMs[0];
        const late:LateWatch={attempts:0,nextAt:!noFurtherReads && first!==undefined?Date.now()+(legacy?0:first):null,reason,...(noFurtherReads?{originalGone:true}:{})};
        this.tasks.addEvent(id,"tela.observation_archived",{taskId:remote,origin:this.base,reason});
        this.update(id,{status:"failed",error:this.archiveMessage(remote,late,outputReady),
            result:{...task.result,remoteTaskId:remote,telaObservationArchived:true,telaRecovery:late,...(outputReady?{telaOutputReady:true}:{})}});
        if(late.nextAt!==null)this.late.add(id,late.nextAt);
    }
    private archiveMessage(remote:string,w:LateWatch,outputReady=false) {
        if(w.originalGone)return `Tela 原任务 ${remote}：原受管进程已经退出或更换，原回执保留，不能从新进程读取同号任务。`;
        if(outputReady) return `Tela 原任务 ${remote} 已确认生成成功，${w.reason}；${w.nextAt!==null?"正在后台仅取回原成片":"归档复查已结束，原回执保留"}，请勿重新生成。`;
        return `Tela 原任务 ${remote}：${w.reason}；本地等待已结束，远端结果未知。${w.nextAt!==null?"正在后台按原回执复查":"复查已结束，原回执保留"}。`;
    }
    // A replacement on the same port may reuse a numeric job counter. A recovered
    // private worker must still challenge anonymous reads; a PID is not identity.
    private async original(instance:string|undefined,url:string,signal:AbortSignal){
        if(!instance)return true;
        const identity=this.managed?.identity?.(instance);
        if(identity==="same")return true;
        if(identity!=="recovered"||!this.privateKey)return false;
        const response=await fetch(url,{redirect:"error",cache:"no-store",signal:AbortSignal.any([signal,AbortSignal.timeout(this.policy.statusTimeoutMs)])});
        await response.body?.cancel();
        return response.status===401 && this.managed?.identity?.(instance)==="recovered";
    }
    private bounded(signal:AbortSignal,misses=0){return AbortSignal.any([signal,AbortSignal.timeout(statusReadTimeout(this.policy.statusTimeoutMs,misses))]);}
    private async exactContent(id:string,remote:string,signal:AbortSignal,instance?:string){
        const endpoint=this.endpoint(remote);
        if(!await this.original(instance,endpoint,signal))return false;
        // The short deadline covers the headers only. Once an exact MP4 is found,
        // the normal media transfer may take minutes without timing out at 4s.
        const headerDeadline=new AbortController();
        const timer=setTimeout(()=>headerDeadline.abort(),this.policy.statusTimeoutMs);
        let res:Response;
        try{res=await this.request(endpoint+"/content",{signal:AbortSignal.any([signal,headerDeadline.signal])});}
        finally{clearTimeout(timer);}
        if(res.status!==200){await res.body?.cancel();return false;}
        if(instance && this.managed?.identity?.(instance)==="gone"){await res.body?.cancel();return false;}
        await this.archiveOutput(id,remote,signal,res,instance);return true;
    }
    /** Explicit receipt-only recheck, including an exhausted observation budget.
     * No automatic restart, no new inference, no refill of the automatic budget. */
    recoverArchive(id:string):{status:"running"|"noop";remoteTaskId?:string} {
        const task=this.tasks.get(id);
        if(!task || task.status!=="failed" || task.kind!==TELA_TASK_KIND || this.shutdown.signal.aborted) return {status:"noop"};
        const receipt=this.receipt(id);
        const prior=task.result?.telaRecovery as LateWatch|undefined;
        if(!receipt || task.result?.telaForcedStop===true || prior?.originalGone || this.cancellation(id)?.state==="confirmed"
            || !receipt.outputReady && (task.result?.telaObservationArchived!==true || task.result.remoteTaskId!==receipt.taskId || !prior)
            || this.tasks.events(id).some(event=>event.type==="local_engine.manual_stop"))return {status:"noop"};
        if(receipt.instanceId && this.managed?.identity?.(receipt.instanceId)==="gone"){
            if(prior)this.update(id,{result:{...task.result,telaRecovery:{...prior,nextAt:null,originalGone:true}}});
            throw Object.assign(new Error("原 Tela 进程已退出或更换，无法核对原回执；不会从新进程取同号任务。"),{code:"NOT_RECLAIMABLE"});
        }
        const remote=receipt.taskId;
        if(this.archiveChecks.has(id)||this.active.has(id))return {status:"running",remoteTaskId:remote};
        this.archiveChecks.add(id);
        const watch=prior??{attempts:0,nextAt:null,reason:"原成片尚未完成归档"};
        const outputReady=receipt.outputReady;
        this.tasks.addEvent(id,outputReady?"tela.archive_recheck_started":"tela.observation_recheck_started",{taskId:remote,origin:this.base});
        this.update(id,{error:outputReady?`Tela 原任务 ${remote} 已确认生成成功，正在按原回执取回成片，请勿重新生成。`
            :`Tela 原任务 ${remote} 正在按原回执核对，不重新生成。`,result:{...task.result,remoteTaskId:remote,telaObservationArchived:true,...(outputReady?{telaOutputReady:true}:{}),telaRecovery:watch}});
        void this.checkLateOnce(id,true).finally(()=>this.archiveChecks.delete(id)).catch(()=>{});
        return {status:"running",remoteTaskId:remote};
    }
    private async checkLate(id:string) {
        if(this.archiveChecks.has(id))return;
        this.archiveChecks.add(id);
        try{await this.checkLateOnce(id);}
        finally{this.archiveChecks.delete(id);}
    }
    private async checkLateOnce(id:string,manual=false) {
        const signal=this.shutdown.signal,task=this.tasks.get(id),w=task?.result?.telaRecovery as LateWatch|undefined;
        if(!task || task.status!=="failed" || task.result?.telaObservationArchived!==true || !w || (!manual&&w.nextAt===null) || w.originalGone || signal.aborted)return;
        const remote=task.result.remoteTaskId;
        if(typeof remote!=="string")return;
        const count=w.attempts+1, delay=this.policy.lateDelaysMs[count];
        const next:LateWatch=manual?w:{...w,attempts:count,nextAt:delay===undefined?null:Date.now()+delay};
        if(!manual)this.update(id,{error:this.archiveMessage(remote,next,task.result.telaOutputReady===true),result:{...task.result,telaRecovery:next}});
        const pending=()=>!signal.aborted && this.tasks.get(id)?.status==="failed" && this.tasks.get(id)?.result?.telaObservationArchived===true;
        try{
            const r=this.receipt(id),url=this.endpoint(remote);
            if(r?.taskId!==remote)return;
            if(r.instanceId&&this.managed?.identity?.(r.instanceId)==="gone"){
                next.originalGone=true;next.nextAt=null;
                if(pending())this.update(id,{error:this.archiveMessage(remote,next,task.result.telaOutputReady===true),result:{...this.tasks.get(id)?.result,telaRecovery:next}});
                return;
            }
            if(!await this.original(r.instanceId,url,signal))return;
            // Completion is monotonic. Never let a later stale status response
            // downgrade an already completed remote receipt, or repeat inference.
            if(r.outputReady) {
                if(pending()) await this.exactContent(id,remote,signal,r.instanceId);
                return;
            }
            const response=await this.request(url,{signal:this.bounded(signal,Math.max(1,task.result?.telaReceiptWatch?(task.result.telaReceiptWatch as ReceiptWatch).misses??0:0))});
            if(response.status===404||response.status===410){await response.body?.cancel();if(pending())await this.exactContent(id,remote,signal,r.instanceId);return;}
            const job=await this.state(response,"回查");if(job.id!==remote || (r.created!==undefined && r.created!==job.created_at) || !pending() || (r.instanceId && this.managed?.identity?.(r.instanceId)==="gone"))return;
            if(job.status==="completed"){
                this.tasks.addEvent(id,"tela.output_ready",{taskId:remote,origin:this.base});
                const current=this.tasks.get(id);
                if(current && pending()) this.update(id,{error:this.archiveMessage(remote,next,true),result:{...current.result,telaOutputReady:true}});
                if(pending()) await this.exactContent(id,remote,signal,r.instanceId);
                return;
            }
            // A verified receipt with new stage/progress/preview evidence can
            // return to the active observer. Mere elapsed time or an unchanged
            // reply cannot reset the watchdog or the late retry budget.
            const saved=task.result?.telaReceiptWatch as ReceiptWatch|undefined;
            if(saved && ["queued","in_progress"].includes(job.status??"") && !this.cancellation(id)){
                const fresh=advance(saved,job,Date.now());
                if(fresh.at>saved.at){
                    delete fresh.unavailableAt;delete fresh.misses;
                    this.tasks.addEvent(id,"tela.observation_resumed",{taskId:remote,origin:this.base,progress:fresh.percent});
                    this.update(id,{status:"running",error:null,progress:Math.max(task.progress,Math.min(.99,fresh.percent/100)),
                        result:{...this.tasks.get(id)?.result,telaObservationArchived:false,telaRecovery:null,telaReceiptWatch:fresh}});
                    this.start(id);
                    return;
                }
            }
            if(nativeCancelled(job)||job.status==="failed"){
                const cancelled=nativeCancelled(job),message=typeof job.error==="string"?job.error:job.error?.message;
                this.tasks.addEvent(id,"tela.original_resolved",{taskId:remote,status:cancelled?"cancelled":"failed"});
                this.update(id,{status:cancelled?"cancelled":"failed",error:cancelled?null:describeTelaFailure(message),
                    result:{remoteTaskId:remote}});
            }
        }catch{/* Attempt was durably counted. A bad reply never restarts generation. */}
        finally{
            if(pending()){
                if(manual){
                    const current=this.tasks.get(id)!;
                    const saved=current.result?.telaRecovery as LateWatch|undefined;
                    if(saved)this.update(id,{error:this.archiveMessage(remote,saved,current.result?.telaOutputReady===true)});
                    this.tasks.addEvent(id,current.result?.telaOutputReady===true?"tela.archive_recheck_failed":"tela.observation_recheck_pending",{taskId:remote,origin:this.base});
                }
                if(next.nextAt!==null)this.late.add(id,next.nextAt);
            }
        }
    }
    private async idleQueue(signal:AbortSignal):Promise<boolean> {
        try{
            const res=await this.request(this.serviceUrl()+"/health",{signal:this.bounded(signal)});
            if(!res.ok){await res.body?.cancel();return false;}
            const h=await res.json();return h?.ok===true && h.ready===true && h.jobs_queued===0 && h.jobs_in_progress===0;
        }catch{return false;}
    }
    private async archiveOutput(id: string, remote: string, signal: AbortSignal, initialResponse?: Response, instance?:string) {
        const url = this.endpoint(remote) + "/content";
        const filename = `tela-${id}.mp4`;
        let lastIssue = "";
        for (let attempt = 0; attempt < 5; attempt++) {
            if (attempt) await sleep(1000 * 2 ** (attempt - 1), undefined, { signal });
            const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tela-archive-"));
            const rawPath = path.join(tmpDir, filename);
            const calibratedPath = path.join(tmpDir, `calibrated-${filename}`);
            try {
                if(instance && !await this.original(instance,this.endpoint(remote),signal))throw new Error("原 Tela 实例已更换，未读取其他监听器的成片");
                const output = attempt === 0 && initialResponse ? initialResponse : await this.request(url, { signal });
                const mime = output.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
                if (temporaryReadStatus(output.status)) {
                    await output.body?.cancel();
                    lastIssue = `HTTP ${output.status}`;
                    continue;
                }
                if (output.status !== 200 || output.headers.has("content-range") || !output.body || mime !== "video/mp4") {
                    await output.body?.cancel();
                    throw new Error(`Tela 任务 ${remote} ${initialResponse ? "" : "已生成，但"}成片读取失败（HTTP ${output.status}，需要 MP4 完整响应）`);
                }
                // Download to temp file first (needed for optional post-processing and stable validation).
                await pipeline(Readable.fromWeb(output.body as unknown as import("node:stream/web").ReadableStream), createWriteStream(rawPath));

                let sourcePath = rawPath;
                let calibration: Awaited<ReturnType<typeof calibrateTelaContinuationVideo>> | undefined;
                const continuation = (this.tasks.get(id)?.params as { telaVideoContinuation?: { prefixFrames?: number } } | undefined)?.telaVideoContinuation;
                const prefixFrames = typeof continuation?.prefixFrames === "number" ? continuation.prefixFrames : undefined;
                if (prefixFrames && prefixFrames > 0) {
                    try {
                        calibration = await calibrateTelaContinuationVideo({
                            ffmpeg: mediaToolPath("ffmpeg"),
                            inputPath: rawPath,
                            outputPath: calibratedPath,
                            prefixFrames,
                            cropPrefix: true,
                            signal,
                        });
                        if (calibration.applied) sourcePath = calibratedPath;
                    } catch (error) {
                        // Best-effort: keep the original downloaded video if post-processing fails.
                        telaLog().warn("Tela 续接后处理失败，保留原始成片", { taskId: id, remote, error: error instanceof Error ? error.message : String(error) });
                        calibration = { applied: false, cropped: false, prefixFrames, calibratedFrames: 0, strengths: [], reason: "postprocess_error" };
                    }
                }

                // storeStream publishes only after a complete pipeline; a broken response is not an output.
                const stored = await this.media.storeStream(createReadStream(sourcePath),
                    { name: filename, mimeType: "video/mp4", category: "output", resolveMimeType: (prefix, bytes) => {
                        if (!bytes) throw new Error(`Tela 任务 ${remote} 的成片响应为空`);
                        // Tela writes FFmpeg MP4s; do not archive a proxy error page mislabeled as video.
                        if (prefix.length < 16 || prefix.toString("ascii", 4, 8) !== "ftyp"
                            || prefix.readUInt32BE(0) < 16 || prefix.readUInt32BE(0) > bytes) {
                            throw new Error(`Tela 任务 ${remote} 的成片不是有效的 MP4 文件头`);
                        }
                        return "video/mp4";
                    } });
                if (signal.aborted) return;
                if(instance && this.managed?.identity?.(instance)==="gone")throw new Error("原实例在取回成片时被更换；未确认此结果");
                if(this.tasks.get(id)?.status==="cancelled")return;
                this.update(id, { status: "succeeded", progress: 1, error: null, result: {
                    remoteTaskId: remote, ...(calibration ? { telaContinuationColorCalibration: calibration } : {}), media: [{ storageKey: stored.storageKey, url: this.media.url(stored), mimeType: stored.mimeType, filename, ...(stored.width && stored.height ? {width:stored.width,height:stored.height} : {}) }],
                } });
                return;
            } catch (error) {
                if (signal.aborted) { await rm(tmpDir, { recursive: true, force: true }).catch(() => {}); return; }
                // Retry only transport failures. Local filesystem/SQLite errors and wrong media are permanent here.
                if (!interruptedRead(error)) { await rm(tmpDir, { recursive: true, force: true }).catch(() => {}); throw error; }
                lastIssue = "?????????";
            } finally {
                await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
            }
        }
        throw new Error(`Tela 任务 ${remote} 已生成，但成片下载重试后仍失败（${lastIssue}）；请从原任务取回成片，勿重新生成`);
    }

    private update(id: string, patch: Parameters<TaskStore["update"]>[1]) {
        this.publish(this.tasks.update(id, patch));
    }
}
