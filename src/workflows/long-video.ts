/**
 * 视频改片（Viggle Remake Edit）的长片自动分段。
 *
 * RemakeConditioning 单次只能吃 90–345 帧（17n+5，@24fps，即 3.75–14.375 秒），
 * 源片更长时不能把 `frames` 截到上限了事——那会静默把 40 秒的片子剪成 14 秒。
 * 这里按节点本身的帧网格切段，每段各自走一次完整工作流，再拼回一条。
 *
 * 纯函数负责切段计划和分段窗口注入，便于单测；只有探帧和拼接碰 IO。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { mediaToolPath } from "../runtime/media-tools.js";

export const REMAKE_GRID = 17;
export const REMAKE_TAIL = 5;
export const REMAKE_FPS = 24;
export const REMAKE_MAX_FRAMES = 345;
export const REMAKE_MIN_FRAMES = 90;

/** 向下取到 17n+5 网格（n≥1）；小于 5 帧时返回 5。 */
export function alignRemakeFramesDown(frames: number): number {
    const total = Math.max(0, Math.round(Number(frames) || 0));
    if (total < REMAKE_TAIL + REMAKE_GRID) return REMAKE_TAIL;
    const n = Math.floor((total - REMAKE_TAIL) / REMAKE_GRID);
    return n * REMAKE_GRID + REMAKE_TAIL;
}

export type LongVideoSegment = { index: number; start: number; frames: number };
export type LongVideoPlan = {
    segments: LongVideoSegment[];
    /** 源片帧数（24fps 归一）。 */
    totalFrames: number;
    /** 因尾段不足 90 帧而被丢弃的帧数（不补帧，如实记录）。 */
    droppedFrames: number;
};

/**
 * 切段：每段 17n+5 帧、不超过 maxFrames，源片用尽为止。
 * 尾段不足 minFrames 时把上一段缩短，让末段够得着 90 帧，尽量少丢帧。
 * 总长不足 minFrames 或已在单段上限内时返回单段（调用方据此走原路径）。
 */
export function planRemakeSegments(
    totalFrames: number,
    options: { maxFrames?: number; minFrames?: number } = {},
): LongVideoPlan {
    const max = alignRemakeFramesDown(options.maxFrames ?? REMAKE_MAX_FRAMES);
    const min = Math.max(REMAKE_MIN_FRAMES, alignRemakeFramesDown(options.minFrames ?? REMAKE_MIN_FRAMES));
    const total = Math.max(0, Math.round(Number(totalFrames) || 0));
    if (!total) return { segments: [], totalFrames: total, droppedFrames: 0 };

    const aligned = alignRemakeFramesDown(total);
    if (aligned < min || total <= max) {
        const frames = Math.min(aligned >= min ? aligned : REMAKE_TAIL, max);
        const segments = aligned >= min ? [{ index: 0, start: 0, frames: Math.min(aligned, max) }] : [];
        return { segments, totalFrames: total, droppedFrames: Math.max(0, total - (segments[0]?.frames ?? 0)) };
    }

    const segments: LongVideoSegment[] = [];
    let start = 0;
    while (start < total) {
        const remaining = total - start;
        if (remaining <= max) {
            const frames = alignRemakeFramesDown(remaining);
            if (frames >= min) segments.push({ index: segments.length, start, frames });
            break;
        }
        // 直接吃满会让尾段不足 90 帧：把本段缩短到「剩余 - 90 帧」的网格值，末段才有料。
        const frames = remaining - max < min ? alignRemakeFramesDown(remaining - min) : max;
        segments.push({ index: segments.length, start, frames });
        start += frames;
    }
    const covered = segments.reduce((sum, segment) => sum + segment.frames, 0);
    return { segments, totalFrames: total, droppedFrames: Math.max(0, total - covered) };
}

type ApiNode = { class_type?: string; inputs?: Record<string, unknown> } | undefined;

/** 图里是否有 RemakeConditioning（视频改片链的判据，其它工作流零影响）。 */
export function isRemakeConditioningGraph(workflow: Record<string, unknown>): boolean {
    return Object.values(workflow).some((node) => (node as ApiNode)?.class_type === "RemakeConditioning");
}

