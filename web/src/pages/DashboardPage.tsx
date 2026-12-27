import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, App as AntApp, Button, Card, Empty, Space, Spin, Tag, Tooltip, Typography } from "antd";
import {
    ApiOutlined,
    AppstoreOutlined,
    CheckCircleOutlined,
    CloudServerOutlined,
    DatabaseOutlined,
    ExperimentOutlined,
    FileImageOutlined,
    HddOutlined,
    VideoCameraOutlined,
} from "@ant-design/icons";
import { Link } from "react-router-dom";

import { api, mediaUrl, type RunSummary } from "../api";
import { runDetailPath, OUTPUT_GALLERY_PATH } from "../lib/task-views";
import { runTitle, shortName } from "../lib/run-history";
import { formatLocalTime } from "../lib/local-time";

type Health = { comfyui: string; data_dir: string; started_at?: string; stale?: boolean; comfy_offline_grace_ms?: number };

const STATUS_META: Record<string, { color: string; dot: string; label: string }> = {
    succeeded: { color: "green", dot: "#4ade80", label: "成功" },
    running: { color: "processing", dot: "#4fd1ff", label: "运行中" },
    queued: { color: "blue", dot: "#5aa9ff", label: "排队" },
    failed: { color: "red", dot: "#f87171", label: "失败" },
    cancelled: { color: "default", dot: "#8b95a6", label: "已取消" },
};

function statusOf(value?: string) {
    return STATUS_META[value ?? ""] ?? { color: "default", dot: "#8b95a6", label: value ?? "未知" };
}

