import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { MediaStore, RuntimeTask, TaskStore } from "../contracts.js";

import { retainRunInput, type LoggedInput } from "../workflows/input-references.js";
import { safeSettings } from "./generation-settings.js";
import { telaRefOptions, telaRequestParameters, type TelaRefOptions } from "./tela-request-parameters.js";
import { normalizeTelaKnots, TELA_SAMPLERS, type TelaFrame } from "./tela-options.js";
import { sharedLogger } from "../logger.js";

const telaLog = () => sharedLogger("tela");

import { TELA_DATA as DATA, telaMediaInput, type TelaPart } from "./tela-media.js";

export const TELA_H3_MODEL = "tela-h3";
export const TELA_TASK_KIND = "tela:video";
export function telaPreviewEnabled(task: RuntimeTask) {
    return task.kind === TELA_TASK_KIND && task.params.preview === true
        && (task.status === "queued" || task.status === "running");
}
export function telaH3Input(body: Record<string, unknown>, uploads: Array<{ field: string; sourceField?: string; mimeType: string; data: Buffer }>, frameSlots: TelaFrame[] = [], parts?: TelaPart[]) {
    if (body.shots !== undefined && body.shots !== null) {
        throw new Error("comfyui2api 暂不支持 Tela 原生多镜头参数 shots；本次未提交生成");
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) throw new Error("Tela H3 需要提示词");
    const width = body.width, height = body.height;
    if ((width === undefined) !== (height === undefined)) throw new Error("width 和 height 必须同时指定");
    const dimensions = width === undefined ? undefined : `${width}x${height}`;
    if (dimensions && body.size !== undefined && body.size !== dimensions) throw new Error("size 与 width/height 不一致");
    const size = body.size ?? dimensions ?? "1280x704";
    if (typeof size !== "string" || !/^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(size)) throw new Error("size 必须是 宽x高");
    if (size.split("x").some(value => Number(value) % 32 !== 0)) throw new Error("Tela H3 宽高必须是 32 的倍数");
    if (body.fps !== undefined && Number(body.fps) !== 24) throw new Error("Tela H3 仅支持 24 fps");
    const out: Record<string, unknown> = { prompt, size };
    if (body.preview !== undefined && body.preview !== null) {
        const value = body.preview;
        if (value === true || value === "true" || value === "on") out.preview = true;
        else if (value === false || value === "false" || value === "off") out.preview = false;
        else throw new Error("preview 必须是布尔值（或 on/off）");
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
        if (!TELA_SAMPLERS.some(name => name === body.sampler)) throw new Error("不支持的 Tela 采样器");
        out.sampler = body.sampler;
    }
    if (body.knots !== undefined) {
        if (body.steps !== undefined) throw new Error("steps 和 knots 只能指定一项");
        const knots = normalizeTelaKnots(body.knots);
        if (!knots) throw new Error("knots 必须是从 1 严格递减到 0 的 Sigma 序列（最多 100 步）");
        out.knots = knots;
    }
    if (out.seconds !== undefined && out.frames !== undefined) throw new Error("seconds 和 frames 只能指定一项");
    if (out.seconds === undefined && out.frames === undefined) out.seconds = 6;
    if (body.audio !== undefined) {
        if (!["generate", "forced", "none"].includes(String(body.audio))) throw new Error("audio 模式无效");
        out.audio = body.audio;
    }
    const negativeKeys = ["negative_prompt", "prompt_neg", "prompt-neg"] as const;
    const negatives = negativeKeys.flatMap(key => {
        const value = body[key];
        if (value === undefined) return [];
        if (typeof value !== "string") throw new Error(`${key} 必须是文本`);
        return [value.trim()];
    });
    if (new Set(negatives).size > 1) throw new Error("负面提示词的多个参数值不一致");
    // Always emit the same key, regardless of which public spelling the caller used.
    if (negatives[0]) out["prompt-neg"] = negatives[0];
    return Object.assign(out, telaMediaInput(body, uploads, frameSlots, parts));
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

export type TelaOptions = { url: string; model?: string; key?: string };
type RemoteState = {
    id?: unknown; status?: string; progress?: number; error?: { message?: string } | string;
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
type ManagedTela = { capture(): string | undefined; stop(id: string, remote: string, instance: string, signal: AbortSignal): Promise<ManagedTelaStop> };
export class TelaH3 {
    private managed?: ManagedTela;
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
        private readonly publish: (task: RuntimeTask) => void, private readonly pollMs = 1000,
        private readonly observationPolicy = { firstRetryMs: 2500, retryMs: 10_000, minUnavailableMs: 30_000 }) {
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

    async videoCheckpoints(): Promise<string[]> {
        const response = await this.request(this.base.replace(/\/videos$/, "/models"), { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error(`Tela 模型目录返回 HTTP ${response.status}`);
        const body = await response.json() as { data?: unknown };
        if (!Array.isArray(body.data)) throw new Error("Tela 模型目录格式无效");
        return [...new Set<string>(body.data.flatMap(row => row?.capabilities?.video === true && row.upscaler !== true
            && typeof row.id === "string" && row.id.trim() ? [row.id] : []))].sort();
    }

    effectiveCheckpoint(override?: string) { return override ?? this.options.model; }

    run(input: Record<string, unknown>, model = TELA_H3_MODEL, checkpoint?: string, clientTaskId?: string) {
        const chosenCheckpoint = this.effectiveCheckpoint(checkpoint);
        const submitted = { ...input, ...(chosenCheckpoint ? { model: chosenCheckpoint } : {}) };
        // Store the effective bridge request, without inline media or provider credentials.
        const { size, seconds, prompt, frames, seed, steps, cfg, sampler, knots, audio, options, refs, videos, audios } = input;
        const settings = safeSettings({
            prompt, negative_prompt: input["prompt-neg"], size,
            ...(typeof size === "string" && /^\d+x\d+$/.test(size) ? {
                width: Number(size.split("x")[0]), height: Number(size.split("x")[1]),
            } : {}),
            seconds: seconds === undefined ? undefined : String(seconds),
            frames, fps: 24, seed, steps, cfg, sampler, knots, audio_mode: audio, checkpoint: chosenCheckpoint,
            loras: Array.isArray(options) ? options.filter(value => typeof value === "string" && value.startsWith("lora=")) : undefined,
            reference_count: Array.isArray(refs) ? refs.length : 0,
            video_reference_count: Array.isArray(videos) ? videos.length : 0,
            audio_reference_count: Array.isArray(audios) ? audios.length : 0,
            first_frame: Boolean(input["first-frame"]), last_frame: Boolean(input["last-frame"]),
        });
        const { prompt: safePrompt, ...params } = settings;
        if (typeof input.preview === "boolean") params.preview = input.preview;
        const taskInput = {
            ...(typeof safePrompt === "string" ? { prompt: safePrompt } : {}),
            submittedReferences: snapshotTelaInputs(submitted, this.media),
            requestParameters: telaRequestParameters(submitted),
        };
        const task = clientTaskId ? this.tasks.create(clientTaskId, TELA_TASK_KIND, taskInput, params)
            : this.tasks.create(TELA_TASK_KIND, taskInput, params);
        this.update(task.id, { model, executor: "tela" });
        this.start(task.id, submitted);
        return task;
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
        return { taskId, outputReady, instanceId: typeof submitted.payload.managedInstanceId === "string" ? submitted.payload.managedInstanceId : undefined };
    }

    async livePreview(task: RuntimeTask) {
        if (!telaPreviewEnabled(task) || this.shutdown.signal.aborted) return null;
        // Only the receipt saved by our submission may select the provider and job.
        const receipt = this.receipt(task.id);
        if (!receipt || receipt.outputReady) return null;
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
            for (const id of ids) this.start(id);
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
        let remote: string | undefined;
        try {
            const receipt = this.receipt(task.id);
            if (receipt?.outputReady) return this.cancelState(task.id, "already_terminal", "原任务已出片，不删除成片。", receipt.taskId);
            remote = receipt?.taskId;
        } catch { return this.cancelState(task.id, "unconfirmed", "原 Tela 地址已变更，未向其他地址发送取消。"); }
        if (!remote) return current(); // The submission observer delivers the intent when the real ID arrives.
        const endpoint = this.endpoint(remote);
        const state = await this.request(endpoint, { signal }).then(res => this.state(res, "查询")).catch(() => null);
        if (signal.aborted || !["queued", "running"].includes(current().status)) return current();
        if (!state || (state.id !== undefined && state.id !== remote))
            return this.cancelState(task.id, "awaiting_state", "尚不能核实原 Tela 任务的状态；保留取消意图。", remote);
        if (state.status === "in_progress" && state.id !== remote)
            return this.cancelState(task.id, "awaiting_state", "Tela 未返回原运行任务的编号，未发送取消。", remote);
        if (["cancelled","canceled"].includes(state.status ?? "")) {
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

    close() {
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
        const deadline = AbortSignal.timeout(url.endsWith("/content") ? 300_000 : 30_000);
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

    private start(id: string, input?: Record<string, unknown>) {
        if (this.active.has(id)) return;
        const controller = new AbortController();
        this.active.set(id, controller);
        void this.execute(id, controller.signal, input).catch(error => {
            if (!controller.signal.aborted && ["queued", "running"].includes(this.tasks.get(id)?.status ?? "")) {
                const intent = this.cancellation(id);
                if (intent && ["awaiting_receipt", "awaiting_state", "sending", "running_not_interruptible"].includes(intent.state))
                    this.cancelState(id, "unconfirmed", "未能核实原 Tela 任务的最终取消状态，未再次提交生成。", intent.taskId);
                this.update(id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
            }
        }).finally(() => { this.active.delete(id); this.cancelCache.delete(id); this.forceGrants.delete(id); this.nextForce.delete(id); this.previewSteps.delete(id); });
    }

    private async execute(id: string, signal: AbortSignal, input?: Record<string, unknown>) {
        const prior = this.receipt(id);
        let remote = prior?.taskId;
        if (!remote) {
            if (!input) {
                if (this.cancellation(id)) this.cancelState(id, "unconfirmed", "重启时没有原 Tela 任务编号，远端取消无法核实；没有重新生成。");
                throw new Error("重启前未保存 Tela 任务回执，无法确认是否已提交；请先检查 Tela 队列");
            }
            this.update(id, { status: "running" });
            const instance = this.managed?.capture();
            const response = await this.request(this.base, { method: "POST", signal,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
            }).catch(() => { throw new Error("Tela 提交结果未知；请先检查 Tela 队列，勿直接重试"); });
            const job = await this.state(response, "提交", Array.isArray(input.options)).catch(error => {
                // The provider may have accepted the POST even if the response body was truncated
                // or a proxy timed out. A local task ID is not a remote receipt.
                if (response.ok || response.status === 408 || response.status >= 500) {
                    throw new Error(`Tela 提交结果未知（HTTP ${response.status}）；请先检查 Tela 队列，勿直接重试`);
                }
                throw error;
            });
            if (typeof job.id !== "string" || !job.id.trim()) throw new Error("Tela 提交结果未知：未返回任务 ID；请先检查 Tela 队列，勿直接重试");
            remote = job.id;
            this.tasks.addEvent(id, "submitted", { provider: "tela", taskId: remote, origin: this.base, ...(instance ? {managedInstanceId:instance} : {}) });
        }
        // Covers cancel during the submission POST, and restart after recording intent.
        // Never replay an interrupted DELETE blindly: a missing row is not a cancellation receipt.
        if (this.cancellation(id)?.state === "sending" && !this.cancelling.has(id))
            this.cancelState(id, "unconfirmed", "网关重启前的取消回执未知；仅跟踪原任务。", remote);
        await this.deliverPendingCancel(id);
        if (signal.aborted) return;
        if (prior?.outputReady) return this.archiveOutput(id, remote, signal);
        const endpoint = this.endpoint(remote);
        const deadline = Date.now() + 60 * 60_000;
        let reportedOutage = false;
        let consecutiveMissing = 0;
        let missingSince = 0;
        // 进度事件按 10% 分桶，模型只在变化时记一次：轮询每秒一次，不能每次都写库。
        let reportedModel: string | undefined;
        let reportedBucket = -1;
        while (Date.now() < deadline) {
            let job: RemoteState | null;
            try {
                const response = await this.request(endpoint, { signal });
                const deleting = response.status === 404 ? this.cancelling.get(id) : undefined;
                if (deleting) {
                    // A successful DELETE can erase the job before its receipt reaches us.
                    // Let the explicit acknowledgement win; if it was inconclusive, read again.
                    await response.body?.cancel();
                    await deleting;
                    if (signal.aborted) return;
                    continue;
                }
                if (response.status === 404 || response.status === 410) {
                    await response.body?.cancel();
                    // An adapter restart can lose the job row while the original MP4
                    // remains. GET only the persisted receipt's content, never POST.
                    const saved = await this.request(endpoint + "/content", { signal });
                    if (saved.status === 200) return this.archiveOutput(id, remote, signal, saved);
                    await saved.body?.cancel();
                    if (!temporaryReadStatus(saved.status)) {
                        throw new Error(`Tela 无法确认原任务 ${remote} 的状态（HTTP ${response.status}），原任务成片读取返回 HTTP ${saved.status}；请核对原回执及输出目录，勿直接重新生成`);
                    }
                    job = null;
                } else if (temporaryReadStatus(response.status)) {
                    await response.body?.cancel();
                    job = null;
                } else {
                    job = await this.state(response, "查询");
                }
            } catch (error) {
                if (signal.aborted) return;
                if (!interruptedRead(error)) throw error;
                job = null;
            }
            // A proxy or adapter can answer with another job. Treat it as a transient
            // lookup failure, never as a terminal receipt or progress for this task.
            // Older Tela-compatible adapters may omit the id entirely.
            if (!job || (job.id !== undefined && job.id !== remote)) {
                if (signal.aborted) return;
                if (!reportedOutage) {
                    reportedOutage = true;
                    missingSince = Date.now();
                    this.tasks.addEvent(id, "tela.status_unreachable", { taskId: remote, origin: this.base,
                        message: "暂时无法读取原任务状态；保留回执并继续查询，未重新提交" });
                    this.update(id, { error: "Tela 状态暂不可达；正在核对原任务，进度为上次记录" });
                }
                if (++consecutiveMissing >= 3 && Date.now() - missingSince >= this.observationPolicy.minUnavailableMs) {
                    // This only retires the local observer. Never claim that the remote
                    // job failed or never ran, and never submit again here.
                    this.tasks.addEvent(id, "tela.observation_archived", { taskId: remote, origin: this.base, checks: consecutiveMissing });
                    this.update(id, { status: "failed", error: `Tela 原任务 ${remote} 持续无法核实（${consecutiveMissing} 次检查）；已结束本地等待，保留原回执，远端结果未知`,
                        result: { ...this.tasks.get(id)?.result, telaObservationArchived: true, remoteTaskId: remote } });
                    return;
                }
                await sleep(Math.max(consecutiveMissing === 1 ? this.observationPolicy.firstRetryMs : this.observationPolicy.retryMs, this.pollMs), undefined, { signal });
                continue;
            }
            consecutiveMissing = 0;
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
            if (reportedOutage) {
                reportedOutage = false;
                this.tasks.addEvent(id, "tela.status_reachable", { taskId: remote, origin: this.base });
                this.update(id, { error: null });
            }
            if (job.status === "completed") {
                if (this.cancellation(id)) this.cancelState(id, "already_terminal", "原任务已完成，成片仅保留在该历史任务。", remote);
                this.tasks.addEvent(id, "tela.output_ready", { taskId: remote, origin: this.base });
                return this.archiveOutput(id, remote, signal);
            }
            if (["cancelled", "canceled"].includes(job.status ?? "")) {
                if (this.cancellation(id)) this.cancelState(id, "confirmed", "原 Tela 任务已确认取消。", remote);
                this.publish(this.tasks.cancel(id));
                return;
            }
            if (job.status === "failed") {
                if (this.cancellation(id)) this.cancelState(id, "already_terminal", "原任务以失败结束，不代表取消成功。", remote);
                const reason = typeof job.error === "string" ? job.error : job.error?.message;
                throw new Error(`Tela 生成失败：${reason?.slice(0, 600) || "未返回原因"}`);
            }
            if (job.status !== "queued" && job.status !== "in_progress") throw new Error(`Tela 返回未知任务状态：${job.status ?? "空"}`);
            const previous = this.tasks.getState?.(id)?.progress ?? this.tasks.get(id)?.progress ?? 0;
            const reported = Number.isFinite(job.progress) ? Math.min(0.99, Math.max(0, Number(job.progress) / 100)) : 0;
            if (reported > previous) this.update(id, { progress: reported });
            // 把「第几步、加载了什么」写进执行记录：远端元数据只在变化时落库。
            const model = typeof job.model === "string" && job.model ? job.model : undefined;
            if (model && model !== reportedModel) {
                reportedModel = model;
                this.tasks.addEvent(id, "tela.model", { taskId: remote, model });
                telaLog().info(`Tela 模型 ${model}`);
            }
            const elapsed = Number(job.elapsed_s);
            const frames = Number(job.frames);
            const percent = Number.isFinite(job.progress) ? Math.min(100, Math.max(0, Math.round(Number(job.progress)))) : undefined;
            const bucket = percent === undefined ? -1 : Math.floor(percent / 10);
            if (bucket > reportedBucket) {
                reportedBucket = bucket;
                this.tasks.addEvent(id, "tela.progress", {
                    taskId: remote, ...(percent !== undefined ? { progress: percent } : {}),
                    ...(Number.isFinite(elapsed) ? { elapsedS: Math.round(elapsed) } : {}),
                    ...(Number.isFinite(frames) ? { frames } : {}),
                });
                telaLog().info(`Tela 进度 ${percent ?? "?"}%${Number.isFinite(elapsed) ? ` · 已用 ${Math.round(elapsed)}s` : ""}${Number.isFinite(frames) ? ` · ${frames} 帧` : ""}`);
            }
            await sleep(this.pollMs, undefined, { signal });
        }
        throw new Error(`Tela 等待超时；原任务 ${remote} 可能仍在执行，请先检查 Tela 队列`);
    }

    private async archiveOutput(id: string, remote: string, signal: AbortSignal, initialResponse?: Response) {
        const url = this.endpoint(remote) + "/content";
        const filename = `tela-${id}.mp4`;
        let lastIssue = "";
        for (let attempt = 0; attempt < 5; attempt++) {
            if (attempt) await sleep(1000 * 2 ** (attempt - 1), undefined, { signal });
            try {
                const output = attempt === 0 && initialResponse ? initialResponse : await this.request(url, { signal });
                const mime = output.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
                if (temporaryReadStatus(output.status)) {
                    await output.body?.cancel();
                    lastIssue = `HTTP ${output.status}`;
                    continue;
                }
                if (output.status !== 200 || output.headers.has("content-range") || !output.body || mime !== "video/mp4") {
                    await output.body?.cancel();
                    throw new Error(`Tela 任务 ${remote} ${initialResponse ? "的" : "已生成，但"}成片读取失败（HTTP ${output.status}，需要 MP4 完整响应）`);
                }
                // storeStream publishes only after a complete pipeline; a broken response is not an output.
                const stored = await this.media.storeStream(Readable.fromWeb(output.body as unknown as import("node:stream/web").ReadableStream),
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
                this.update(id, { status: "succeeded", progress: 1, error: null, result: {
                    remoteTaskId: remote, media: [{ storageKey: stored.storageKey, url: this.media.url(stored), mimeType: stored.mimeType, filename }],
                } });
                return;
            } catch (error) {
                if (signal.aborted) return;
                // Retry only transport failures. Local filesystem/SQLite errors and wrong media are permanent here.
                if (!interruptedRead(error)) throw error;
                lastIssue = "网络连接中断或超时";
            }
        }
        throw new Error(`Tela 任务 ${remote} 已生成，但成片下载重试后仍失败（${lastIssue}）；请从原任务取回成片，勿重新生成`);
    }

    private update(id: string, patch: Parameters<TaskStore["update"]>[1]) {
        this.publish(this.tasks.update(id, patch));
    }
}
