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

/** 用 ffmpeg 合成 1 秒纯色 mp4；机器上没有 ffmpeg 就返回 null（调用方降级处理）。 */
async function mockMp4(engine: Engine): Promise<Buffer | null> {
    const ffmpeg = mediaToolPath("ffmpeg");
    const outDir = path.join(engine.dirs.dataDir, "tmp");
    await fsp.mkdir(outDir, { recursive: true });
    const out = path.join(outDir, `mock-${crypto.randomUUID()}.mp4`);
    const args = [
        "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=0x2b6cb0:s=320x240:d=1:r=12",
        "-pix_fmt", "yuv420p", "-c:v", "libx264", "-t", "1", out,
    ];
    const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(ffmpeg, args, { stdio: "ignore" });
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

const cache = new Map<string, Buffer>();

/** 生成并入库一个假产物，返回媒体记录（url 走 /media/{key}）。 */
export async function mockMediaFile(engine: Engine, kind: MockKind, seed = ""): Promise<MediaFile> {
    const key = `${kind}:${seed.slice(0, 64)}`;
    let bytes = cache.get(key);
    if (!bytes) {
        if (kind === "image") {
            bytes = mockPng(768, 768, seed || crypto.randomUUID());
        } else if (kind === "audio") {
            bytes = staticMockAsset("audio")?.bytes ?? mockWav(1.5);
        } else {
            // 视频优先用仓库自带 mp4；没有才现场 ffmpeg 合成；都不可用才退 PNG（会标成 image/png）
            bytes = staticMockAsset("video")?.bytes ?? (await mockMp4(engine)) ?? mockPng(640, 360, seed || "video");
        }
        cache.set(key, bytes);
    }
    const mimeType = kind === "image" ? "image/png" : kind === "audio" ? "audio/wav" : sniffVideo(bytes);
    return engine.media.store(Buffer.from(bytes), {
        mimeType,
        category: "output",
        name: `mock-${kind}${mimeType === "video/mp4" ? ".mp4" : mimeType === "audio/wav" ? ".wav" : ".png"}`,
        width: kind === "image" ? 768 : null,
        height: kind === "image" ? 768 : null,
        durationMs: kind === "audio" ? 1_500 : kind === "video" ? 1_000 : null,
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
    });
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
