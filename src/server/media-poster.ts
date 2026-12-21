import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import type { Engine } from "./engine.js";
import { mediaToolPath } from "../runtime/media-tools.js";

/**
 * 视频产物的首帧封面。
 *
 * 控制台的生成日志要显示「产物预览」：图片直接当缩略图，视频不能只给一个 #1 链接。
 * 直接挂 <video preload="metadata"> 在部分浏览器/无 Range 支持的静态服里拿不到首帧
 * （readyState 一直是 0），所以这里用 ffmpeg 抽一帧 PNG 出来，前端当普通图片用，
 * 任何浏览器都能显示。抽帧结果按 storageKey 缓存在内存与数据目录，重启后复用。
 */

const cache = new Map<string, Promise<Buffer | null>>();
const POSTER_WIDTH = 640;

async function runFfmpeg(args: string[]): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(mediaToolPath("ffmpeg"), args, { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
            if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        child.once("error", (error) => reject(new Error(`ffmpeg 启动失败：${error.message}`)));
        child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg 失败（${code}）：${stderr.trim().slice(0, 600)}`))));
    });
}

function posterPath(engine: Engine, storageKey: string) {
    return path.join(engine.dirs.dataDir, "cache", "posters", `${storageKey.replace(/[^a-zA-Z0-9._-]+/g, "_")}.png`);
}

export function forgetVideoPoster(engine: Engine, storageKey: string): void {
    const pending = cache.get(storageKey);
    cache.delete(storageKey);
    // Let an in-flight ffmpeg writer finish before dropping its cached thumbnail.
    void Promise.resolve(pending).catch(() => null).then(() => fs.rm(posterPath(engine, storageKey), { force: true })).catch(() => {});
}

async function renderPoster(engine: Engine, storageKey: string): Promise<Buffer | null> {
    const meta = engine.media.meta(storageKey);
    if (!meta || !String(meta.mimeType ?? "").startsWith("video/")) return null;
    const cachedFile = posterPath(engine, storageKey);
    try {
        return await fs.readFile(cachedFile);
    } catch {
        /* 没缓存就现抽 */
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comfyui2api-poster-"));
    const output = path.join(dir, "poster.png");
    try {
        // ffmpeg can seek within the registered local archive directly.
        // Copying its full contents into a Buffer for each cold thumbnail can exhaust memory.
        await runFfmpeg([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            // The archive is a single local video, never a playlist or network source.
            "-protocol_whitelist", "file",
            "-format_whitelist", "mov,matroska,avi,asf,flv,mpeg,mpegts,mpegvideo,ogg,h264,hevc,av1,ivf,m4v",
            // MOV external data references are disabled by default. Do not pass
            // its private option here: non-MOV demuxers would reject valid WebM.
            "-ss",
            "0.4",
            "-i",
            meta.filePath,
            "-frames:v",
            "1",
            "-vf",
            `scale='min(${POSTER_WIDTH},iw)':-2`,
            output,
        ]);
        const bytes = await fs.readFile(output);
        await fs.mkdir(path.dirname(cachedFile), { recursive: true }).catch(() => undefined);
        await fs.writeFile(cachedFile, bytes).catch(() => undefined);
        return bytes;
    } catch {
        return null;
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/** 取视频首帧 PNG；非视频或抽帧失败返回 null（前端退回到 <video> / 编号）。 */
export function videoPoster(engine: Engine, storageKey: string): Promise<Buffer | null> {
    if (!engine.media.meta(storageKey)?.mimeType.startsWith("video/")) return Promise.resolve(null);
    const hit = cache.get(storageKey);
    if (hit) return hit;
    const pending = renderPoster(engine, storageKey);
    cache.set(storageKey, pending);
    // 抽帧失败不要一直记住，下次请求可以重试。
    pending.then((bytes) => {
        if (!bytes) cache.delete(storageKey);
    }).catch(() => cache.delete(storageKey));
    return pending;
}