export function DashboardPage() {
    const { message } = AntApp.useApp();
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [health, setHealth] = useState<Health | null>(null);
    const [workflowCount, setWorkflowCount] = useState({ all: 0, image: 0, video: 0, audio: 0 });
    const [modelCount, setModelCount] = useState({ all: 0, exposed: 0, omni: 0 });
    const [tasks, setTasks] = useState<RunSummary[]>([]);

    const load = useCallback(() => {
        setLoading(true);
        Promise.all([
            api.health(),
            api.workflows(),
            api.models(),
            api.runs({ limit: 40 }),
        ])
            .then(([h, w, m, t]) => {
                setHealth(h);
                const caps = { all: w.data.length, image: 0, video: 0, audio: 0 };
                for (const item of w.data) {
                    if (item.capability === "image" || item.capability === "video" || item.capability === "audio") caps[item.capability] += 1;
                }
                setWorkflowCount(caps);
                setModelCount({
                    all: m.data.length,
                    exposed: m.data.filter((item) => item.exposed !== false).length,
                    omni: m.data.filter((item) => item.origin === "omni" || item.omni).length,
                });
                setTasks(t.data);
                setError("");
            })
            .catch((err: Error) => setError(err.message))
            .finally(() => setLoading(false));
    }, []);

    useEffect(load, [load]);

    const taskStats = useMemo(() => {
        const result = { running: 0, succeeded: 0, failed: 0, today: 0 };
        const today = new Date().toDateString();
        for (const task of tasks) {
            if (task.status === "running" || task.status === "queued") result.running += 1;
            if (task.status === "succeeded") result.succeeded += 1;
            if (task.status === "failed") result.failed += 1;
            const created = task.createdAt ? new Date(task.createdAt).toDateString() : undefined;
            if (created === today) result.today += 1;
        }
        return result;
    }, [tasks]);

    const recentTasks = useMemo(() => tasks.slice(0, 5), [tasks]);
    const recentOutputs = useMemo(() => tasks.filter((item) => item.previewOutputs.length).slice(0, 6), [tasks]);

    const statusItems = [
        { label: "运行中 / 排队", value: taskStats.running, color: "#4fd1ff" },
        { label: "成功", value: taskStats.succeeded, color: "#4ade80" },
        { label: "失败", value: taskStats.failed, color: "#f87171" },
    ];
    const statusTotal = statusItems.reduce((sum, item) => sum + item.value, 0);
    const workflowTotal = Math.max(1, workflowCount.all);
    const share = (value: number) => `${Math.round((value / workflowTotal) * 100)}%`;

    if (loading) {
        return <div className="engine-page"><Spin size="large" style={{ margin: "80px auto", display: "block" }} /></div>;
    }

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>总览</Typography.Title>
                    <Typography.Text type="secondary">工作流、模型、任务与运行环境的一屏概览。</Typography.Text>
                </div>
                <Space>
                    <Button icon={<ExperimentOutlined />}><Link to="/try">去试用</Link></Button>
                    <Button type="primary" icon={<AppstoreOutlined />}><Link to="/models?tab=omni" style={{ color: "inherit" }}>全能模型</Link></Button>
                </Space>
            </div>

            {error ? <Alert type="error" showIcon message="概览加载失败" description={error} action={<Button size="small" onClick={load}>重试</Button>} /> : null}

            <div className="kpi-band">
                <div className="kpi">
                    <div className="kpi__head"><DatabaseOutlined />工作流</div>
                    <div className="kpi__value">{workflowCount.all}<span className="kpi__unit">个</span></div>
                    <div className="kpi__bar" aria-hidden>
                        <i className="c-img" style={{ width: share(workflowCount.image) }} />
                        <i className="c-vid" style={{ width: share(workflowCount.video) }} />
                        <i className="c-aud" style={{ width: share(workflowCount.audio) }} />
                    </div>
                    <div className="kpi__chips">
                        <span className="kpi__chip"><i className="c-img" />图像<strong>{workflowCount.image}</strong></span>
                        <span className="kpi__chip"><i className="c-vid" />视频<strong>{workflowCount.video}</strong></span>
                        <span className="kpi__chip"><i className="c-aud" />音频<strong>{workflowCount.audio}</strong></span>
                    </div>
                </div>
                <div className="kpi">
                    <div className="kpi__head"><AppstoreOutlined />对外模型</div>
                    <div className="kpi__value">
                        {modelCount.exposed}
                        <span className="kpi__of">/ {modelCount.all} 个</span>
                    </div>
                    <div className="kpi__chips">
                        <span className="kpi__chip"><i className="c-img" />全能模型<strong>{modelCount.omni}</strong></span>
                        <span className="kpi__chip"><i className="c-vid" />仅本机<strong>{Math.max(0, modelCount.all - modelCount.exposed)}</strong></span>
                    </div>
                </div>
                <div className="kpi">
                    <div className="kpi__head"><CheckCircleOutlined />今日任务</div>
                    <div className="kpi__value">{taskStats.today}<span className="kpi__unit">次</span></div>
                    <div className="kpi__chips">
                        <span className="kpi__chip"><i className="c-run" />运行中<strong>{taskStats.running}</strong></span>
                        <span className="kpi__chip"><i className="c-fail" />失败<strong>{taskStats.failed}</strong></span>
                    </div>
                </div>
            </div>

            <div className="dash-row dash-row--main">
                <Card size="small" title="运行环境" extra={<Tag color={health?.stale ? "orange" : "green"}>{health?.stale ? "旧构建" : "已就绪"}</Tag>}>
                    <dl className="kv-grid">
                        <dt>ComfyUI</dt>
                        <dd className="kv-mono" title={health?.comfyui}>{health?.comfyui ?? "—"}</dd>
                        <dt>数据目录</dt>
                        <dd className="kv-mono" title={health?.data_dir}>{health?.data_dir ?? "—"}</dd>
                        <dt>启动时间</dt>
                        <dd>{formatLocalTime(health?.started_at)}</dd>
                        <dt>掉线观察窗</dt>
                        <dd>{health?.comfy_offline_grace_ms ? `${Math.round(health.comfy_offline_grace_ms / 1000)} 秒` : "—"}</dd>
                        <dt>构建</dt>
                        <dd>{health?.stale ? "磁盘 dist 比进程新" : "与磁盘构建一致"}</dd>
                    </dl>
                    <Space style={{ marginTop: 16 }} wrap size={8}>
                        <Button size="small" icon={<HddOutlined />}><Link to="/instances">实例管理</Link></Button>
                        <Button size="small" icon={<ApiOutlined />}><Link to="/text">文字模型</Link></Button>
                        <Button size="small" icon={<CloudServerOutlined />}><Link to="/runninghub">RunningHub</Link></Button>
                    </Space>
                </Card>

                <Card size="small" title={`任务状态（最近 ${tasks.length} 条）`} extra={<Link to="/tasks">全部任务 →</Link>}>
                    <div className="status-dist" role="img" aria-label="任务状态分布">
                        {statusTotal
                            ? statusItems.filter((item) => item.value > 0).map((item) => (
                                <span key={item.label} style={{ width: `${(item.value / statusTotal) * 100}%`, background: item.color }} />
                            ))
                            : <span className="status-dist__empty" />}
                    </div>
                    <div className="status-legend">
                        {statusItems.map((item) => (
                            <div className="status-legend__row" key={item.label}>
                                <span className="status-legend__dot" style={{ background: item.color }} />
                                <span className="status-legend__label">{item.label}</span>
                                <span className="status-legend__count">{item.value}</span>
                                <span className="status-legend__pct">{statusTotal ? Math.round((item.value / statusTotal) * 100) : 0}%</span>
                            </div>
                        ))}
                    </div>
                    <div className="status-legend__hint">占比按最近 {tasks.length} 条任务计算，其余为已取消或超时。</div>
                </Card>
            </div>

            <div className="dash-row dash-row--feed">
                <Card size="small" title="最近任务" extra={<Link to="/tasks">查看全部 →</Link>}>
                    {recentTasks.length ? (
                        <div>
                            {recentTasks.map((item) => {
                                const meta = statusOf(item.status);
                                const title = runTitle(item);
                                const name = shortName(title.name);
                                const time = formatLocalTime(item.createdAt);
                                return (
                                    <div className="task-row" key={item.id}>
                                        <span className="task-row__dot" style={{ background: meta.dot }} />
                                        <span className="task-row__title" title={[name, title.model && `模型：${title.model}`, title.raw].filter(Boolean).join("\n")}>{name}</span>
                                        <span className="task-row__meta">
                                            {title.model && title.model !== name ? `${shortName(title.model)} · ` : ""}{meta.label}{time && time !== "—" ? ` · ${time}` : ""}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有任务" />}
                </Card>

                <Card size="small" title="最近产物" extra={<Link to={OUTPUT_GALLERY_PATH}>查看全部 →</Link>}>
                    {recentOutputs.length ? (
                        <div className="dash-outputs">
                            {recentOutputs.flatMap((log) => (log.previewOutputs).slice(0, 1).map((output) => {
                                // 视频用服务端抽的首帧 PNG（/media/<key>/poster），否则直接挂 <video> 在多数环境里是空框
                                const poster = output.mimeType?.startsWith("image/")
                                    ? output.url
                                    : (output.mimeType?.startsWith("video/") && output.storageKey
                                        ? `/media/${encodeURIComponent(output.storageKey)}/poster`
                                        : "");
                                const title = runTitle(log);
                                const caption = shortName(title.name);
                                return (
                                <Tooltip key={`${log.id}-${output.storageKey ?? output.url}`} title={[caption, title.model && `模型：${title.model}`].filter(Boolean).join("\n")}>
                                  <Link to={runDetailPath(log.id)}>
                                    <div className="dash-output">
                                        {poster ? (
                                            <img src={mediaUrl(poster)} alt={caption} />
                                        ) : (
                                            <div className="dash-output__placeholder">
                                                {output.mimeType?.startsWith("video/") ? <VideoCameraOutlined style={{ fontSize: 22 }} /> : <FileImageOutlined style={{ fontSize: 22 }} />}
                                            </div>
                                        )}
                                        <div className="dash-output__caption">
                                            {caption}
                                        </div>
                                    </div>
                                  </Link>
                                </Tooltip>
                                );
                            }))}
                        </div>
                    ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有产物" />}
                </Card>
            </div>
        </div>
    );
}
