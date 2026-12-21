import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MediaStore, RuntimeTask, RuntimeTaskEvent, TaskStore } from "../contracts.js";
import { readTaskState } from "../runtime/task-state.js";
import { concatSegmentFiles, type LongVideoPlan, type LongVideoSegment } from "./long-video.js";

export const longVideoChildId = (parentId: string, index: number) => `${parentId}-seg${index + 1}`;
const active = (state: { status: string } | null) => state?.status === "queued" || state?.status === "running";

// The local long-video creator stores the plan in BOTH places. A normal workflow
// with a similarly named user field or a canvas child is not a coordinator.
export function isLongVideoParent(task: RuntimeTask | null): boolean {
    return !!task && task.kind === "workflow" && !task.params.parentTaskId &&
        !!task.input.longVideo && !!task.params.longVideo;
}

function checkedPlan(parent: RuntimeTask): LongVideoPlan {
    const plan = parent.params.longVideo as LongVideoPlan;
    if (JSON.stringify(plan) !== JSON.stringify(parent.input.longVideo) || !Array.isArray(plan.segments)
        || plan.segments.length < 2 || !Number.isSafeInteger(plan.totalFrames)
        || !Number.isSafeInteger(plan.droppedFrames) || plan.droppedFrames < 0) throw new Error("分段计划不完整");
    let next = 0;
    for (const [i, s] of plan.segments.entries()) {
        if (!s || s.index !== i || s.start !== next || !Number.isSafeInteger(s.frames) || s.frames <= 0) throw new Error("分段顺序或帧窗口不一致");
        next += s.frames;
    }
    if (next + plan.droppedFrames !== plan.totalFrames) throw new Error("分段总帧数不一致");
    return plan;
}

// Never write credentials/query secrets into task history. Stripping them and
// guessing another URL on restart would not prove it was the same endpoint.
export function persistableComfyEndpoint(value: unknown) {
    if (typeof value !== "string") return;
    try {
        const url = new URL(value);
        if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return value;
    } catch { /* no verifiable endpoint */ }
}

export function pinnedChildReceipt(events: RuntimeTaskEvent[]) {
    const latest = events.findLast(e => e.type === "submitted");
    // Never pair the latest prompt with an older attempt's URL.
    const { promptId, comfyUrl } = latest?.payload ?? {};
    return typeof promptId === "string" && !!promptId && typeof comfyUrl === "string" && persistableComfyEndpoint(comfyUrl) ? { promptId, comfyUrl } : null;
}

type Video = { storageKey: string; mimeType: string; url?: string; filename?: string };
export type SegmentReceipt = { index: number; start: number; frames: number; taskId: string; promptId?: string; video: Video };
export function segmentReceipt(taskId: string, segment: LongVideoSegment, result: Record<string, unknown> | null): SegmentReceipt {
    const video = Array.isArray(result?.media) && result.media.find((m): m is Video => m &&
        typeof m.mimeType === "string" && m.mimeType.startsWith("video/") && typeof m.storageKey === "string" && !!m.storageKey);
    if (!video) throw new Error(`第 ${segment.index + 1} 段没有已归档的视频回执`);
    return { index: segment.index + 1, start: segment.start, frames: segment.frames, taskId, video,
        ...(typeof result?.promptId === "string" ? { promptId: result.promptId } : {}) };
}

