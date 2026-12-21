import { useEffect, useRef, useState } from "react";
import { Alert, Button, Empty, Modal, Segmented, Select, Space, Spin, Switch, Tag, Typography } from "antd";
import { DownloadOutlined, PictureOutlined, PlayCircleOutlined, ReloadOutlined } from "@ant-design/icons";
import { api, mediaUrl, type GalleryOutput } from "../api";

type Filter = "all" | GalleryOutput["kind"];
const filters: Array<{ label: string; value: Filter }> = [
    { label: "全部", value: "all" }, { label: "图片", value: "image" }, { label: "视频", value: "video" },
];

const displayDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
function sizeText(size: number) {
    return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
}

function VideoPreview({ item }: { item: GalleryOutput }) {
    const video = useRef<HTMLVideoElement>(null);
    const [rate, setRate] = useState(1);
    const [loop, setLoop] = useState(false);
    const [ready, setReady] = useState(false);
    const [error, setError] = useState("");

    function saveFrame() {
        const player = video.current;
        if (!player || player.seeking || player.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
        setError("");
        const canvas = document.createElement("canvas");
        canvas.width = player.videoWidth;
        canvas.height = player.videoHeight;
        const context = canvas.getContext("2d");
        if (!context || !canvas.width || !canvas.height) {
            setError("无法读取当前帧");
            return;
        }
        const timestamp = Math.round(player.currentTime * 1000);
        try {
            context.drawImage(player, 0, 0);
            canvas.toBlob(blob => {
                if (!blob) { setError("无法导出当前帧"); return; }
                const url = URL.createObjectURL(blob);
                const download = document.createElement("a");
                download.href = url;
                download.download = `${item.name.replace(/\.[^.]+$/, "")}-${timestamp}ms.png`;
                download.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }, "image/png");
        } catch {
            setError("浏览器无法截取这段视频，可先下载原件");
        }
    }

    return <>
        <video ref={video} className="output-gallery-detail" src={mediaUrl(item.url)}
            poster={item.poster && mediaUrl(item.poster)} controls playsInline preload="metadata" loop={loop}
            onLoadedData={() => setReady(true)} onSeeking={() => setReady(false)} onSeeked={() => setReady(true)}
            onError={() => { setReady(false); setError("当前浏览器无法预览这段视频，可尝试下载原件"); }} />
        <Space wrap style={{ marginTop: 12 }}>
            <Typography.Text>播放速度</Typography.Text>
            <Select aria-label="播放速度" value={rate} options={[0.25, 0.5, 1, 1.5, 2].map(value => ({ value, label: `${value}×` }))}
                onChange={value => { if (video.current) video.current.playbackRate = value; setRate(value); }} />
            <Typography.Text>循环播放</Typography.Text>
            <Switch aria-label="循环播放" checked={loop} onChange={setLoop} />
            <Button icon={<DownloadOutlined />} disabled={!ready} onClick={saveFrame}>截取当前帧</Button>
        </Space>
        {error && <Alert style={{ marginTop: 12 }} type="warning" showIcon message={error} />}
    </>;
}

function GalleryCard({ item, open }: { item: GalleryOutput; open: () => void }) {
    const [preview, setPreview] = useState(false);
    const [unavailable, setUnavailable] = useState(false);
    const [videoFailed, setVideoFailed] = useState(false);
    const video = item.kind === "video";
    const thumb = video ? item.poster : item.url;
    return <button type="button" className="output-gallery-card" onClick={open} aria-label={`预览${video ? "视频" : "图片"}：${item.name}`}
        onPointerEnter={event => { if (video && event.pointerType === "mouse" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setPreview(true); }}
        onPointerLeave={() => setPreview(false)}>
        <div className="output-gallery-thumb">
            {preview && !videoFailed
                ? <video src={mediaUrl(item.url)} poster={item.poster && mediaUrl(item.poster)} muted autoPlay loop playsInline preload="none" onError={() => setVideoFailed(true)} />
                : thumb && !unavailable ? <img src={mediaUrl(thumb)} loading="lazy" decoding="async" alt="" onError={() => setUnavailable(true)} />
                    : video ? <PlayCircleOutlined /> : <PictureOutlined />}
            {video && !preview && <PlayCircleOutlined className="output-gallery-play" />}
            <Tag className="output-gallery-type" color={video ? "purple" : "blue"}>{video ? "视频" : "图片"}</Tag>
        </div>
        <span className="output-gallery-name" title={item.name}>{item.name}</span>
        <span className="output-gallery-meta"><time dateTime={item.createdAt}>{displayDate.format(new Date(item.createdAt))}</time><span>{sizeText(item.bytes)}</span></span>
    </button>;
}

export default function OutputGalleryPage() {
    const [kind, setKind] = useState<Filter>("all");
    const [items, setItems] = useState<GalleryOutput[]>([]);
    const [next, setNext] = useState<string | null>(null);
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState("");
    const [active, setActive] = useState<GalleryOutput | null>(null);
    const [previewError, setPreviewError] = useState(false);
    const request = useRef<AbortController | null>(null);

    async function load(filter: Filter, after?: string | null) {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setError("");
        try {
            const page = await api.outputGallery(filter, after, controller.signal);
            if (controller.signal.aborted) return;
            setItems(previous => after
                ? [...previous, ...page.data.filter(item => !previous.some(old => old.id === item.id))]
                : page.data);
            setNext(page.next);
        } catch (cause) {
            if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            if (!controller.signal.aborted) setBusy(false);
        }
    }

    useEffect(() => {
        void load(kind);
        return () => request.current?.abort();
    }, [kind]);

    return <section className="output-gallery" aria-label="输出图库">
        <div className="output-gallery-toolbar">
            <Segmented options={filters} value={kind} onChange={value => { setItems([]); setNext(null); setBusy(true); setKind(value); }} />
            <Button icon={<ReloadOutlined />} disabled={busy} onClick={() => void load(kind)}>刷新</Button>
        </div>
        {error && <Alert type="error" showIcon message={error} />}
        {items.length > 0 && <div className="output-gallery-grid">
            {items.map(item => <GalleryCard key={item.id} item={item} open={() => { setPreviewError(false); setActive(item); }} />)}
        </div>}
        {busy && items.length === 0 && <div className="output-gallery-loading"><Spin tip="正在读取产物"><div style={{ height: 68 }} /></Spin></div>}
        {!busy && !error && items.length === 0 && <Empty description="暂无已归档的图片或视频" />}
        {next && <div className="output-gallery-more"><Button loading={busy} onClick={() => void load(kind, next)}>加载更多</Button></div>}
        <Modal title={active?.name} open={active !== null} onCancel={() => setActive(null)} destroyOnHidden width={920}
            footer={active ? <Button icon={<DownloadOutlined />} href={mediaUrl(active.url)} download={active.name}>下载原件</Button> : null}>
            {previewError && <Alert type="warning" showIcon message="当前浏览器无法预览这份产物，可尝试下载原件" />}
            {active && (active.kind === "video"
                ? <VideoPreview key={active.id} item={active} />
                : <img className="output-gallery-detail" src={mediaUrl(active.url)} alt={active.name} onError={() => setPreviewError(true)} />)}
        </Modal>
        <Typography.Text type="secondary">浏览 comfyui2api 已归档的产物。电脑上未归档的 ComfyUI 文件不会列在这里。</Typography.Text>
    </section>;
}
