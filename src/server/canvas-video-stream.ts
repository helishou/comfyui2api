import type { BatchHolds } from "./local-engine-batch-holds.js";

/** Shared lease key for canvas-originated consecutive video submissions. */
export const CANVAS_VIDEO_STREAM_HOLD_ID = "canvas-video-stream";
export const DEFAULT_CANVAS_VIDEO_STREAM_GAP_MS = 120_000;

export function canvasVideoStreamGapMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = Number(env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS);
    return Number.isFinite(raw) && raw >= 10_000 && raw <= 600_000 ? raw : DEFAULT_CANVAS_VIDEO_STREAM_GAP_MS;
}

export type CanvasVideoStreamStatus = {
    active: boolean;
    submissions: number;
    /** Auto continuation format for the next canvas submission: latent once consecutive, video when isolated. */
    continuationMode: "latent" | "video";
    continuationSubmissions: number;
    gapMs: number;
    lastSubmissionAt?: number;
    lastContinuationAt?: number;
    holdUntil?: number;
};

/**
 * 从画布视频提交自带的 x-canvas-video-request-id 识别连续提交。
 *
 * 单条提交不改变既有的资源归还行为；静默窗口内出现第二条不同请求时，
 * 判定为画布连续批次并登记短时批次持有，抑制段间协调归还（停引擎 / after）。
 * 之后每条提交与本地任务终态都会续期，直到最后一条之后静默窗口结束，
 * 由批次持有到期自动唤醒常规归还。仅记请求 ID 与时间戳，不留提示词或媒体。
 */
export class CanvasVideoStream {
    private readonly seen = new Map<string, number>();
    private readonly continuations = new Map<string, number>();
    private holdUntil = 0;
    private readonly gapMs: number;
    private readonly now: () => number;

    constructor(private readonly holds: BatchHolds, env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now) {
        this.gapMs = canvasVideoStreamGapMs(env);
        this.now = now;
    }

    private prune() {
        const cutoff = this.now() - this.gapMs;
        for (const [id, at] of this.seen) if (at <= cutoff) this.seen.delete(id);
        for (const [id, at] of this.continuations) if (at <= cutoff) this.continuations.delete(id);
        if (this.holdUntil && this.holdUntil <= this.now()) this.holdUntil = 0;
    }

    private renew() {
        this.holdUntil = this.now() + this.gapMs;
        this.holds.renew(CANVAS_VIDEO_STREAM_HOLD_ID, this.gapMs);
    }

    noteSubmission(requestId: string, options?: { telaContinuation?: boolean }): CanvasVideoStreamStatus {
        const at = this.now();
        this.prune();
        this.seen.set(requestId, at);
        if (options?.telaContinuation) this.continuations.set(requestId, at);
        if (this.seen.size >= 2) this.renew();
        return this.status();
    }

    noteTerminal(): void {
        this.prune();
        if (this.holdUntil) this.renew();
    }

    status(): CanvasVideoStreamStatus {
        this.prune();
        let last = 0, lastContinuation = 0;
        for (const at of this.seen.values()) if (at > last) last = at;
        for (const at of this.continuations.values()) if (at > lastContinuation) lastContinuation = at;
        return {
            active: this.holdUntil > 0,
            submissions: this.seen.size,
            continuationMode: this.seen.size >= 1 ? "latent" : "video",
            continuationSubmissions: this.continuations.size,
            gapMs: this.gapMs,
            ...(last ? { lastSubmissionAt: last } : {}),
            ...(lastContinuation ? { lastContinuationAt: lastContinuation } : {}),
            ...(this.holdUntil ? { holdUntil: this.holdUntil } : {}),
        };
    }
}
