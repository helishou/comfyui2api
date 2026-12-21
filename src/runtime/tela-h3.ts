import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { MediaStore, RuntimeTask, TaskStore } from "../contracts.js";

import { retainRunInput, type LoggedInput } from "../workflows/input-references.js";
import { safeSettings } from "./generation-settings.js";
import { normalizeTelaKnots, TELA_SAMPLERS, type TelaFrame } from "./tela-options.js";

export const TELA_H3_MODEL = "tela-h3";
export const TELA_TASK_KIND = "tela:video";
const MAX_MEDIA = 32 * 1024 * 1024;
const DATA = /^data:(image\/(?:png|jpeg|webp)|video\/(?:mp4|webm|quicktime)|audio\/(?:wav|x-wav|mpeg|flac|ogg));base64,([a-z\d+/]+={0,2})$/i;

export function telaH3Input(body: Record<string, unknown>, uploads: Array<{ field: string; sourceField?: string; mimeType: string; data: Buffer }>, frameSlots: TelaFrame[] = []) {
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
    const list = (x: unknown): unknown[] => x === undefined ? [] : Array.isArray(x) ? x : [x];
    let total = 0;
    function localBytes(mime: string, bytes: Buffer, kind: string) {
        if (!DATA.test(`data:${mime};base64,AA==`) || !mime.toLowerCase().startsWith(kind + "/") || !bytes.length) {
            throw new Error(`Tela H3 不支持此 ${kind} 媒体类型`);
        }
        total += bytes.length;
        if (total > MAX_MEDIA) throw new Error("Tela H3 参考素材总大小不能超过 32 MiB");
        return `data:${mime};base64,${bytes.toString("base64")}`;
    }
    function inline(value: unknown, kind: string) {
        const m = typeof value === "string" ? DATA.exec(value) : null;
        if (!m || !m[1].toLowerCase().startsWith(kind + "/") || m[2].length % 4 !== 0) {
            throw new Error(`Tela H3 的 ${kind} 参考只接受文件上传或 base64 data URI`);
        }
        total += m[2].length / 4 * 3 - (m[2].endsWith("==") ? 2 : m[2].endsWith("=") ? 1 : 0);
        if (total > MAX_MEDIA) throw new Error("Tela H3 参考素材总大小不能超过 32 MiB");
        return value as string;
    }
    for (const [field, singular, kind, target] of [
        ["images", "image", "image", "refs"], ["videos", "video", "video", "videos"], ["audios", "audio_reference", "audio", "audios"],
    ] as const) {
        const items = list(body[field] ?? body[singular]).map(x => inline(x, kind));
        for (const file of uploads.filter(x => x.field === field && x.sourceField !== "first_frame" && x.sourceField !== "last_frame")) items.push(localBytes(file.mimeType, file.data, kind));
        if (items.length) out[target] = target === "audios" ? items : items.map(data => ({ data }));
    }
    for (const [key, target] of [["first_frame", "first-frame"], ["last_frame", "last-frame"]] as const) {
        const files = uploads.filter(x => x.sourceField === key);
        if (files.length > 1 || (files.length && body[key] !== undefined)) throw new Error(`${key} 只能指定一张图片`);
        if (files.length) out[target] = localBytes(files[0].mimeType, files[0].data, "image");
        else if (body[key] !== undefined) out[target] = inline(body[key], "image");
    }
    if (frameSlots.length) {
        const named = out["first-frame"] !== undefined || out["last-frame"] !== undefined;
        if (!named && Array.isArray(out.refs) && out.refs.length === frameSlots.length) {
            // Native FL2VA/I2VA accepts ordered images: first, then last. Consume once.
            for (const [i,slot] of frameSlots.entries()) out[slot.replace("_","-")] = out.refs[i].data;
            delete out.refs;
        }
        const missing = frameSlots.filter(slot => out[slot.replace("_","-")] === undefined);
        if (missing.length) throw new Error("此 Tela 预设缺少首尾帧输入：" + missing.join("、") + "；请使用具名图片，或按顺序传入正好 " + frameSlots.length + " 张图片。");
    }
    return out;
}

