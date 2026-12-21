import type { RunOutput } from "../api";

export type OutputKind = "image" | "video" | "audio" | "file";
export const outputKindLabel: Record<OutputKind, string> = { image: "图片", video: "视频", audio: "音频", file: "文件" };
const extensions: Record<string, OutputKind> = Object.fromEntries([
    ["image", "png jpg jpeg webp avif gif bmp tif tiff svg heic heif jxl"],
    ["video", "mp4 webm m4v mov mkv avi ogv mpeg mpg"],
    ["audio", "mp3 m4a aac flac wav ogg oga opus aiff"],
].flatMap(([kind, words]) => words.split(" ").map(ext => [ext, kind as OutputKind])));

export function runOutputKind(output: RunOutput): OutputKind {
    const mime = output.mimeType?.split(";")[0].trim().toLowerCase();
    if (mime?.startsWith("image/")) return "image";
    if (mime?.startsWith("video/")) return "video";
    if (mime?.startsWith("audio/")) return "audio";
    if (mime && mime !== "application/octet-stream" && mime !== "binary/octet-stream") return "file";
    let path = "";
    try { path = decodeURIComponent(new URL(output.url, "https://engine.invalid").pathname); } catch { /* malformed archive URL */ }
    for (const text of [output.name, path, output.storageKey]) {
        const ext = /\.([a-z0-9]{2,5})$/i.exec(text ?? "")?.[1].toLowerCase();
        if (ext && Object.hasOwn(extensions, ext)) return extensions[ext];
    }
    return "file";
}
