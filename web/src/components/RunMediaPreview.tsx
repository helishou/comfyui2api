import { useState } from "react";
import "./input-ref-preview.css";
import { mediaUrl, type GenerationLog, type RunOutput } from "../api";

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

type InputRef = NonNullable<GenerationLog["references"]>[number];

/** Only link typed, bound archives or legacy image filenames. Never navigate to a raw source URL. */
function inputRefUrl(refItem: InputRef) {
    const type = refItem.type || "image";
    const kind = type === "video" || type === "audio" ? type : "image";
    return refItem.storageKey ? mediaUrl(`/media/${encodeURIComponent(refItem.storageKey)}`)
        : kind === "image" && refItem.file && !/[\\/:?#]/.test(refItem.file)
            ? mediaUrl(`/api/logs/input-image?file=${encodeURIComponent(refItem.file)}`) : "";
}

function referenceOptions(ref: InputRef) {
    const opts = ref.options;
    return [opts?.size && `尺寸 ${opts.size}`, opts?.window && `窗口 ${opts.window}`,
        typeof opts?.prompt_only === "boolean" && `仅提示 ${opts.prompt_only ? "开" : "关"}`].filter(Boolean).join(" · ");
}

export function InputRefPreview({ refItem, index }: { refItem: InputRef; index: number }) {
    const kind = refItem.type === "video" || refItem.type === "audio" ? refItem.type : "image";
    const href = inputRefUrl(refItem);
    return <InputAsset key={kind + href} kind={kind} href={href} label={[refItem.name || `输入 ${index + 1}`, referenceOptions(refItem)].filter(Boolean).join(" · ")} />;
}

/** Show the submitted images in order; each archived image opens directly. */
export function RunImageReview({ items }: { items: InputRef[] }) {
    if (!items.length) return null;
    return <ul className="run-image-grid" aria-label="全部参考图">
        {items.map((ref, index) => {
            const href = inputRefUrl(ref);
            const name = ref.name || "参考图";
            const content = <>
                <PreviewFrame key={href} href={href} />
                <span className="run-image-caption"><b>{index + 1}</b><span>{[name, referenceOptions(ref)].filter(Boolean).join(" · ")}</span></span>
            </>;
            return <li key={index}>{href
                ? <a href={href} target="_blank" rel="noreferrer" aria-label={`打开参考图 ${index + 1}：${name}（新窗口）`}>{content}</a>
                : <div>{content}</div>}</li>;
        })}
    </ul>;
}

function PreviewFrame({ href }: { href: string }) {
    const [failed, setFailed] = useState(false);
    return <div className="run-review-frame">{href && !failed
        ? <img src={href} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
        : <span>{href ? "原图无法预览" : "未记录原件"}</span>}</div>;
}

function InputAsset({ kind, href, label }: { kind: "image" | "video" | "audio"; href: string; label: string }) {
    const [failed, setFailed] = useState(false);
    const type = { image: "图片", video: "视频", audio: "音频" }[kind];
    const title = `输入${type}：${label}`;
    return <figure className="run-input-ref" data-kind={kind}>
        <figcaption><strong>{type}</strong><span>{label}</span></figcaption>
        {!href ? <span className="input-ref-unavailable">未记录可预览的原件</span> :
            failed ? <span className="input-ref-unavailable">原件不可用或浏览器无法预览</span> :
            kind === "video" ? <video aria-label={title} controls playsInline preload="metadata" src={href} onError={() => setFailed(true)} /> :
            kind === "audio" ? <audio aria-label={title} controls preload="metadata" src={href} onError={() => setFailed(true)} /> :
            <a href={href} target="_blank" rel="noreferrer" title={title}>
                <img className="log-thumb" src={href} alt={title} loading="lazy" onError={() => setFailed(true)} />
            </a>}
        {href && (kind !== "image" || failed) && <a href={href} target="_blank" rel="noreferrer" aria-label={`打开${title}原件`}>打开原件</a>}
    </figure>;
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
