import { useState } from "react";
import { mediaUrl, type RunOutput } from "../api";

type OutputLike = RunOutput;

function isImage(output: OutputLike) {
    if (output.mimeType) return output.mimeType.startsWith("image/");
    return /image|(png|jpe?g|webp|gif|avif)/i.test(`${output.storageKey ?? ""}${output.url}`);
}

function isVideo(output: OutputLike) {
    if (output.mimeType) return output.mimeType.startsWith("video/");
    return /video|(mp4|webm|mov|mkv)/i.test(`${output.storageKey ?? ""}${output.url}${output.name ?? ""}`);
}

function isAudio(output: OutputLike) {
    if (output.mimeType) return output.mimeType.startsWith("audio/");
    return /audio|(wav|mp3|flac|m4a|ogg)/i.test(`${output.storageKey ?? ""}${output.url}${output.name ?? ""}`);
}

/** 输入参考图：按文件名读本地 ComfyUI input 原件；不在了就显示「丢失」。 */
export function InputRefPreview({ refItem, index }: { refItem: { type?: string; name?: string; file?: string; storageKey?: string }; index: number }) {
    const [lost, setLost] = useState(false);
    const label = refItem.name || `输入 ${index + 1}`;
    const href = refItem.file
        ? mediaUrl(`/api/logs/input-image?file=${encodeURIComponent(refItem.file)}`)
        : refItem.storageKey ? mediaUrl(`/media/${encodeURIComponent(refItem.storageKey)}`) : "";
    if (!href || lost) {
        return (
            <div className="log-thumb log-thumb-lost" title={`${label}：本地文件已丢失`}>
                <span>丢失</span>
                <small>{label}</small>
            </div>
        );
    }
    const isAudio = /\.wav$|\.mp3$|\.flac$|\.m4a$/i.test(refItem.file || "");
    if (isAudio) {
        return (
            <a className="log-thumb log-thumb-audio" href={href} target="_blank" rel="noreferrer" title={label}>♪</a>
        );
    }
    return (
        <a href={href} target="_blank" rel="noreferrer" title={`${label}（本地原件）`}>
            <img className="log-thumb" src={href} alt={label} loading="lazy" onError={() => setLost(true)} />
        </a>
    );
}

/** 视频缩略图：先试服务端首帧 PNG，404/抽帧失败再退回 <video> 元数据首帧。 */
function VideoThumb({ href, poster, className, label }: { href: string; poster: string | null; className: string; label: string }) {
    const [failed, setFailed] = useState(false);
    if (!poster || failed) return <video className={className} src={href} muted playsInline preload="metadata" />;
    return <img className={className} src={poster} alt={label} loading="lazy" onError={() => setFailed(true)} />;
}

/** 产物预览：图片出缩略图、视频出首帧（带播放角标）、音频出图标；点开原文件。 */
export function OutputPreview({ output, index, className }: { output: OutputLike; index: number; className?: string }) {
    const href = mediaUrl(output.url);
    const thumbClass = className ?? "log-thumb";
    const label = output.name || `产物 ${index + 1}`;
    if (isImage(output)) {
        return (
            <a href={href} target="_blank" rel="noreferrer" title={label}>
                <img className={thumbClass} src={href} alt={label} loading="lazy" />
            </a>
        );
    }
    if (isVideo(output)) {
        // 优先用服务端抽的首帧 PNG（/media/<key>/poster）：任何浏览器都能显示，
        // 不依赖 <video> 的解码/seek 能力；抽帧失败才退回 <video> 元数据首帧。
        return (
            <a className="log-thumb-video" href={href} target="_blank" rel="noreferrer" title={label}>
                <VideoThumb href={href} poster={output.storageKey ? mediaUrl(`/media/${encodeURIComponent(output.storageKey)}/poster`) : null} className={thumbClass} label={label} />
                <span className="log-thumb-badge" aria-hidden="true">▶</span>
            </a>
        );
    }
    if (isAudio(output)) {
        return (
            <a className={`${thumbClass} log-thumb-audio`} href={href} target="_blank" rel="noreferrer" title={label}>
                ♪
            </a>
        );
    }
    return (
        <a key={index} href={href} target="_blank" rel="noreferrer" title={label}>
            #{index + 1}
        </a>
    );
}