// Common finalization for live runs and restarts. This function cannot generate or
// download anything from the provider: its only inputs are local archive receipts.
export async function assembleLongVideo(parentId: string, plan: LongVideoPlan, receipts: SegmentReceipt[], media: MediaStore, stillActive: () => boolean) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "long-video-run-"));
    try {
        const files = [];
        for (const receipt of receipts) {
            if (!stillActive()) return null;
            const file = path.join(dir, `seg-${receipt.index}.mp4`);
            const archived = media.meta(receipt.video.storageKey);
            if (!archived?.mimeType.startsWith("video/") || !archived.bytes) throw new Error(`第 ${receipt.index} 段的本地视频不可用`);
            // Copy from the media store's own path; never trust a path from task input.
            await fs.copyFile(archived.filePath, file);
            if ((await fs.stat(file)).size !== archived.bytes) throw new Error(`第 ${receipt.index} 段的本地视频长度不一致`);
            files.push(file);
        }
        if (!stillActive()) return null;
        const combined = path.join(dir, "combined.mp4");
        await concatSegmentFiles(files, combined);
        if (!stillActive()) return null;
        const filename = `long-video-${parentId}.mp4`;
        // A crash after storing the combined file, before committing parent
        // success, can replay this local step. Reuse its content-specific key.
        const fingerprint = createHash("sha256").update(JSON.stringify([parentId, receipts.map(r => [r.index, r.start, r.frames, r.video.storageKey])])).digest("hex");
        const stored = await media.storeStream(createReadStream(combined), { storageKey: "output:long-video-" + fingerprint,
            name: filename, mimeType: "video/mp4", category: "output" });
        if (!stillActive()) return null;
        return {
            media: [{ url: media.url(stored), storageKey: stored.storageKey, mimeType: stored.mimeType, filename },
                ...receipts.map(r => ({ ...r.video, segment: r.index, start: r.start, frames: r.frames }))],
            segments: receipts.map(({ video, ...r }) => r),
            longVideo: { totalFrames: plan.totalFrames, segments: plan.segments.length, droppedFrames: plan.droppedFrames, keptSourceAudio: true },
        };
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

/** One process-start snapshot, plus notifications for its exact, still-open children.
 * No editor graph, source data or original preprocessing configuration was persisted,
 * so a missing segment is never permission to submit it (or to rerun the parent). */
export function createLongVideoRecovery(tasks: TaskStore, media: MediaStore, onTerminal: (task: RuntimeTask) => void) {
    const waiting = new Set<string>(), joining = new Map<string, Promise<void>>();
    let closed = false;
    function reconcile(id: string): Promise<void> {
        if (closed) return Promise.resolve();
        const inflight = joining.get(id);
        if (inflight) return inflight;
        const parent = tasks.get(id);
        if (!parent || !isLongVideoParent(parent) || !active(parent)) { waiting.delete(id); return Promise.resolve(); }
        const receipts: SegmentReceipt[] = [];
        const open = () => !closed && active(readTaskState(tasks, id));
        function stop(error: unknown) {
            waiting.delete(id);
            if (open()) onTerminal(tasks.update(id, { status: "failed", error: `长片恢复需核对：${error instanceof Error ? error.message : String(error)}。已保留分段回执，未重新提交生成。`,
                result: { ...(parent?.result || {}), longVideoRecovery: { state: "needs_review", receipts } } }));
        }
        try {
            const plan = checkedPlan(parent);
            // Retention can prune an already archived child while the parent is
            // still running. Require its success tombstone AND an exact checkpoint.
            const checkpoints = new Map(tasks.events(id).filter(e => e.type === "long_video_segment_ready")
                .map(e => [e.payload.taskId, e.payload]));
            let waitingOn: string | undefined;
            for (const s of plan.segments) {
                const childId = longVideoChildId(id, s.index), child = tasks.get(childId);
                const saved = checkpoints.get(childId);
                if (!child && saved && saved.index === s.index + 1 && saved.start === s.start && saved.frames === s.frames
                    && tasks.getTombstone(childId)?.terminalStatus === "succeeded") {
                    receipts.push(segmentReceipt(childId, s, { media: [saved.video], promptId: saved.promptId }));
                    continue;
                }
                if (!child || child.kind !== "workflow" || child.params.parentTaskId !== id) throw new Error(`第 ${s.index + 1} 段缺少可核对的所属任务`);
                if (active(child) && pinnedChildReceipt(tasks.events(child.id))) {
                    waitingOn = child.id;
                    // The original loop submitted sequentially. Later segments may
                    // not exist yet. Recheck from disk after this child finishes.
                    break;
                }
                if (child.status !== "succeeded") throw new Error(`第 ${s.index + 1} 段状态为 ${child.status}，无已确认的完整产物`);
                receipts.push(segmentReceipt(childId, s, child.result));
            }
            if (waitingOn) {
                waiting.add(id);
                tasks.update(id, { result: { ...parent.result, longVideoRecovery: { state: "waiting_for_child", taskId: waitingOn, receipts } } });
                return Promise.resolve();
            }
            waiting.delete(id);
            const done = assembleLongVideo(id, plan, receipts, media, open)
                .then(result => { if (result && open()) onTerminal(tasks.update(id, { status: "succeeded", progress: 1, error: null, result })); })
                .catch(stop).finally(() => joining.delete(id));
            joining.set(id, done);
            return done;
        } catch (error) { stop(error); return Promise.resolve(); }
    }
    return {
        reconcile,
        childTerminal(task: RuntimeTask) {
            const id = task.params.parentTaskId;
            if (typeof id === "string" && waiting.has(id)) void reconcile(id);
        },
        close() { closed = true; waiting.clear(); },
    };
}
