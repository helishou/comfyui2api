import { createHash } from "node:crypto";

export const TELA_VIDEO_CONTINUATION_PREFIX_FRAMES = 39;
const VIDEO_DATA_URL = /^data:video\/mp4;base64,([A-Za-z0-9+/]+={0,2})$/i;

export class TelaVideoContinuationError extends Error {}

export type TelaVideoContinuation = {
    sourceVideo: string;
    sourceSha256: string;
    requestedMode: "video" | "auto";
    sourceTaskId?: string;
    sourceFrames: typeof TELA_VIDEO_CONTINUATION_PREFIX_FRAMES;
};

export type TelaVideoContinuationSummary = {
    mode: "video";
    requestedMode: "video" | "auto";
    sourceSha256: string;
    sourceTaskId?: string;
    prefixFrames: number;
    prefixSeconds: number;
    requestedFrames: number;
    outputFrames: number;
    generatedFrames: number;
    audio: "generate" | "none";
};

/** Validate the selected archived MP4 bytes before composing Tela's native `extend` option. */
export function parseTelaVideoContinuation(raw: unknown): TelaVideoContinuation {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TelaVideoContinuationError("Tela 视频续接请求必须是对象");
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).some(key => !["mode", "save_latent", "source_task_id", "source_video", "source_sha256", "source_frames"].includes(key))
        || !["video", "auto"].includes(String(value.mode ?? "auto")) || value.save_latent !== false) {
        throw new TelaVideoContinuationError("Tela 仅支持带归档视频的原生 video 续接，不接受 latent 续接");
    }
    if (typeof value.source_video !== "string") throw new TelaVideoContinuationError("Tela 视频续接缺少已选片视频");
    const match = VIDEO_DATA_URL.exec(value.source_video);
    if (!match) throw new TelaVideoContinuationError("Tela 视频续接只接受归档 MP4 data URL");
    const sourceSha256 = typeof value.source_sha256 === "string" ? value.source_sha256 : "";
    if (!/^[a-f0-9]{64}$/i.test(sourceSha256)) throw new TelaVideoContinuationError("Tela 视频续接缺少有效源视频 SHA-256");
    const actualSha256 = createHash("sha256").update(Buffer.from(match[1], "base64")).digest("hex");
    if (actualSha256 !== sourceSha256.toLowerCase()) throw new TelaVideoContinuationError("Tela 视频续接源视频 SHA-256 与已选归档不一致");
    if (value.source_frames !== TELA_VIDEO_CONTINUATION_PREFIX_FRAMES) {
        throw new TelaVideoContinuationError(`Tela 原生视频续接目前要求 ${TELA_VIDEO_CONTINUATION_PREFIX_FRAMES} 帧 AV 对齐前缀`);
    }
    const sourceTaskId = value.source_task_id;
    if (sourceTaskId !== undefined && (typeof sourceTaskId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sourceTaskId))) {
        throw new TelaVideoContinuationError("Tela 视频续接的来源任务 ID 无效");
    }
    return { sourceVideo: value.source_video, sourceSha256: actualSha256,
        requestedMode: String(value.mode ?? "auto") as "video" | "auto",
        ...(typeof sourceTaskId === "string" ? { sourceTaskId } : {}), sourceFrames: TELA_VIDEO_CONTINUATION_PREFIX_FRAMES };
}

function positiveFrames(value: unknown, label: string): number {
    const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 1 || parsed > 1024) {
        throw new TelaVideoContinuationError(`Tela 视频续接的${label}帧数无效`);
    }
    return parsed;
}

/** Tela H3 supports output lengths on the 5+17k frame grid. Select the closest
 * legal total length around prefix + requested suffix. Tela returns media that
 * includes the locked prefix; media2api post-processes continuation output
 * (color calibration + prefix crop) before archiving the final media. */
export function applyTelaVideoContinuation(input: Record<string, unknown>, continuation: TelaVideoContinuation): Record<string, unknown> & { __canvasVideoContinuation: TelaVideoContinuationSummary } {
    const seconds = input.seconds;
    const frames = input.frames;
    if (seconds !== undefined && frames !== undefined) throw new TelaVideoContinuationError("Tela 视频续接不能同时指定 seconds 和 frames");
    const requestedFrames = frames !== undefined
        ? positiveFrames(frames, "请求")
        : Math.round(Number(seconds) * 24);
    if (!Number.isFinite(requestedFrames) || requestedFrames < 17 || requestedFrames > 1024 - continuation.sourceFrames) {
        throw new TelaVideoContinuationError("Tela 视频续接要求至少 17 个生成帧，且总帧数不能超过 1024");
    }
    const rawTotal = continuation.sourceFrames + requestedFrames;
    const lower = Math.max(5, 5 + Math.floor((rawTotal - 5) / 17) * 17);
    const upper = lower + 17;
    const outputFrames = Math.abs(rawTotal - lower) <= Math.abs(upper - rawTotal) ? lower : upper;
    if (outputFrames <= continuation.sourceFrames || outputFrames > 1024) throw new TelaVideoContinuationError("Tela 视频续接没有足够的未锁定生成帧");

    const options = Array.isArray(input.options) ? input.options.filter(value => typeof value === "string") as string[] : [];
    if (options.some(option => /^extend=/i.test(option))) throw new TelaVideoContinuationError("Tela 请求已包含 extend 参数，拒绝重复续接");
    const requestedAudio = input.audio;
    if (requestedAudio !== undefined && !["generate", "none"].includes(String(requestedAudio))) {
        throw new TelaVideoContinuationError("Tela 视频续接的原生 AV 前缀不支持 audio=forced");
    }
    const audio: TelaVideoContinuationSummary["audio"] = requestedAudio === "none" ? "none" : "generate";
    options.push(`extend=${continuation.sourceVideo}:${continuation.sourceFrames}:tail${audio === "none" ? ":no-audio" : ""}`);
    const summary: TelaVideoContinuationSummary = {
        mode: "video", requestedMode: continuation.requestedMode, sourceSha256: continuation.sourceSha256,
        ...(continuation.sourceTaskId ? { sourceTaskId: continuation.sourceTaskId } : {}),
        prefixFrames: continuation.sourceFrames, prefixSeconds: continuation.sourceFrames / 24,
        requestedFrames, outputFrames, generatedFrames: outputFrames - continuation.sourceFrames, audio,
    };
    const result: Record<string, unknown> = { ...input, frames: outputFrames, options, audio,
        __canvasVideoContinuation: summary };
    delete result.seconds;
    return result as Record<string, unknown> & { __canvasVideoContinuation: TelaVideoContinuationSummary };
}
