import type { TelaFrame } from "./tela-options.js";

export const TELA_DATA = /^data:(image\/(?:png|jpeg|webp)|video\/(?:mp4|webm|quicktime)|audio\/(?:wav|x-wav|mpeg|flac|ogg));base64,([a-z\d+/]+={0,2})$/i;
const MAX_MEDIA = 32 * 1024 * 1024;
type Kind = "image" | "video" | "audio";
type Slot = Kind | TelaFrame;
type File = { mimeType: string; data: Buffer };
type Upload = File & { field: string; sourceField?: string };
export type TelaPart = File & { name: string; filename?: string; referenceValue?: unknown };
type Ref = { data: string; size?: string; window?: string; prompt_only?: boolean };
export function normalizeTelaRefImageSize(value: unknown): "match" | "max" | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (value === "match" || value === "max") return value;
    throw new Error("ref_image_size 必须为 match 或 max");
}

/** Only ordinary image refs take a resize modifier, after any ordered images
 * have been promoted to first/last-frame anchors. Explicit per-ref size wins. */
export function withTelaRefImageSize(media: ReturnType<ReturnType<typeof prepareTelaMedia>>, value: unknown) {
    const size = normalizeTelaRefImageSize(value);
    if (!size || !media.refs?.length) return media;
    return { ...media, refs: media.refs.map(ref => typeof ref === "string" ? { data: ref, size }
        : ref.size === undefined ? { ...ref, size } : ref) };
}

// JSON order matches Tela's parse_video_json: input_reference, refs, images, videos, audios.
// Multipart has a real wire order. Do not combine text and file values in separate passes.
const keys: Record<string, Slot> = {
    input_reference: "image", "input_reference[image_url]": "image", refs: "image", ref: "image", images: "image", image: "image",
    videos: "video", video: "video", audios: "audio", audio_reference: "audio",
    first_frame: "first_frame", "first-frame": "first_frame", last_frame: "last_frame", "last-frame": "last_frame",
};
function canonicalKey(key: string): string {
    const bare = key.replace(/\[\]$/, "");
    if (/^(?:first[_-]?frame|首帧)$/i.test(bare)) return "first_frame";
    if (/^(?:last[_-]?frame|尾帧)$/i.test(bare)) return "last_frame";
    if (bare === "ref") return "refs";
    if (bare === "image") return "images";
    if (bare === "video") return "videos";
    if (bare === "audio_reference" || (bare === "audio" && key !== bare)) return "audios";
    return bare;
}
function slot(key: string): Slot | undefined {
    key = canonicalKey(key);
    return Object.hasOwn(keys, key) ? keys[key] : undefined;
}
function validSize(value: unknown, kind: Kind): value is string {
    if (typeof value !== "string" || value.length > 64 || kind === "audio") return false;
    if (/^(?:\d+(?:\.\d*)?|\.\d+)mp$/i.test(value)) return parseFloat(value) > 0;
    if (kind !== "image") return false;
    if (/^(?:match|max)$/i.test(value)) return true;
    return /^[1-9]\d*x[1-9]\d*$/i.test(value) && value.split(/x/i).every(n => Number(n) <= 0x7fffffff);
}
function validWindow(value: unknown, kind: Kind): value is string {
    if (typeof value !== "string" || kind === "audio" || value.length > 512) return false;
    return value.replace(/^w/i, "").split(",").every(range => {
        const m = /^(\d+)(?:(?:-|\.\.)(\d+))?$/.exec(range);
        return m !== null && Number(m[1]) <= Number(m[2] ?? m[1]) && Number(m[2] ?? m[1]) < 64;
    });
}
function wrapRef(value: unknown, kind: Kind, inline: (raw: unknown, kind: Kind) => string): string | Ref {
    if (typeof value !== "object" || !value || Array.isArray(value)) {
        const data = inline(value, kind);
        return kind === "audio" ? data : { data };
    }
    const item = value as Record<string, unknown>;
    const ref: Ref = { data: inline(item.data, kind) };
    if (Object.keys(item).some(k => !["data", "size", "window", "prompt_only"].includes(k))) throw new Error("不支持的 Tela 参考素材属性");
    if (item.size !== undefined) {
        if (!validSize(item.size, kind)) throw new Error("参考素材 size 无效");
        ref.size = item.size;
    }
    if (item.window !== undefined) {
        if (!validWindow(item.window, kind)) throw new Error("参考素材 window 无效");
        ref.window = item.window;
    }
    if (item.prompt_only !== undefined) {
        if (typeof item.prompt_only !== "boolean" || kind === "audio" && item.prompt_only) throw new Error("参考素材 prompt_only 无效");
        ref.prompt_only = item.prompt_only;
    }
    return ref;
}