/** Snapshot the final bridge inputs, including anchors consumed from ordered refs. */
function snapshotTelaInputs(input: Record<string, unknown>, media: MediaStore): LoggedInput[] {
    const result: LoggedInput[] = [];
    const add = (raw: unknown, fieldId: string, type: LoggedInput["type"], name: string) => {
        const match = typeof raw === "string" ? DATA.exec(raw) : null;
        if (!match || typeof raw !== "string") return;
        let storageKey: string | undefined;
        try { storageKey = retainRunInput(media, raw, Buffer.from(match[2], "base64"), match[1], type); }
        catch { /* A preview archive failure must not break the provider submission. */ }
        result.push({ fieldId, type, name, ...(storageKey ? { storageKey } : {}) });
    };
    for (const [key, type, name] of [["refs", "image", "参考图"], ["videos", "video", "参考视频"], ["audios", "audio", "参考音频"]] as const) {
        const entries = input[key];
        if (!Array.isArray(entries)) continue;
        entries.forEach((entry, index) => add(typeof entry === "string" ? entry : entry?.data, `${key}:${index + 1}`, type, `${name} ${index + 1}`));
    }
    add(input["first-frame"], "first-frame", "image", "首帧");
    add(input["last-frame"], "last-frame", "image", "尾帧");
    return result;
}

/** Read only this task's archived reference descriptors. Never expose inline payloads or file paths. */
export function readTelaInputSnapshot(value: unknown, media: MediaStore): LoggedInput[] | undefined {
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
        return [{ fieldId: ref.fieldId, type, name, ...(key && media.meta(key)?.mimeType.startsWith(type + "/") ? { storageKey: key } : {}) }];
    });
}

export type TelaOptions = { url: string; model?: string; key?: string };
type RemoteState = { id?: unknown; status?: string; progress?: number; error?: { message?: string } | string };

