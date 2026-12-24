import { useEffect, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Card, Descriptions, Empty, Input, Modal, Segmented, Select, Space, Spin, Switch, Tag, Typography } from "antd";
import { LeftOutlined, RightOutlined, DeleteOutlined, DownloadOutlined, InfoCircleOutlined, PictureOutlined, PlayCircleOutlined, ReloadOutlined } from "@ant-design/icons";
import { Link } from "react-router-dom";
import { runDetailPath } from "../lib/task-views";
import { api, mediaUrl, type GalleryOutput, type GalleryOutputParameters } from "../api";
import "./output-gallery.css";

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

const parameterLabels: Record<string, string> = {
    prompt: "提示词", negativePrompt: "负面提示词", negative_prompt: "负面提示词",
    seed: "种子", steps: "步数", size: "尺寸", resolution: "分辨率", quality: "质量",
    seconds: "时长（秒）", durationMs: "时长（毫秒）", fps: "帧率", model: "模型",
    sampler: "采样器", scheduler: "调度器", count: "生成数量", workflowParameters: "工作流参数",
};

function OutputParameters({ id }: { id: string }) {
    const [details, setDetails] = useState<GalleryOutputParameters | null>(null);
    const [error, setError] = useState("");

    useEffect(() => {
        const controller = new AbortController();
        void api.outputGalleryParameters(id, controller.signal)
            .then(value => { if (!controller.signal.aborted) setDetails(value); })
            .catch((cause: unknown) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
        return () => controller.abort();
    }, [id]);

    return <Card id="output-gallery-parameters" role="region" aria-label="生成参数" title="生成参数" size="small" style={{ marginTop: 12 }}>
        {error ? <Alert type="error" showIcon message="参数读取失败" description={error} />
            : !details ? <Spin tip="读取生成参数"><div style={{ minHeight: 48 }} /></Spin>
                : details.source === "unavailable" ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="找不到与这份产物关联的生成记录" />
                    : <>
                        <Descriptions size="small" column={1} items={[
                            { key: "source", label: "记录来源", children: details.runId
                                ? <Link target="_blank" rel="noreferrer" to={runDetailPath(details.runId, details.logId)}
                                    aria-label="查看来源任务（新窗口）">查看来源任务 ↗</Link>
                                : details.source === "generation_log" ? "生成日志" : "运行任务" },
                            ...(details.taskId ? [{ key: "task", label: "任务 ID", children: details.taskId }] : []),
                            ...(details.workflow ? [{ key: "workflow", label: "工作流", children: details.workflow }] : []),
                            ...(details.model ? [{ key: "model", label: "模型", children: details.model }] : []),
                            ...Object.entries(details.parameters).map(([key, value]) => ({
                                key: `param:${key}`,
                                label: Object.hasOwn(parameterLabels, key) ? parameterLabels[key] : key,
                                children: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                    {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
                                </span>,
                            })),
                        ]} />
                        {Object.keys(details.parameters).length === 0
                            ? <Typography.Text type="secondary">这份生成记录没有可显示的参数。</Typography.Text>
                            : <Typography.Text type="secondary">仅显示已记录的生成参数，凭据和素材链接已隐藏。</Typography.Text>}
                    </>}
    </Card>;
}

export default function OutputGalleryPage() {
    const { message } = AntApp.useApp();
    const [kind, setKind] = useState<Filter>("all");
    const [draft, setDraft] = useState("");
    const [query, setQuery] = useState("");
    const [items, setItems] = useState<GalleryOutput[]>([]);
    const [next, setNext] = useState<string | null>(null);
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState<{ message: string; after?: string | null } | null>(null);
    const [active, setActive] = useState<GalleryOutput | null>(null);
    const [previewErrorId, setPreviewErrorId] = useState<string | null>(null);
    const [parametersOpen, setParametersOpen] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState<GalleryOutput | null>(null);
    const [deleteError, setDeleteError] = useState("");
    const [deleting, setDeleting] = useState(false);
    const deleteInFlight = useRef(false);
    const request = useRef<AbortController | null>(null);

    async function load(filter: Filter, q: string, after?: string | null) {
        request.current?.abort();
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setError(null);
        try {
            const page = await api.outputGallery({ kind: filter, q, after }, controller.signal);
            if (controller.signal.aborted) return;
            setItems(previous => after
                ? [...previous, ...page.data.filter(item => !previous.some(old => old.id === item.id))]
                : page.data);
            setNext(page.next);
            return page.data;
        } catch (cause) {
            if (!controller.signal.aborted) setError({ message: cause instanceof Error ? cause.message : String(cause), after });
        } finally {
            if (!controller.signal.aborted) setBusy(false);
        }
    }

    useEffect(() => {
        void load(kind, query);
        return () => request.current?.abort();
    }, [kind, query]);

    function updateFilters(nextKind: Filter, nextQuery: string) {
        if (nextKind === kind && nextQuery === query) return;
        request.current?.abort();
        setItems([]);
        setNext(null);
        setError(null);
        setBusy(true);
        setKind(nextKind);
        setQuery(nextQuery);
    }
    const retry = () => void load(kind, query, error?.after);

    const activeIndex = active ? items.findIndex(item => item.id === active.id) : -1;
    const advanceLock = useRef(false);
    const [advancing, setAdvancing] = useState(false);
    async function step(direction: -1 | 1) {
        if (!active || activeIndex < 0 || busy || advanceLock.current) return;
        const origin = active.id;
        let neighbor: GalleryOutput | undefined = items[activeIndex + direction];
        if (!neighbor && direction === 1 && next && !busy) {
            advanceLock.current = true;
            setAdvancing(true);
            try {
                const page = await load(kind, query, next);
                neighbor = page?.find(item => !items.some(old => old.id === item.id));
            } finally {
                advanceLock.current = false;
                setAdvancing(false);
            }
        }
        const target = neighbor;
        if (!target) return;
        setPreviewErrorId(null);
        // Closing the preview while the next page is loading must not reopen it.
        setActive(current => current?.id === origin ? target : current);
    }

    async function deleteOutput() {
        if (!deleteTarget || deleteInFlight.current) return;
        const target = deleteTarget;
        deleteInFlight.current = true;
        setDeleting(true);
        setDeleteError("");
        try {
            await api.deleteGalleryOutput(target.id);
            request.current?.abort();
            setBusy(false);
            setItems(previous => previous.filter(item => item.id !== target.id));
            setActive(previous => previous?.id === target.id ? null : previous);
            setDeleteTarget(null);
            message.success("已删除归档产物");
        } catch (cause) {
            setDeleteError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            deleteInFlight.current = false;
            setDeleting(false);
        }
    }

    return <section className="output-gallery" aria-label="输出图库">
        <header className="page-header output-gallery-header">
            <div>
                <Typography.Title level={4} style={{ margin: 0 }}>输出图库</Typography.Title>
                <Typography.Text type="secondary">已归档的图片和视频</Typography.Text>
            </div>
            <Button icon={<ReloadOutlined />} disabled={busy} onClick={() => void load(kind, query)}>刷新</Button>
        </header>
        <div className="output-gallery-toolbar">
            <Segmented aria-label="筛选产物类型" options={filters} value={kind} onChange={value => updateFilters(value, query)} />
            <Input.Search className="output-gallery-search" aria-label="按文件名查找产物" placeholder="按文件名查找" enterButton="搜索"
                allowClear maxLength={200} value={draft} onChange={e => setDraft(e.target.value)}
                onSearch={value => { const q = value.trim(); setDraft(q); updateFilters(kind, q); }} />
        </div>
        {error && <Alert type="error" showIcon message="读取产物失败" description={error.message}
            action={<Button size="small" onClick={retry}>重试</Button>} />}
        {items.length > 0 && <div className="output-gallery-grid">
            {items.map(item => <GalleryCard key={item.id} item={item} open={() => { setPreviewErrorId(null); setParametersOpen(false); setActive(item); }} />)}
        </div>}
        {busy && items.length === 0 && <div className="output-gallery-loading"><Spin tip="正在读取产物"><div style={{ height: 68 }} /></Spin></div>}
        {!busy && !error && items.length === 0 && (kind !== "all" || query
            ? <Empty description="当前筛选条件下没有匹配的产物"><Button onClick={() => { setDraft(""); updateFilters("all", ""); }}>清除筛选</Button></Empty>
            : <Empty description={<><strong>暂无已归档的图片或视频</strong><br />通过本服务生成并归档的产物会显示在这里</>} />)}
        {next && !error && <div className="output-gallery-more"><Button loading={busy} onClick={() => void load(kind, query, next)}>加载更多</Button></div>}
        <Modal title={active && <span className="output-gallery-preview-name" title={active.name}>{active.name}</span>}
            className="output-gallery-preview" open={active !== null} onCancel={() => setActive(null)} destroyOnHidden width={920}
            footer={active ? <Space wrap>
                <Button icon={<InfoCircleOutlined />} aria-expanded={parametersOpen} aria-controls={parametersOpen ? "output-gallery-parameters" : undefined}
                    onClick={() => setParametersOpen(value => !value)}>生成参数</Button>
                <Button type="primary" icon={<DownloadOutlined />} href={mediaUrl(active.url)} download={active.name}>下载原件</Button>
                <Button danger type="text" aria-label="删除产物" icon={<DeleteOutlined />} onClick={() => { setDeleteError(""); setDeleteTarget(active); }}>删除</Button>
            </Space> : null}>
            {active && <div className="output-gallery-preview-content">
                {activeIndex >= 0 && <div className="output-gallery-preview-nav" role="group" aria-label="浏览产物" tabIndex={0}
                    onKeyDown={event => {
                        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                        event.preventDefault();
                        void step(event.key === "ArrowLeft" ? -1 : 1);
                    }}>
                    <Button icon={<LeftOutlined />} aria-keyshortcuts="ArrowLeft" disabled={activeIndex === 0 || busy} onClick={() => void step(-1)}>上一份</Button>
                    <Typography.Text type="secondary" className="output-gallery-preview-position" aria-live="polite">
                        {advancing ? "正在加载…" : `${activeIndex + 1} / ${items.length}${next ? "+" : ""}`}
                    </Typography.Text>
                    <Button icon={<RightOutlined />} aria-keyshortcuts="ArrowRight" disabled={busy || (activeIndex === items.length - 1 && !next)} onClick={() => void step(1)}>下一份</Button>
                </div>}
                {error?.after && activeIndex === items.length - 1 && <Alert type="error" showIcon message="下一页产物读取失败" description={error.message}
                    action={<Button size="small" onClick={() => void step(1)}>重试</Button>} />}
                {previewErrorId === active.id && <Alert type="warning" showIcon message="当前浏览器无法预览这份产物，可尝试下载原件" />}
                <div className="output-gallery-preview-media">
                    {active.kind === "video"
                        ? <VideoPreview key={active.id} item={active} />
                        : <img key={active.id} className="output-gallery-detail" src={mediaUrl(active.url)} alt={active.name} onError={() => setPreviewErrorId(active.id)} />}
                </div>
                {parametersOpen && <OutputParameters key={active.id} id={active.id} />}
            </div>}
        </Modal>
        <Modal title={deleteTarget ? `永久删除「${deleteTarget.name}」？` : "永久删除产物"} open={deleteTarget !== null}
            zIndex={1100}
            onOk={() => void deleteOutput()} onCancel={() => { if (!deleteInFlight.current) setDeleteTarget(null); }}
            okText="永久删除" cancelText="取消" okButtonProps={{ danger: true }} cancelButtonProps={{ autoFocus: true, disabled: deleting }} confirmLoading={deleting}
            closable={!deleting} mask={{ closable: false }} keyboard={!deleting} focusTriggerAfterClose>
            <p>这会从图库移除归档，并删除磁盘上的本地文件，无法恢复。指向这份归档的链接将失效，任务记录和其他产物会保留。</p>
            {deleteError && <Alert type="error" showIcon message="删除失败" description={deleteError} />}
        </Modal>

    </section>;
}