/** Decode and validate media once per request; projecting a preset below is pure. */
export function prepareTelaMedia(body: Record<string, unknown>, uploads: Upload[], parts?: TelaPart[]) {
    const refs: Array<string | Ref> = [], videos: Array<string | Ref> = [], audios: Array<string | Ref> = [];
    const anchors: Partial<Record<TelaFrame, string>> = {};
    let total = 0;
    const count = (size: number) => {
        total += size;
        if (total > MAX_MEDIA) throw new Error("Tela H3 参考素材总大小不能超过 32 MiB");
    };
    const inline = (value: unknown, kind: Kind) => {
        const m = typeof value === "string" ? TELA_DATA.exec(value) : null;
        if (!m || !m[1].toLowerCase().startsWith(kind + "/") || m[2].length % 4 !== 0) {
            throw new Error(`Tela H3 的 ${kind} 参考只接受文件上传或 base64 data URI`);
        }
        count(m[2].length / 4 * 3 - (m[2].endsWith("==") ? 2 : m[2].endsWith("=") ? 1 : 0));
        // Tela accepts only lowercase "data:"; preserve encoded bytes, normalize MIME for dispatch and archiving.
        return `data:${m[1].toLowerCase()};base64,${m[2]}`;
    };
    const add = (key: string, target: Slot, value: unknown, file?: File) => {
        key = canonicalKey(key);
        if (/^refs?(?:\[\])?$/.test(key)) {
            const data = typeof value === "object" && value !== null ? (value as Record<string, unknown>).data : value;
            const mediaKind = file ? file.mimeType.split("/")[0].toLowerCase() : typeof data === "string" ? /^data:(image|video|audio)\//i.exec(data)?.[1].toLowerCase() : undefined;
            if (mediaKind !== "image" && mediaKind !== "video" && mediaKind !== "audio") throw new Error("refs 只接受文件上传或带媒体类型的 data URI");
            target = mediaKind; // Native RefBundle also groups by kind, preserving order inside each group.
        }
        const kind = target === "first_frame" || target === "last_frame" ? "image" : target;
        let result: string | Ref;
        if (file) {
            if (!TELA_DATA.test(`data:${file.mimeType};base64,AA==`) || !file.mimeType.toLowerCase().startsWith(kind + "/") || !file.data.length) {
                throw new Error(`Tela H3 不支持此 ${kind} 媒体类型`);
            }
            count(file.data.length);
            const data = `data:${file.mimeType.toLowerCase()};base64,${file.data.toString("base64")}`;
            result = kind === "audio" ? data : { data };
        } else {
            if (key === "input_reference" && value !== null && typeof value === "object") {
                const obj = value as Record<string, unknown>;
                if (Object.keys(obj).length !== 1 || !Object.hasOwn(obj, "image_url")) throw new Error("input_reference 对象只支持 image_url data URI");
                value = obj.image_url;
            }
            if (target !== kind && typeof value !== "string") throw new Error(`${target} 只能指定一张图片`);
            result = wrapRef(value, kind, inline);
        }
        if (target === "first_frame" || target === "last_frame") {
            if (anchors[target] !== undefined) throw new Error(`${target} 只能指定一张图片`);
            anchors[target] = typeof result === "string" ? result : result.data;
        } else ({ image: refs, video: videos, audio: audios })[target].push(result);
    };
    if (parts) {
        const legacyFiles = new Map(uploads.map(upload => [upload.data, upload.field]));
        for (const part of parts) {
            if (part.name === "input_reference[file_id]") throw new Error("input_reference 不支持 file_id，请直接上传图片");
            const file = part.filename !== undefined || /^(image|video|audio)\//i.test(part.mimeType);
            // Preserve the gateway's existing support for arbitrarily named file fields.
            const mediaType = part.mimeType.split("/")[0].toLowerCase();
            const target = slot(part.name) ?? (file ? slot(legacyFiles.get(part.data) ?? (mediaType === "audio" ? "audios" : mediaType)) : undefined);
            if (target) {
                let value: unknown = file ? undefined : part.referenceValue ?? part.data.toString("utf8");
                if (!file && typeof value === "string") {
                    const t = value.trim();
                    if (t.startsWith("{")) { try { value = JSON.parse(t); } catch { /* 保留原始字符串 */ } }
                }
                add(part.name, target, value, file ? part : undefined);
            }
        }
    } else {
        // Keep native group precedence; spellings of the same key retain caller order.
        const byKey = new Map<string, unknown[]>();
        for (const [raw, value] of Object.entries(body)) {
            if (value === undefined || !slot(raw)) continue;
            const key = canonicalKey(raw);
            const group = byKey.get(key) ?? [];
            group.push(value);
            byKey.set(key, group);
        }
        for (const [key, target] of Object.entries(keys)) {
            for (const value of byKey.get(key) ?? []) {
                if (Array.isArray(value) && (key === "input_reference" || target === "first_frame" || target === "last_frame")) {
                    throw new Error(`${key} 只能指定一张图片`);
                }
                for (const item of Array.isArray(value) ? value : [value]) add(key, target, item);
            }
        }
        for (const file of uploads) {
            const target = slot(file.sourceField ?? "") ?? slot(file.field);
            if (target) add(file.sourceField ?? file.field, target, undefined, file);
        }
    }
    return (frameSlots: TelaFrame[] = []) => {
        const bound = { ...anchors };
        const promote = frameSlots.length > 0 && !Object.keys(bound).length && refs.length === frameSlots.length;
        if (promote) {
            if (refs.some(ref => typeof ref === "object" && Object.keys(ref).length > 1)) throw new Error("带修饰参数的参考图不能转换为首尾帧，请明确传入具名帧");
            frameSlots.forEach((position, i) => { const ref = refs[i]; bound[position] = typeof ref === "string" ? ref : ref.data; });
        }
        const missing = frameSlots.filter(key => bound[key] === undefined);
        if (missing.length) throw new Error("此 Tela 预设缺少首尾帧输入：" + missing.join("、") + "；请使用具名图片，或按顺序传入正好 " + frameSlots.length + " 张图片。");
        return { ...(!promote && refs.length ? { refs } : {}), ...(videos.length ? { videos } : {}), ...(audios.length ? { audios } : {}),
            ...(bound.first_frame ? { "first-frame": bound.first_frame } : {}), ...(bound.last_frame ? { "last-frame": bound.last_frame } : {}) };
    };
}

export function telaMediaInput(body: Record<string, unknown>, uploads: Upload[], frameSlots: TelaFrame[], parts?: TelaPart[]) {
    return prepareTelaMedia(body, uploads, parts)(frameSlots);
}
