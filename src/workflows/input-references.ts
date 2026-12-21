import { createHash } from "node:crypto";
import type { GenerationLog, MediaStore, WorkflowField } from "../contracts.js";
import { sniffMimeType } from "../storage/media-store.js";

export type InputKind = "image" | "video" | "audio";
export type LoggedInput = { fieldId: string; type: InputKind; name: string; storageKey?: string };

// Only passive browser media. An upstream Content-Type is not authority to publish HTML/SVG
// (or an arbitrary file/URL) as a same-origin reference.
const passiveMime = /^(?:image\/(?:png|jpe?g|webp|gif|avif|bmp|tiff)|video\/(?:mp4|webm|quicktime|x-matroska|x-msvideo|ogg|mpeg)|audio\/(?:mp4|m4a|x-m4a|mpeg|mp3|x?-?wav|flac|x-flac|ogg|webm|aac|aiff|x-aiff|opus))$/;
const uuidInput = /^input:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function archiveKey(value: string, origin?: string) {
    // An unqualified path is never historical proof: relative /media/ in this executor
    // can resolve against a different canvas host. New writes additionally verify bytes.
    if (origin && !/^https?:\/\//i.test(value)) return;
    try {
        const url = new URL(value, "http://unused.invalid");
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
            || (origin && url.origin !== origin)) return;
        const match = /^\/media\/([^/]+)$/.exec(url.pathname);
        const key = match && decodeURIComponent(match[1]);
        return key && uuidInput.test(key) ? key : undefined;
    } catch { return; }
}

/** Never refetch a source URL or copy the already-decoded upload into a second large buffer. */
export function retainRunInput(media: MediaStore, raw: string, bytes: Uint8Array, declared: string, kind: InputKind) {
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let mime = declared.split(";")[0].trim().toLowerCase();
    if (mime === "application/octet-stream" || !mime) mime = sniffMimeType(data.subarray(0, 64)) || "";
    if (!passiveMime.test(mime) || !mime.startsWith(kind + "/")) return;
    const sum = createHash("sha256").update(data).digest("hex");
    const candidate = !raw.startsWith("data:") && archiveKey(raw);
    if (candidate) {
        const existing = media.meta(candidate);
        if (existing?.sha256 === sum && existing.mimeType === mime) return candidate;
    }
    const key = `input:workflow-${sum}-${mime.replace(/[^a-z0-9]/g, "_")}`;
    if (!media.meta(key)) media.store(data, { storageKey: key, category: "input", mimeType: mime });
    return key;
}

/** Reconstruct only when this snapshot, the matching task's original field and its
 * actual submitted loader slot agree. Definitions only identify candidate slots.
 * Never join by a similar time/filename, never search a ComfyUI input directory. */
export function historicalInputRefs(log: GenerationLog, media: MediaStore, origin: string,
    definitions: WorkflowField[], wasStaged: (task: string, field: WorkflowField, value: string) => boolean) {
    const refs = Array.isArray(log.references) ? log.references : [];
    if (log.platform !== "workflow" || log.params?.inputRefVersion === 2 || !log.runtimeTaskId) return refs;
    const fields = log.params?.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) return refs;
    const additions: LoggedInput[] = [];
    for (const field of definitions.slice(0, 128)) {
        if (!field?.id || typeof field.node !== "string" || typeof field.input !== "string" || field.isPrompt) continue;
        const raw = (fields as Record<string, unknown>)[field.id];
        if (typeof raw !== "string" || raw.length > 8192 || refs.some(ref => ref?.fieldId === field.id)) continue;
        const key = archiveKey(raw, origin);
        const marker = /^\[inline-media:(video|audio)\/[a-z0-9.+-]+\]$/i.exec(raw)?.[1]?.toLowerCase();
        if (!key && !marker) continue;
        const mime = key && media.meta(key)?.mimeType;
        const type = mime && passiveMime.test(mime) ? mime.split("/")[0] : marker;
        if (type !== "video" && type !== "audio") continue;
        if (field.type !== type && !(field.type === "text" && (field.input === type || (type === "video" && field.input === "file")))) continue;
        if (!wasStaged(log.runtimeTaskId, field, raw)) continue;
        if (refs.some(ref => ref?.fieldId === field.id || (ref?.type === type && ref.name === field.name))) continue;
        additions.push({ fieldId: field.id, type, name: field.name || field.id, ...(key && mime ? { storageKey: key } : {}) });
    }
    return additions.length ? [...refs, ...additions] : refs;
}
