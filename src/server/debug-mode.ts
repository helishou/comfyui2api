/**
 * 调试模式（mock）：引擎对外收到的生成请求不再打显卡，直接回可用的假产物。
 *
 * 用途：前端/画布联调时不想排 ComfyUI 队列，或者机器上没有模型。
 * 开关落在 runtime_settings 的 `debug.mock`，控制面 /api/debug 读写；
 * 每次走 mock 都写一行 JSONL 到 `<dataDir>/debug-mock.log`，控制面可读回。
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import type { MediaFile } from "../contracts.js";
import type { Engine } from "./engine.js";
import { mediaToolPath } from "../runtime/media-tools.js";
import { parseSize, resolveImageSize } from "./standard-params.js";

export type MockKind = "image" | "video" | "audio" | "text";

export type DebugState = {
    /** 打开后 /v1 生成类请求一律回 mock，不提交 ComfyUI */
    enabled: boolean;
    /** 人为延迟（毫秒），用来复现前端的 loading / 超时分支 */
    delayMs: number;
    updatedAt: string | null;
};

export type MockLogEntry = {
    at: string;
    kind: MockKind | "other";
    path: string;
    model: string | null;
    taskId: string | null;
    bytes: number;
    prompt: string | null;
    errored: string | null;
};

const SETTING_KEY = "debug.mock";
const LOG_FILE = "debug-mock.log";
const MAX_LOG_LINES = 5_000;

function logPath(engine: Engine): string {
    return path.join(engine.dirs.dataDir, LOG_FILE);
}

/** 仓库自带的假素材（assets/mock/）：新克隆也有，不靠 ffmpeg 现合成。 */
function staticMockAsset(kind: "video" | "audio"): { bytes: Buffer; mimeType: string } | null {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../assets/mock", kind === "video" ? "video.mp4" : "audio.wav");
    try {
        const bytes = fs.readFileSync(file);
        return { bytes, mimeType: kind === "video" ? "video/mp4" : "audio/wav" };
    } catch {
        return null;
    }
}

export function debugState(engine: Engine): DebugState {
    const raw = engine.settings.get(SETTING_KEY) as { enabled?: boolean; delayMs?: number; updatedAt?: string } | null;
    return {
        enabled: Boolean(raw?.enabled),
        delayMs: Number.isFinite(raw?.delayMs) ? Math.max(0, Math.min(Number(raw?.delayMs), 30_000)) : 0,
        updatedAt: raw?.updatedAt ?? null,
    };
}

export function setDebugState(engine: Engine, patch: { enabled?: boolean; delayMs?: number }): DebugState {
    const current = debugState(engine);
    const next: DebugState = {
        enabled: patch.enabled ?? current.enabled,
        delayMs: patch.delayMs === undefined ? current.delayMs : Math.max(0, Math.min(Number(patch.delayMs) || 0, 30_000)),
        updatedAt: new Date().toISOString(),
    };
    engine.settings.set(SETTING_KEY, next);
    // 开关本身也要留痕：不然「刚才怎么全返回假数据」无从查起
    appendLog(engine, { at: next.updatedAt ?? new Date().toISOString(), kind: "other", path: "/api/debug", model: null, taskId: null, bytes: 0, prompt: null, errored: null }, `调试模式 → ${next.enabled ? "开" : "关"}（delay ${next.delayMs}ms）`);
    return next;
}

export function isMocked(engine: Engine): boolean {
    return debugState(engine).enabled;
}

export async function mockDelay(engine: Engine): Promise<void> {
    const { delayMs } = debugState(engine);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}

/* ---------------------------------------------------------------- 假产物 */

function crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of buffer) {
        crc ^= byte;
        for (let i = 0; i < 8; i += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
}

/** 纯手写的 PNG 编码：不引依赖，尺寸/配色由 seed 决定。 */
export function mockPng(width: number, height: number, seed: string): Buffer {
    const digest = crypto.createHash("sha256").update(seed).digest();
    const base = [digest[0] ?? 0, digest[1] ?? 0, digest[2] ?? 0];
    const stripes = 8 + (digest[3] ?? 0) % 24;
    const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // truecolor RGB
    const raw = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y += 1) {
        const rowStart = y * (width * 3 + 1);
        raw[rowStart] = 0; // filter: none
        for (let x = 0; x < width; x += 1) {
            const band = Math.floor((x + y) / Math.max(4, Math.floor(width / stripes))) % 2;
            const voronoi = ((x * 7 + y * 13) % 32) - 16;
            const r = base[0] + (band ? 90 : -40) + voronoi;
            const g = base[1] + (band ? -30 : 70) + voronoi;
            const b = base[2] + (band ? 60 : 10) - voronoi;
            const at = rowStart + 1 + x * 3;
            raw[at] = Math.max(0, Math.min(255, r));
            raw[at + 1] = Math.max(0, Math.min(255, g));
            raw[at + 2] = Math.max(0, Math.min(255, b));
        }
    }
    return Buffer.concat([
        signature,
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", deflateSync(raw, { level: 6 })),
        pngChunk("IEND", Buffer.alloc(0)),
    ]);
}

/** 1 秒 440Hz 正弦波 WAV（16bit 单声道），无依赖。 */
export function mockWav(seconds = 1, frequency = 440): Buffer {
    const sampleRate = 22_050;
    const total = Math.floor(sampleRate * seconds);
    const data = Buffer.alloc(total * 2);
    for (let i = 0; i < total; i += 1) {
        const envelope = Math.min(1, i / 800) * Math.min(1, (total - i) / 800);
        const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.3 * envelope;
        data.writeInt16LE(Math.round(value * 32_767), i * 2);
    }
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "ascii");
    header.writeUInt32LE(36 + data.length, 4);
    header.write("WAVE", 8, "ascii");
    header.write("fmt ", 12, "ascii");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "ascii");
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
}

const MOCK_VIDEO_FPS = 24;

/** 用 ffmpeg 合成指定分辨率/秒数的纯色 mp4；机器上没有 ffmpeg 就返回 null（调用方降级处理）。 */
async function mockMp4(engine: Engine, width: number, height: number, seconds: number): Promise<Buffer | null> {
    const ffmpeg = mediaToolPath("ffmpeg");
    const outDir = path.join(engine.dirs.dataDir, "tmp");
    await fsp.mkdir(outDir, { recursive: true });
    const out = path.join(outDir, `mock-${crypto.randomUUID()}.mp4`);
    const frames = Math.max(1, Math.round(seconds * MOCK_VIDEO_FPS));
    const args = [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", `color=c=0x2b6cb0:s=${width}x${height}:d=${(frames / MOCK_VIDEO_FPS).toFixed(6)}:r=${MOCK_VIDEO_FPS}`,
        "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "51",
        "-frames:v", String(frames), "-an", "-movflags", "+faststart", out,
    ];
    const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(ffmpeg, args, { stdio: "ignore", windowsHide: true });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
    });
    if (!ok) return null;
    try {
        return await fsp.readFile(out);
    } finally {
        await fsp.unlink(out).catch(() => undefined);
    }
}

const DEFAULT_IMAGE_SIZE = { width: 768, height: 768 };
type ImageSize = { width: number; height: number };

/** mock 图也按请求尺寸出：上游（影策等）会核对参考图画幅，永远回 768×768 会被判 1:1 而丢弃。 */
function clampImageSize(width: number, height: number): ImageSize {
    const clamp = (value: number) => Math.max(16, Math.min(Math.round(value) || DEFAULT_IMAGE_SIZE.width, 4096));
    return { width: clamp(width), height: clamp(height) };
}

// 分辨率档位只放大缩小假图的像素总量，不改宽高比；档位名与画布/影策一致（1k / 1.5k / 2k / 4k）。
const TIER_PIXELS: Record<string, number> = { "1k": 1_048_576, "1.5k": 2_359_296, "2k": 4_194_304, "4k": 8_294_400 };
// 常用比例的档位标准尺寸，与画布/影策的像素预设表逐项一致；命中就直接用，避免取整把比例算歪。
const TIER_STANDARD_SIZES: Record<string, string[]> = {
    "1:1": ["1024x1024", "2048x2048", "2880x2880"],
    "16:9": ["1824x1024", "2752x1536", "3840x2160"],
    "9:16": ["1024x1824", "1536x2752", "2160x3840"],
    "4:3": ["1360x1024", "2304x1728", "3264x2448"],
    "3:4": ["1024x1360", "1728x2304", "2448x3264"],
    "3:2": ["1536x1024", "2496x1664", "3504x2336"],
    "2:3": ["1024x1536", "1664x2496", "2336x3504"],
    "4:5": ["1024x1280", "1792x2240", "2560x3200"],
    "5:4": ["1280x1024", "2240x1792", "3200x2560"],
    "21:9": ["2048x878", "3136x1344", "3808x1632"],
};
const TIER_STANDARD_INDEX: Record<string, number> = { "1k": 0, "2k": 1, "4k": 2 };

