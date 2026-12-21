import { useId, useState } from "react";
import { Button } from "antd";
import { AudioOutlined, DownloadOutlined, FileOutlined, PictureOutlined, PlayCircleOutlined } from "@ant-design/icons";
import { mediaUrl, type RunOutput } from "../api";
import { outputKindLabel, runOutputKind, type OutputKind } from "../lib/run-output-kind";
import "./run-outputs.css";

const icons = { image: PictureOutlined, video: PlayCircleOutlined, audio: AudioOutlined, file: FileOutlined };
const outputId = (o: RunOutput) => o.storageKey ? "key:" + o.storageKey : "url:" + o.url;

function Thumbnail({ kind, output, href }: { kind: OutputKind; output: RunOutput; href: string }) {
    const [failed, setFailed] = useState(false);
    const poster = kind === "video" && output.storageKey ? mediaUrl(`/media/${encodeURIComponent(output.storageKey)}/poster`) : null;
    const src = kind === "image" ? href : poster;
    const Icon = icons[kind];
    return src && !failed ? <img alt="" src={src} loading="lazy" decoding="async" onError={() => setFailed(true)} /> : <Icon />;
}

function InlinePreview({ kind, href, name }: { kind: OutputKind; href: string; name: string }) {
    const [failed, setFailed] = useState(false);
    const onError = () => setFailed(true);
    if (failed) return <p className="run-asset-warning" role="status">无法预览这份{outputKindLabel[kind]}。可点文件名打开原件，检查文件是否仍可访问。</p>;
    if (kind === "image") return <img className="run-asset-full" alt={name} src={href} onError={onError} />;
    if (kind === "video") return <video className="run-asset-full" src={href} aria-label={name} controls playsInline preload="metadata" onError={onError} />;
    return <audio src={href} aria-label={name} controls preload="metadata" onError={onError} />;
}

/** The same inspector serves two scopes; the caller supplies only normalized, scoped outputs. */
export function RunOutputs({ outputs, label }: { outputs: RunOutput[]; label: string }) {
    const [active, setActive] = useState<string | null>(null);
    const region = useId();
    return <ul className="run-assets" aria-label={label}>{outputs.map((output, index) => {
        const id = outputId(output);
        const name = output.name || `产物 ${index + 1}`;
        const kind = runOutputKind(output);
        const href = mediaUrl(output.url);
        const open = active === id;
        const panelId = `${region}-preview-${index}`;
        const thumb = <Thumbnail kind={kind} output={output} href={href} />;
        const previewName = `${open ? "收起" : "预览"}${outputKindLabel[kind]}：${name}`;
        return <li className="run-asset" key={id}>
            {kind === "file" ? <div className="run-asset-thumb">{thumb}</div> :
                <button type="button" className="run-asset-thumb" title={previewName} aria-label={previewName} aria-expanded={open}
                    aria-controls={open ? panelId : undefined} onClick={() => setActive(open ? null : id)}>
                    {thumb}<span className="run-asset-thumb-action">{open ? "收起" : "预览"}</span>
                </button>}
            <div className="run-asset-info">
                <a href={href} target="_blank" rel="noreferrer" title={`打开原件：${name}`}>{name}</a>
                <small>{outputKindLabel[kind]}{output.mimeType && ` · ${output.mimeType}`}</small>
            </div>
            {new URL(href, window.location.origin).origin === window.location.origin &&
                <Button size="small" type="text" href={href} download={output.name || true} aria-label={`下载原件：${name}`}
                    icon={<DownloadOutlined />}>下载</Button>}
            {open && kind !== "file" && <div id={panelId} className="run-asset-preview"><InlinePreview kind={kind} href={href} name={name} /></div>}
        </li>;
    })}</ul>;
}