export class TelaH3 {
    private readonly active = new Map<string, AbortController>();
    private readonly base: string;
    constructor(private readonly options: TelaOptions, private readonly tasks: TaskStore, private readonly media: MediaStore,
        private readonly publish: (task: RuntimeTask) => void, private readonly pollMs = 1000) {
        const url = new URL(options.url);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new Error("Tela H3 地址必须是没有凭据或查询参数的 HTTP(S) 地址");
        }
        this.base = url.href.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1/videos";
    }

    // Probes and generation must always refer to the same immutable dispatch endpoint.
    serviceUrl() { return this.base.slice(0, -"/v1/videos".length); }

    async videoCheckpoints(): Promise<string[]> {
        const response = await this.request(this.base.replace(/\/videos$/, "/models"), { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error(`Tela 模型目录返回 HTTP ${response.status}`);
        const body = await response.json() as { data?: unknown };
        if (!Array.isArray(body.data)) throw new Error("Tela 模型目录格式无效");
        return [...new Set<string>(body.data.flatMap(row => row?.capabilities?.video === true && row.upscaler !== true
            && typeof row.id === "string" && row.id.trim() ? [row.id] : []))].sort();
    }

    run(input: Record<string, unknown>, model = TELA_H3_MODEL, checkpoint?: string, clientTaskId?: string) {
        const chosenCheckpoint = checkpoint ?? this.options.model;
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
        const taskInput = {
            ...(typeof safePrompt === "string" ? { prompt: safePrompt } : {}),
            submittedReferences: snapshotTelaInputs(submitted, this.media),
        };
        const task = clientTaskId ? this.tasks.create(clientTaskId, TELA_TASK_KIND, taskInput, params)
            : this.tasks.create(TELA_TASK_KIND, taskInput, params);
        this.update(task.id, { model, executor: "tela" });
        this.start(task.id, submitted);
        return task;
    }

    private getRemote(id: string) {
        const meta = this.tasks.events(id).findLast(x => x.type === "submitted" && x.payload.provider === "tela")?.payload;
        if (meta && meta.origin !== this.base) throw new Error("Tela 服务地址已变更，请恢复原地址后查询旧任务");
        return typeof meta?.taskId === "string" ? meta.taskId : undefined;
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

    async cancel(task: RuntimeTask) {
        if (!["queued", "running"].includes(task.status)) return task;
        let remote: string | undefined;
        try { remote = this.getRemote(task.id); } catch { return task; }
        // POST may already have been accepted. Do not report cancelled or allow an unsafe retry before we have a receipt.
        if (!remote) return this.tasks.get(task.id) ?? task;
        const endpoint = this.endpoint(remote);
        const state = await this.request(endpoint).then(res => this.state(res, "查询")).catch(() => null);
        if (state?.status !== "queued") return this.tasks.get(task.id) ?? task;
        const response = await this.request(endpoint, { method: "DELETE" }).catch(() => null);
        if (!response?.ok) return this.tasks.get(task.id) ?? task;
        const now = this.tasks.get(task.id) ?? task;
        if (!["queued", "running"].includes(now.status)) return now;
        const cancelled = this.tasks.cancel(task.id);
        this.active.get(task.id)?.abort();
        this.publish(cancelled);
        return cancelled;
    }

    close() { for (const controller of this.active.values()) controller.abort(); }

    private endpoint(id: string) { return `${this.base}/${encodeURIComponent(id)}`; }

    private request(url: string, init: RequestInit = {}) {
        const headers = new Headers(init.headers);
        if (this.options.key) headers.set("authorization", `Bearer ${this.options.key}`);
        const deadline = AbortSignal.timeout(url.endsWith("/content") ? 300_000 : 30_000);
        return fetch(url, { ...init, headers, redirect: "error", signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    }

    private async state(response: Response, step: string, hasLoraOptions = false): Promise<RemoteState> {
        const body = await response.json().catch(() => null) as RemoteState | null;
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
                this.update(id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
            }
        }).finally(() => this.active.delete(id));
    }

    private async execute(id: string, signal: AbortSignal, input?: Record<string, unknown>) {
        let remote = this.getRemote(id);
        if (!remote) {
            if (!input) throw new Error("重启前未保存 Tela 任务回执，无法确认是否已提交；请先检查 Tela 队列");
            this.update(id, { status: "running" });
            const response = await this.request(this.base, { method: "POST", signal,
                headers: { "content-type": "application/json" },
                body: JSON.stringify(input),
            }).catch(() => { throw new Error("Tela 提交结果未知；请先检查 Tela 队列，勿直接重试"); });
            const job = await this.state(response, "提交", Array.isArray(input.options));
            if (typeof job.id !== "string" || !job.id.trim()) throw new Error("Tela 未返回任务 ID；请先检查 Tela 队列");
            remote = job.id;
            this.tasks.addEvent(id, "submitted", { provider: "tela", taskId: remote, origin: this.base });
        }
        const endpoint = this.endpoint(remote);
        const deadline = Date.now() + 60 * 60_000;
        while (Date.now() < deadline) {
            let job: RemoteState | null;
            try {
                const response = await this.request(endpoint, { signal });
                if (response.status === 429 || response.status >= 500) {
                    await response.body?.cancel();
                    job = null;
                } else {
                    job = await this.state(response, "查询");
                }
            } catch (error) {
                if (signal.aborted) return;
                if (!(error instanceof TypeError) && (error as Error).name !== "TimeoutError") throw error;
                job = null;
            }
            if (!job) {
                await sleep(Math.max(2500, this.pollMs), undefined, { signal });
                continue;
            }
            if (job.status === "completed") {
                const output = await this.request(`${endpoint}/content`, { signal });
                if (!output.ok || !output.body || output.headers.get("content-type")?.split(";")[0] !== "video/mp4") {
                    throw new Error(`Tela 成片读取失败（HTTP ${output.status}，需要 MP4）`);
                }
                const stored = await this.media.storeStream(Readable.fromWeb(output.body as unknown as import("node:stream/web").ReadableStream),
                    { name: `tela-${id}.mp4`, mimeType: "video/mp4", category: "output" });
                if (signal.aborted) return;
                this.update(id, { status: "succeeded", progress: 1, result: {
                    remoteTaskId: remote, media: [{ storageKey: stored.storageKey, url: this.media.url(stored), mimeType: stored.mimeType, filename: `tela-${id}.mp4` }],
                } });
                return;
            }
            if (["cancelled", "canceled"].includes(job.status ?? "")) {
                this.publish(this.tasks.cancel(id));
                return;
            }
            if (job.status === "failed") {
                const reason = typeof job.error === "string" ? job.error : job.error?.message;
                throw new Error(`Tela 生成失败：${reason?.slice(0, 600) || "未返回原因"}`);
            }
            if (job.status !== "queued" && job.status !== "in_progress") throw new Error(`Tela 返回未知任务状态：${job.status ?? "空"}`);
            const previous = this.tasks.getState?.(id)?.progress ?? this.tasks.get(id)?.progress ?? 0;
            const reported = Number.isFinite(job.progress) ? Math.min(0.99, Math.max(0, Number(job.progress) / 100)) : 0;
            if (reported > previous) this.update(id, { progress: reported });
            await sleep(this.pollMs, undefined, { signal });
        }
        throw new Error(`Tela 等待超时；原任务 ${remote} 可能仍在执行，请先检查 Tela 队列`);
    }

    private update(id: string, patch: Parameters<TaskStore["update"]>[1]) {
        this.publish(this.tasks.update(id, patch));
    }
}