/** 请求里的分辨率档位：resolution / imageResolution 都认，认不出的值当作没给。 */
function mockResolutionTier(request: Record<string, unknown>): string {
    for (const key of ["resolution", "imageResolution", "image_resolution"]) {
        const raw = request[key];
        if (typeof raw !== "string") continue;
        const tier = raw.trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(TIER_PIXELS, tier)) return tier;
    }
    return "";
}

/** 按档位像素总量把比例折成宽高（16 的倍数、最长边 ≤ 3840），并挑宽高比误差最小的一组。 */
function fitRatioToTier(widthRatio: number, heightRatio: number, tier: string): ImageSize {
    const pixels = TIER_PIXELS[tier] ?? TIER_PIXELS["1k"];
    const base = Math.sqrt(pixels / (widthRatio * heightRatio));
    const target = widthRatio / heightRatio;
    let best = clampImageSize(widthRatio, heightRatio);
    let bestError = Infinity;
    for (let step = -3; step <= 3; step += 1) {
        const height = Math.max(16, Math.round((heightRatio * base) / 16) * 16 + step * 16);
        const width = Math.max(16, Math.round((height * target) / 16) * 16);
        if (Math.max(width, height) > 3840) continue;
        if (width * height > pixels) continue;
        const error = Math.abs(width / height - target);
        // 宽高比误差相同时取面积更大的一组，避免「2K 只出 2000×2000」这种取整先到的结果。
        if (error < bestError - 1e-9 || (Math.abs(error - bestError) <= 1e-9 && width * height > best.width * best.height)) {
            best = { width, height };
            bestError = error;
        }
    }
    return best;
}

/**
 * 从生成请求里取图片尺寸：像素 WxH → 比例 W:H（有档位按档位像素、没有折约 1MP）→ 直接宽高 → 默认 768×768。
 * 只给档位不给尺寸时按该档位出方图，避免「选了 2K 却拿到 768×768」。
 */
export function mockImageSize(request: Record<string, unknown>): ImageSize {
    const tier = mockResolutionTier(request);
    const raw = request.size;
    if (typeof raw === "string") {
        const pixel = parseSize(raw);
        if (pixel) return clampImageSize(pixel.width, pixel.height);
        const ratio = /^\s*(\d{1,3})\s*[:：]\s*(\d{1,3})\s*$/.exec(raw);
        if (ratio) {
            const w = Number(ratio[1]);
            const h = Number(ratio[2]);
            if (w > 0 && h > 0) {
                const index = TIER_STANDARD_INDEX[tier];
                const standard = index === undefined ? undefined : TIER_STANDARD_SIZES[`${w}:${h}`]?.[index];
                if (standard) {
                    const [width, height] = standard.split("x").map(Number);
                    return clampImageSize(width, height);
                }
                if (tier) return fitRatioToTier(w, h, tier);
                const scale = Math.sqrt(1_000_000 / (w * h));
                return clampImageSize(Math.max(16, Math.round((w * scale) / 16) * 16), Math.max(16, Math.round((h * scale) / 16) * 16));
            }
        }
    }
    const width = Number(request.width);
    const height = Number(request.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) return clampImageSize(width, height);
    if (tier) return fitRatioToTier(1, 1, tier);
    return { ...DEFAULT_IMAGE_SIZE };
}

const VIDEO_DEFAULT_SIZE: ImageSize = { width: 1280, height: 720 };
const VIDEO_DEFAULT_SECONDS = 6;
const VIDEO_MAX_SECONDS = 120;
const AUDIO_DEFAULT_SECONDS = 1.5;

export type MockMediaSpec = { width?: number; height?: number; seconds?: number };
export type MockVideoSpec = { width: number; height: number; seconds: number };

