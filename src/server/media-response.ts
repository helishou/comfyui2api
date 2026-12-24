import { open } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type { MediaFile } from "../contracts.js";

type ByteRange = { start: number; end: number } | "unsatisfiable" | undefined;

// The gallery player requests one span at a time. Unknown units and multipart
// requests fall back to a streamed 200; never return one part as if it were all.
function byteRange(header: string | undefined, size: number): ByteRange {
    if (!size || !header || !/^bytes=/i.test(header) || header.includes(",")) return undefined;
    const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
    if (!match || !(match[1] || match[2])) return "unsatisfiable";
    if (!match[1]) {
        const length = Number(match[2]);
        return length ? { start: Math.max(0, size - length), end: size - 1 } : "unsatisfiable";
    }
    const start = Number(match[1]);
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    return start <= end ? { start, end } : "unsatisfiable";
}

/** Called only after token validation and archive-key lookup. */
export async function serveArchivedMedia(req: IncomingMessage, res: ServerResponse, file: MediaFile,
    options: { contentDisposition?: string; cacheControl?: string } = {},
): Promise<boolean> {
    // Stat and stream the same open file. A stale DB size must not produce an
    // incorrect Content-Range or make the client wait for nonexistent bytes.
    const handle = await open(file.filePath, "r").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw new Error("读取归档媒体失败");
    });
    if (!handle) return false;
    try {
        const stat = await handle.stat();
        if (!stat.isFile()) return false;
        if (res.destroyed) return true;
        const size = stat.size;
        // No strong validator is advertised for mutable archive keys. A client
        // asking for If-Range therefore gets a full representation.
        const range = req.method === "GET" && req.headers["if-range"] === undefined
            ? byteRange(req.headers.range, size) : undefined;
        const headers = {
            "accept-ranges": "bytes",
            "content-type": file.mimeType,
            "cache-control": options.cacheControl ?? "private, max-age=31536000, immutable",
            ...(options.contentDisposition ? { "content-disposition": options.contentDisposition } : {}),
            ...(req.headers.origin ? {
                "access-control-allow-origin": req.headers.origin,
                "access-control-allow-credentials": "true",
                "access-control-expose-headers": "Accept-Ranges, Content-Range",
                vary: "Origin",
            } : {}),
        };
        if (range === "unsatisfiable") {
            res.writeHead(416, { ...headers, "cache-control": "no-store", "content-range": `bytes */${size}`, "content-length": 0 });
            res.end();
            return true;
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? size - 1;
        res.writeHead(range ? 206 : 200, {
            ...headers, "content-length": end - start + 1,
            ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
        });
        if (req.method === "HEAD" || !size) res.end();
        else await pipeline(handle.createReadStream({ start, end }), res);
        return true;
    } finally {
        // Also closes on metadata-only responses and aborted seeks.
        await handle.close();
    }
}
