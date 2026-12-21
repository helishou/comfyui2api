import { Button } from "antd";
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

export function InputRefPreview({ refItem, index }: { refItem: InputRef; index: number }) {
    const kind = refItem.type === "video" || refItem.type === "audio" ? refItem.type : "image";
    const href = inputRefUrl(refItem);
    return <InputAsset key={kind + href} kind={kind} href={href} label={refItem.name || `输入 ${index + 1}`} />;
}

/** All archived inputs in order; drill down or compare them without opening another tab. */
export function RunImageReview({ items }: { items: InputRef[] }) {
    const [mode, setMode] = useState<"grid" | "single" | "compare">(items.length > 1 ? "grid" : "single");
    const [left, setLeft] = useState(0);
    const [right, setRight] = useState(1);
    const [side, setSide] = useState<"left" | "right">("right");
    if (!items.length) return null;
    const first = Math.min(left, items.length - 1);
    const second = right < items.length && right !== first ? right : first === 0 ? 1 : 0;
    const effective = items.length < 2 ? "single" : mode;
    const nameAt = (index: number) => items[index].name || `参考图 ${index + 1}`;
    const select = (index: number) => {
        if (effective === "compare" && side === "right") {
            if (index !== first) setRight(index);
        } else if (effective !== "compare" || index !== second) setLeft(index);
    };
    return <div className="run-image-review">
        {items.length > 1 && <div className="run-review-tools" role="group" aria-label="参考图查看方式">
            <Button size="small" type={effective === "grid" ? "primary" : "default"} aria-pressed={effective === "grid"} onClick={() => setMode("grid")}>总览</Button>
            <Button size="small" type={effective === "single" ? "primary" : "default"} aria-pressed={effective === "single"} onClick={() => setMode("single")}>单图</Button>
            <Button size="small" type={effective === "compare" ? "primary" : "default"} aria-pressed={effective === "compare"} onClick={() => setMode("compare")}>并排对比</Button>
        </div>}
        {effective === "grid" ? <div className="run-image-grid" role="group" aria-label="全部参考图">
            {items.map((ref, i) => <button type="button" key={i}
                onClick={() => { setLeft(i); setMode("single"); }}
                aria-label={`查看参考图 ${i + 1}：${nameAt(i)}`}>
                <PreviewFrame key={inputRefUrl(ref)} href={inputRefUrl(ref)} name="" />
                <span><b>{i + 1}</b>{nameAt(i)}</span>
            </button>)}
        </div> : <>
            <div className={effective === "compare" ? "run-compare-panes" : "run-single-pane"}>
                {(effective === "compare" ? [first, second] : [first]).map((index, pane) => {
                    const href = inputRefUrl(items[index]);
                    const activeSide = pane === 0 ? "left" : "right";
                    return <div className="run-review-pane" key={pane}>
                        {effective === "compare" && <Button className="run-pane-target" size="small"
                            type={side === activeSide ? "primary" : "default"} aria-pressed={side === activeSide}
                            onClick={() => setSide(activeSide)}>{pane === 0 ? "更换左图" : "更换右图"}</Button>}
                        <PreviewFrame key={href} href={href} name={nameAt(index)} />
                        <div className="run-image-caption"><span>{index + 1} · {nameAt(index)}</span>
                            {href && <a href={href} target="_blank" rel="noreferrer">打开原图</a>}
                        </div>
                    </div>;
                })}
            </div>
            {items.length > 1 && <div className="run-image-strip" role="group" aria-label={effective === "compare" ? (side === "left" ? "选择左图" : "选择右图") : "选择参考图"}>
                {items.map((ref, i) => <button type="button" key={i}
                    disabled={effective === "compare" && i === (side === "right" ? first : second)}
                    aria-pressed={i === first || (effective === "compare" && i === second)}
                    aria-label={`参考图 ${i + 1}：${nameAt(i)}`} title={nameAt(i)}
                    onClick={() => select(i)}>
                    <PreviewFrame key={inputRefUrl(ref)} href={inputRefUrl(ref)} name="" />
                    <small>{effective === "compare" && i === first ? "左" : effective === "compare" && i === second ? "右" : i + 1}</small>
                </button>)}
            </div>}
        </>}
    </div>;
}

function PreviewFrame({ href, name }: { href: string; name: string }) {
    const [failed, setFailed] = useState(false);
    return <div className="run-review-frame">{href && !failed
        ? <img src={href} alt={name} loading="lazy" decoding="async" onError={() => setFailed(true)} />
        : <span>{name ? "原图无法预览" : "—"}</span>}</div>;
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
