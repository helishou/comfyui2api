import type { Engine } from "./engine.js";
import type { ApiResult } from "./workflow-api.js";

const extensions: Record<string, string> = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg",
    "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif",
    "video/mp4": ".mp4", "video/webm": ".webm", "video/quicktime": ".mov",
};

type Row = {
    storage_key: string; mime_type: string; original_name: string | null;
    bytes: number; created_at: string; duration_ms: number | null;
};

/** Browse the gateway's archived outputs, without scanning arbitrary directories or exposing disk paths. */
export function handleOutputGallery(engine: Engine, method: string, path: string, url: URL): ApiResult | null {
    if (path !== "/api/output-gallery" || method !== "GET") return null;
    const kind = url.searchParams.get("kind") ?? "all";
    const rawLimit = url.searchParams.get("limit") ?? "24";
    const after = url.searchParams.get("after");
    const at = after?.slice(0, 24) ?? "";
    const key = after?.slice(25) ?? "";
    if (!["all", "image", "video"].includes(kind) || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(rawLimit)
        || (after !== null && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\|output:[\w-]{1,150}$/.test(after)))) {
        return { status: 400, body: { error: { message: "图库筛选或分页参数不正确" } } };
    }
    const limit = Number(rawLimit);
    const mimeFilter = kind === "all" ? Object.keys(extensions) : Object.keys(extensions).filter(mime => mime.startsWith(kind + "/"));
    const rows = engine.db.prepare(`
        SELECT storage_key, mime_type, original_name, bytes, created_at, duration_ms
        FROM media_files
        WHERE storage_key >= 'output:' AND storage_key < 'output;'
          AND mime_type IN (${mimeFilter.map(() => "?").join(", ")})
          ${after === null ? "" : "AND (created_at, storage_key) < (?, ?)"}
        ORDER BY created_at DESC, storage_key DESC LIMIT ?
    `).all(...mimeFilter, ...(after === null ? [] : [at, key]), limit + 1) as Row[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { status: 200, body: {
        data: page.map(row => {
            const mediaUrl = `/media/${encodeURIComponent(row.storage_key)}`;
            const video = row.mime_type.startsWith("video/");
            return { id: row.storage_key, kind: video ? "video" : "image", url: mediaUrl,
                ...(video ? { poster: mediaUrl + "/poster" } : {}),
                name: row.original_name || row.storage_key.slice(7) + extensions[row.mime_type],
                bytes: row.bytes, createdAt: row.created_at, durationMs: row.duration_ms };
        }),
        next: rows.length > limit && last ? `${last.created_at}|${last.storage_key}` : null,
    } };
}