/** 视频编码（yuv420p / libx264）要求宽高为偶数；请求本来就是 16/32 的倍数时原样保留。 */
function evenDimension(value: number, fallback: number): number {
    const rounded = Math.round(Number(value));
    if (!Number.isFinite(rounded) || rounded <= 0) return fallback;
    const bounded = Math.max(16, Math.min(3840, rounded));
    return bounded % 2 === 0 ? bounded : Math.min(3840, bounded + 1);
}

function positiveNumber(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
    if (typeof value === "string" && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
}

/**
 * mock 视频的规格：从生成请求里解出分辨率与秒数，让假产物本身就跟请求一致。
 * 分辨率沿用标准 size 解析（WxH / 比例 / 档位 / width+height），没有就按 1280×720；
 * 秒数认 seconds / duration，其次 frames ÷ fps（默认 24），都没有按 6 秒（Tela 默认）。
 */
export function mockVideoSpec(request: Record<string, unknown>): MockVideoSpec {
    const size = resolveImageSize(request) ?? VIDEO_DEFAULT_SIZE;
    let seconds = positiveNumber(request.seconds) ?? positiveNumber(request.duration);
    if (seconds === null) {
        const frames = positiveNumber(request.frames);
        const fps = positiveNumber(request.fps) ?? MOCK_VIDEO_FPS;
        if (frames !== null) seconds = frames / fps;
    }
    const clamped = Math.max(1 / MOCK_VIDEO_FPS, Math.min(VIDEO_MAX_SECONDS, seconds ?? VIDEO_DEFAULT_SECONDS));
    return {
        width: evenDimension(size.width, VIDEO_DEFAULT_SIZE.width),
        height: evenDimension(size.height, VIDEO_DEFAULT_SIZE.height),
        seconds: Math.round(clamped * 1000) / 1000,
    };
}

/** 从 WAV 头的 data 块与 byteRate 算真实时长，静态假音频也如实写进元数据。 */
function wavDurationMs(bytes: Buffer): number | null {
    if (bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF") return null;
    const byteRate = bytes.readUInt32LE(28);
    if (!byteRate) return null;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const id = bytes.toString("ascii", offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        if (id === "data") return Math.round((Math.min(size, bytes.length - offset - 8) / byteRate) * 1000);
        offset += 8 + size + (size % 2);
    }
    return null;
}

const cache = new Map<string, Buffer>();

/** 生成并入库一个假产物，返回媒体记录（url 走 /media/{key}）。 */
export async function mockMediaFile(engine: Engine, kind: MockKind, seed = "", spec?: MockMediaSpec): Promise<MediaFile> {
    const imageSize = kind === "image" ? clampImageSize(spec?.width ?? DEFAULT_IMAGE_SIZE.width, spec?.height ?? DEFAULT_IMAGE_SIZE.height) : null;
    const videoSpec: MockVideoSpec | null = kind === "video"
        ? mockVideoSpec({
            ...(spec?.width !== undefined ? { width: spec.width } : {}),
            ...(spec?.height !== undefined ? { height: spec.height } : {}),
            ...(spec?.seconds !== undefined ? { seconds: spec.seconds } : {}),
        })
        : null;
    const audioSeconds = kind === "audio"
        ? Math.max(0.1, Math.min(VIDEO_MAX_SECONDS, spec?.seconds ?? AUDIO_DEFAULT_SECONDS))
        : null;

    const cacheKey = imageSize
        ? `${imageSize.width}x${imageSize.height}:${seed.slice(0, 64)}`
        : videoSpec
            ? `${videoSpec.width}x${videoSpec.height}:${videoSpec.seconds}s:${seed.slice(0, 64)}`
            : audioSeconds !== null
                ? `${audioSeconds}s:${seed.slice(0, 64)}`
                : seed.slice(0, 64);
    const key = `${kind}:${cacheKey}`;
    let bytes = cache.get(key);
    let generatedVideo = false;
    let generatedAudio = false;
    if (!bytes) {
        if (kind === "image") {
            bytes = mockPng(imageSize!.width, imageSize!.height, seed || crypto.randomUUID());
        } else if (kind === "audio") {
            // 指定了秒数就现合成对应时长的 WAV；没指定沿用仓库自带假音频。
            generatedAudio = spec?.seconds !== undefined;
            bytes = generatedAudio ? mockWav(audioSeconds!) : staticMockAsset("audio")?.bytes ?? mockWav(audioSeconds!);
        } else {
            // 视频优先按请求的分辨率/秒数现场合成；ffmpeg 不可用才退静态假 mp4，再不行退 PNG。
            const synthesized = await mockMp4(engine, videoSpec!.width, videoSpec!.height, videoSpec!.seconds);
            generatedVideo = synthesized !== null;
            bytes = synthesized ?? staticMockAsset("video")?.bytes ?? mockPng(videoSpec!.width, videoSpec!.height, seed || "video");
        }
        cache.set(key, bytes);
    }
    const mimeType = kind === "image" ? "image/png" : kind === "audio" ? "audio/wav" : sniffVideo(bytes);
    // 合成失败退到静态素材/PNG 时如实填实际规格，不把请求尺寸写成不存在的事实。
    const isMp4 = mimeType === "video/mp4";
    const fallbackMp4 = kind === "video" && isMp4 && !generatedVideo;
    return engine.media.store(Buffer.from(bytes), {
        mimeType,
        category: "output",
        name: `mock-${kind}${isMp4 ? ".mp4" : mimeType === "audio/wav" ? ".wav" : ".png"}`,
        width: kind === "image"
            ? imageSize!.width
            : kind === "video"
                ? (fallbackMp4 ? 320 : videoSpec!.width)
                : null,
        height: kind === "image"
            ? imageSize!.height
            : kind === "video"
                ? (fallbackMp4 ? 240 : videoSpec!.height)
                : null,
        durationMs: kind === "image"
            ? null
            : kind === "audio"
                ? (generatedAudio ? Math.round(audioSeconds! * 1000) : wavDurationMs(bytes) ?? Math.round(audioSeconds! * 1000))
                : isMp4
                    ? (fallbackMp4 ? 1_000 : Math.round(videoSpec!.seconds * 1000))
                    : null,
    });
}

function sniffVideo(bytes: Buffer): string {
    const head = bytes.subarray(0, 12);
    if (head.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
    return "image/png";
}

/* ---------------------------------------------------------------- 日志 */

function appendLog(engine: Engine, entry: MockLogEntry, note?: string): void {
    const line = JSON.stringify({ ...entry, note: note ?? null });
    try {
        fs.mkdirSync(engine.dirs.dataDir, { recursive: true });
        fs.appendFileSync(logPath(engine), `${line}\n`, "utf8");
        console.log(`[mock] ${entry.path} model=${entry.model ?? "-"} bytes=${entry.bytes}${note ? ` ${note}` : ""}`);
        trimIfHuge(engine);
    } catch (error) {
        console.error("[mock] 写调试日志失败:", (error as Error).message);
    }
}

function trimIfHuge(engine: Engine): void {
    const file = logPath(engine);
    const stat = fs.statSync(file);
    if (stat.size < 8 * 1024 * 1024) return;
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    fs.writeFileSync(file, `${lines.slice(-MAX_LOG_LINES).join("\n")}\n`, "utf8");
}

/** 记录一次 mock 命中（生成类请求在返回前调用）。 */
export function recordMock(
    engine: Engine,
    entry: { kind: MockKind | "other"; path: string; model?: string | null; taskId?: string | null; bytes?: number; prompt?: string | null; errored?: string | null },
    note?: string,
): void {
    appendLog(engine, {
        at: new Date().toISOString(),
        kind: entry.kind,
        path: entry.path,
        model: entry.model ?? null,
        taskId: entry.taskId ?? null,
        bytes: entry.bytes ?? 0,
        prompt: entry.prompt ? entry.prompt.slice(0, 200) : null,
        errored: entry.errored ?? null,
    }, note);
}

export function readMockLog(engine: Engine, limit = 200): { entries: MockLogEntry[]; total: number; path: string } {
    const file = logPath(engine);
    let lines: string[] = [];
    try {
        lines = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    } catch {
        return { entries: [], total: 0, path: file };
    }
    const entries: MockLogEntry[] = [];
    for (const line of lines.slice(-limit).reverse()) {
        try {
            entries.push(JSON.parse(line) as MockLogEntry);
        } catch {
            // 半行/损坏行直接跳过，不因为日志坏了拖垮控制面
        }
    }
    return { entries, total: lines.length, path: file };
}

export async function clearMockLog(engine: Engine): Promise<void> {
    await fsp.rm(logPath(engine), { force: true });
}