/**
 * 把某一段的取帧窗口写进克隆图：只改喂 RemakeConditioning.source 的视频加载器，
 * 其它 VHS_LoadVideo（例如以后接入的上一段成片前缀）不受影响。
 * frames 由图内的「源帧数 → 17n+5」表达式按实际载入帧数重算，所以这里只设窗口。
 */
export function applySegmentWindow(
    workflow: Record<string, unknown>,
    segment: { start: number; frames: number },
): { workflow: Record<string, unknown>; loaders: string[] } {
    const result = JSON.parse(JSON.stringify(workflow)) as Record<string, unknown>;
    const loaders = new Set<string>();
    for (const node of Object.values(result)) {
        const item = node as ApiNode;
        if (item?.class_type !== "RemakeConditioning") continue;
        const source = item.inputs?.source;
        if (!Array.isArray(source) || typeof source[0] !== "string") continue;
        const loaderId = String(source[0]);
        const loader = result[loaderId] as ApiNode;
        if (!loader || !/LoadVideo/.test(String(loader.class_type ?? ""))) continue;
        loader.inputs = { ...(loader.inputs ?? {}) };
        loader.inputs.skip_first_frames = Math.max(0, Math.round(segment.start));
        loader.inputs.frame_load_cap = Math.max(0, Math.round(segment.frames));
        loaders.add(loaderId);
    }
    return { workflow: result, loaders: [...loaders] };
}

/** 把 data URL 视频落到临时文件；其它形式（http/media/ComfyUI 文件名）不在这里处理。 */
async function materializeInline(value: string): Promise<{ file: string; cleanup: () => Promise<void> } | null> {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value);
    if (!match) return null;
    const bytes = match[2] ? Buffer.from(match[3], "base64") : Buffer.from(decodeURIComponent(match[3]), "utf8");
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "long-video-"));
    const file = path.join(dir, `${createHash("sha1").update(bytes).digest("hex").slice(0, 12)}.mp4`);
    await fsp.writeFile(file, bytes);
    return { file, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

function run(command: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
        child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ stdout, stderr, code: code ?? 0 }));
    });
}

/** 读源片在 24fps 归一后的帧数；不是 data URL 或探不出来时返回 null（走原路径）。 */
export async function probeSourceFrames(value: string): Promise<number | null> {
    const materialized = await materializeInline(value);
    if (!materialized) return null;
    try {
        const result = await run(mediaToolPath("ffprobe"), [
            "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=r_frame_rate,nb_frames",
            "-show_entries", "format=duration",
            "-of", "json",
            materialized.file,
        ]);
        if (result.code !== 0) return null;
        const data = JSON.parse(result.stdout) as {
            streams?: Array<{ r_frame_rate?: string; nb_frames?: string }>;
            format?: { duration?: string };
        };
        const stream = data.streams?.[0];
        const nb = Number(stream?.nb_frames);
        if (Number.isFinite(nb) && nb > 0) {
            const rate = parseRate(stream?.r_frame_rate) || REMAKE_FPS;
            return Math.round((nb / rate) * REMAKE_FPS);
        }
        const duration = Number(data.format?.duration);
        if (Number.isFinite(duration) && duration > 0) return Math.round(duration * REMAKE_FPS);
        return null;
    } finally {
        await materialized.cleanup();
    }
}

function parseRate(raw: unknown): number {
    const text = String(raw ?? "");
    const match = /^(\d+)\/(\d+)$/.exec(text);
    if (match) {
        const value = Number(match[1]) / Number(match[2]);
        return Number.isFinite(value) && value > 0 ? value : 0;
    }
    const value = Number(text);
    return Number.isFinite(value) && value > 0 ? value : 0;
}

/** 把分段成品按顺序拼成一条，音轨一并接上（每段自带源音轨的对应片段）。 */
export async function concatSegmentFiles(files: string[], output: string): Promise<void> {
    const list = `${output}.txt`;
    await fsp.writeFile(list, files.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
    try {
        const copy = await run(mediaToolPath("ffmpeg"), [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", list,
            "-c", "copy", output,
        ]);
        if (copy.code === 0) return;
        const reencode = await run(mediaToolPath("ffmpeg"), [
            "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", list,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-movflags", "+faststart", output,
        ]);
        if (reencode.code !== 0) throw new Error(`分段拼接失败：${reencode.stderr.trim() || `退出码 ${reencode.code}`}`);
    } finally {
        await fsp.rm(list, { force: true });
    }
}
