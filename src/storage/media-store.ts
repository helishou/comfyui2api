import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { MediaCategory, MediaFile, MediaStats, MediaStore, NamedMedia } from "../contracts.js";
import { engineDirs } from "../dirs.js";
import { needsProbe, probeMedia } from "../runtime/media-tools.js";
import { nowIso, type EngineDatabase } from "./database.js";

const EXT_BY_MIME: Record<string, string> = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
    "audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/flac": ".flac", "audio/ogg": ".ogg",
};

/** 只用前 64 字节判型：服务端拿不到 Content-Type 时的兜底。 */
export function sniffMimeType(prefix: Buffer): string | null {
    if (prefix.length >= 8 && prefix.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (prefix.length >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return "image/jpeg";
    if (prefix.length >= 12 && prefix.subarray(0, 4).toString("latin1") === "RIFF" && prefix.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    if (prefix.length >= 4 && prefix.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
    if (prefix.length >= 12 && prefix.subarray(4, 8).toString("latin1") === "ftyp") return "video/mp4";
    if (prefix.length >= 12 && prefix.subarray(0, 4).toString("latin1") === "RIFF" && prefix.subarray(8, 12).toString("latin1") === "WAVE") return "audio/wav";
    if (prefix.length >= 3 && prefix.subarray(0, 3).toString("latin1") === "ID3") return "audio/mpeg";
    return null;
}

type MediaRow = {
    storage_key: string; file_path: string; mime_type: string; bytes: number;
    width: number | null; height: number | null; duration_ms: number | null;
    sha256: string | null; created_at: string;
};

function toMedia(row: MediaRow): MediaFile {
    return {
        storageKey: row.storage_key, filePath: row.file_path, mimeType: row.mime_type,
        bytes: row.bytes, width: row.width, height: row.height, durationMs: row.duration_ms,
        createdAt: row.created_at, sha256: row.sha256,
    };
}

/**
 * 媒体记录里写死的是绝对路径。数据目录从 ~/.media-engine 改名后，旧行仍指向旧址，
 * /media 读文件会 500。只在新位置已存在同名文件时改路径，不丢记录、不瞎猜。
 */
export function repairMediaFilePaths(db: EngineDatabase, legacyRoot: string, currentRoot: string): number {
    if (path.resolve(legacyRoot) === path.resolve(currentRoot)) return 0;
    const rows = db.prepare("SELECT storage_key, file_path FROM media_files").all() as Array<{ storage_key: string; file_path: string }>;
    let fixed = 0;
    for (const row of rows) {
        const oldPath = row.file_path;
        if (!oldPath || !oldPath.toLowerCase().startsWith(legacyRoot.toLowerCase())) continue;
        const relative = path.relative(legacyRoot, oldPath);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
        const next = path.join(currentRoot, relative);
        if (!fs.existsSync(next)) continue;
        db.prepare("UPDATE media_files SET file_path = ? WHERE storage_key = ?").run(next, row.storage_key);
        fixed += 1;
    }
    if (fixed) console.warn(`[media-store] 已校正 ${fixed} 条旧媒体文件路径 → ${currentRoot}`);
    return fixed;
}

/** 独立服务的媒体库：内容落在 mediaDir/<category>/，元数据落在 media_files 表。 */
export function createEngineMediaStore(db: EngineDatabase): MediaStore {
    const mediaRoot = () => engineDirs().mediaDir;

    // 老数据目录改名后，media_files.file_path 可能是旧址；初始化时校正一次。
    repairMediaFilePaths(db, path.join(os.homedir(), ".media-engine", "runtime-media"), mediaRoot());

    function rowFor(storageKey: string) {
        return db.prepare("SELECT * FROM media_files WHERE storage_key = ?").get(storageKey) as MediaRow | undefined;
    }

    function record(file: MediaFile, name?: string) {
        db.prepare(`INSERT INTO media_files (storage_key, file_path, mime_type, bytes, width, height, duration_ms, sha256, created_at, original_name)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(storage_key) DO UPDATE SET file_path = excluded.file_path, bytes = excluded.bytes,
                        mime_type = excluded.mime_type, width = excluded.width, height = excluded.height,
                        duration_ms = excluded.duration_ms, sha256 = excluded.sha256,
                        original_name = COALESCE(excluded.original_name, media_files.original_name)`)
            .run(file.storageKey, file.filePath, file.mimeType, file.bytes, file.width, file.height, file.durationMs, file.sha256 ?? null, file.createdAt, name?.split(/[\\/]/).pop()?.slice(0, 255) || null);
    }

    function targetPath(storageKey: string, category: MediaCategory, mimeType: string) {
        const dir = path.join(mediaRoot(), category);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const name = storageKey.split(":").slice(1).join(":") || crypto.randomUUID();
        return path.join(dir, `${name}${EXT_BY_MIME[mimeType] ?? ""}`);
    }

    async function statsFor(filePath: string, mimeType: string, given?: MediaStats) {
        const stats: MediaStats = { width: given?.width ?? null, height: given?.height ?? null, durationMs: given?.durationMs ?? null };
        if ((stats.width == null || stats.height == null || stats.durationMs == null) && needsProbe(mimeType)) {
            const probe = await probeMedia(filePath).catch(() => null);
            if (probe) {
                stats.width = stats.width ?? probe.width ?? null;
                stats.height = stats.height ?? probe.height ?? null;
                stats.durationMs = stats.durationMs ?? (probe.durationMs == null ? null : Math.round(probe.durationMs));
            }
        }
        if ((stats.width == null || stats.height == null) && /^image\/(png|jpe?g|webp|gif|avif)$/i.test(mimeType)) {
            // Read image metadata only on ingestion, never on a detail-page refresh.
            const header = await import("sharp").then(({ default: sharp }) => sharp(filePath).metadata()).catch(() => null);
            if (header?.width && header?.height) {
                stats.width ??= header.width; stats.height ??= header.pageHeight ?? header.height;
            }
        }
        return stats;
    }

    return {
        store(data: Buffer, options) {
            const mimeType = options.mimeType || sniffMimeType(data.subarray(0, 64)) || "application/octet-stream";
            const category = options.category ?? "output";
            const storageKey = options.storageKey ?? `${category}:${crypto.randomUUID()}`;
            const filePath = targetPath(storageKey, category, mimeType);
            fs.writeFileSync(filePath, data, { mode: 0o600 });
            const file: MediaFile = {
                storageKey, filePath, mimeType, bytes: data.length,
                width: options.width ?? null, height: options.height ?? null, durationMs: options.durationMs ?? null,
                createdAt: nowIso(), sha256: crypto.createHash("sha256").update(data).digest("hex"),
            };
            record(file, options.name);
            return file;
        },

        async storeStream(source: Readable, options) {
            const category = options.category ?? "output";
            const declared = options.mimeType ?? "application/octet-stream";
            const storageKey = options.storageKey ?? `${category}:${crypto.randomUUID()}`;
            const provisional = targetPath(storageKey, category, declared.endsWith("octet-stream") ? "" : declared);
            // 同一 storageKey 的重试可能交错；每次只写、清理自己的临时文件。
            const temp = `${provisional}.${crypto.randomUUID()}.part`;
            const hash = crypto.createHash("sha256");
            const head = Buffer.alloc(64);
            let bytes = 0;
            try {
                await pipeline(source, async function* (chunks: AsyncIterable<Buffer>) {
                    for await (const chunk of chunks) {
                        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                        if (bytes < head.length) buffer.copy(head, bytes, 0, head.length - bytes);
                        bytes += buffer.length;
                        hash.update(buffer);
                        yield buffer;
                    }
                }, fs.createWriteStream(temp, { flags: "wx", mode: 0o600 }));
                const prefix = head.subarray(0, Math.min(head.length, bytes));
                const mimeType = options.resolveMimeType?.(prefix, bytes) || (declared === "application/octet-stream" ? sniffMimeType(prefix) ?? declared : declared);
                const finalPath = targetPath(storageKey, category, mimeType);
                // 先探测自己的文件；最终发布与写入 SQLite 之间不让出事件循环，
                // 防止另一个同键写入的探测结果配上本次文件。
                const stats = await statsFor(temp, mimeType, options);
                const file: MediaFile & { sha256: string; prefix: Buffer } = {
                    storageKey, filePath: finalPath, mimeType, bytes,
                    width: stats.width ?? null, height: stats.height ?? null, durationMs: stats.durationMs ?? null,
                    createdAt: nowIso(), sha256: hash.digest("hex"), prefix,
                };
                fs.renameSync(temp, finalPath);
                record(file, options.name);
                return file;
            } catch (error) {
                await fsp.unlink(temp).catch(() => {});
                throw error;
            }
        },

        storeDataUrl(dataUrl, name, extra) {
            const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl ?? ""));
            if (!match) throw new Error("dataUrl 格式不合法");
            const mimeType = match[1] || "application/octet-stream";
            const payload = match[2] ? Buffer.from(match[3], "base64") : Buffer.from(decodeURIComponent(match[3]), "utf8");
            const storageKey = extra?.storageKey ?? `${extra?.category ?? "input"}:${crypto.randomUUID()}`;
            const file = this.store(payload, { ...extra, mimeType, storageKey, name });
            return { ...file, path: file.filePath, url: this.url(file) };
        },

        storeNamed(name: string, data: Buffer, mimeType?: string) {
            const dir = path.join(mediaRoot(), "named");
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            const safe = path.basename(name);
            const filePath = path.join(dir, safe);
            fs.writeFileSync(filePath, data, { mode: 0o600 });
            const mime = mimeType || sniffMimeType(data.subarray(0, 64)) || "application/octet-stream";
            const storageKey = `named:${safe}`;
            record({ storageKey, filePath, mimeType: mime, bytes: data.length, width: null, height: null, durationMs: null, createdAt: nowIso(), sha256: crypto.createHash("sha256").update(data).digest("hex") });
            return { name: safe, path: filePath, size: data.length, bytes: data.length, id: storageKey, mimeType: mime, url: `/media/${encodeURIComponent(storageKey)}` } satisfies NamedMedia;
        },

        meta(storageKey: string) { const row = rowFor(storageKey); return row ? toMedia(row) : null; },
        list() { return (db.prepare("SELECT * FROM media_files ORDER BY created_at DESC").all() as MediaRow[]).map(toMedia); },
        async read(storageKey: string) { const file = this.meta(storageKey); if (!file) throw new Error(`媒体不存在：${storageKey}`); return fsp.readFile(file.filePath); },
        readNamed(name: string) {
            const file = path.join(mediaRoot(), "named", path.basename(name));
            return fs.readFileSync(file);
        },
        url(file: MediaFile) { return `/media/${encodeURIComponent(file.storageKey)}`; },
        delete(storageKey: string) {
            const file = this.meta(storageKey);
            if (!file) return 0;
            try { fs.unlinkSync(file.filePath); } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            // DB 记录的路径可能陈旧（改名/迁移后未校正），在媒体根目录按 storageKey 再找一份。
            const name = storageKey.split(":").slice(1).join(":");
            if (name) {
                const root = mediaRoot();
                for (const category of ["output", "input", "temp"]) {
                    const dir = path.join(root, category);
                    if (!fs.existsSync(dir)) continue;
                    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                        if (entry.isFile() && entry.name.startsWith(name + ".")) {
                            try { fs.unlinkSync(path.join(dir, entry.name)); } catch {}
                        }
                    }
                }
            }
            db.prepare("DELETE FROM media_files WHERE storage_key = ?").run(storageKey);
            return 1;
        },
    };
}
