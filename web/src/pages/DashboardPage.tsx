import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, App as AntApp, Button, Card, Descriptions, Empty, List, Progress, Space, Spin, Statistic, Tag, Tooltip, Typography } from "antd";
import {
    ApiOutlined,
    AppstoreOutlined,
    CheckCircleOutlined,
    CloudServerOutlined,
    DatabaseOutlined,
    ExperimentOutlined,
    FileImageOutlined,
    HddOutlined,
    PlayCircleOutlined,
    VideoCameraOutlined,
} from "@ant-design/icons";
import { Link } from "react-router-dom";

import { api, type GenerationLog, type TaskSummary } from "../api";
import { formatLocalTime } from "../lib/local-time";

type Health = { comfyui: string; data_dir: string; started_at?: string; stale?: boolean; comfy_offline_grace_ms?: number };

const STATUS_META: Record<string, { color: string; label: string }> = {
    succeeded: { color: "green", label: "成功" },
    running: { color: "processing", label: "运行中" },
    queued: { color: "blue", label: "排队" },
    failed: { color: "red", label: "失败" },
    cancelled: { color: "default", label: "已取消" },
};

function statusOf(value?: string) {
    return STATUS_META[value ?? ""] ?? { color: "default", label: value ?? "未知" };
}

export function DashboardPage() {
    const { message } = AntApp.useApp();
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [health, setHealth] = useState<Health | null>(null);
    const [workflowCount, setWorkflowCount] = useState({ all: 0, image: 0, video: 0, audio: 0 });
    const [modelCount, setModelCount] = useState({ all: 0, exposed: 0, omni: 0 });
    const [tasks, setTasks] = useState<TaskSummary[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);

    const load = useCallback(() => {
        setLoading(true);
        Promise.all([
            api.health(),
            api.workflows(),
            api.models(),
            api.tasks(40),
            api.logs({ limit: 6 }),
        ])
            .then(([h, w, m, t, l]) => {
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
                setLogs(l.data);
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
            const created = task.created_at ? new Date(task.created_at).toDateString() : undefined;
            if (created === today) result.today += 1;
        }
        return result;
    }, [tasks]);

    const recentTasks = useMemo(() => tasks.slice(0, 5), [tasks]);
    const recentOutputs = useMemo(() => logs.filter((item) => item.outputs?.length).slice(0, 6), [logs]);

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
                    <Button type="primary" icon={<AppstoreOutlined />}><Link to="/omni" style={{ color: "inherit" }}>全能模型</Link></Button>
                </Space>
            </div>

            {error ? <Alert type="error" showIcon message="概览加载失败" description={error} action={<Button size="small" onClick={load}>重试</Button>} /> : null}
            {health?.stale ? (
                <Alert type="warning" showIcon message="服务端在跑旧构建" description="页面可能是旧版本，重启引擎后刷新即可。" />
            ) : null}

            <div className="stat-row">
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="工作流" value={workflowCount.all} prefix={<DatabaseOutlined />} />
                </Card>
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="出图工作流" value={workflowCount.image} prefix={<FileImageOutlined />} />
                </Card>
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="出视频工作流" value={workflowCount.video} prefix={<VideoCameraOutlined />} />
                </Card>
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="出音频工作流" value={workflowCount.audio} prefix={<PlayCircleOutlined />} />
                </Card>
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="对外模型" value={modelCount.exposed} prefix={<AppstoreOutlined />} />
                </Card>
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="全能模型" value={modelCount.omni} prefix={<AppstoreOutlined />} />
                </Card>
                <Card size="small" className="stat-card" styles={{ body: { padding: 0 } }}>
                    <Statistic title="今日任务" value={taskStats.today} prefix={<CheckCircleOutlined />} />
                </Card>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.1fr) minmax(0, 1fr)", gap: 12, alignItems: "start" }}>
                <Card size="small" title="运行环境" extra={<Tag color={health?.stale ? "orange" : "green"}>{health?.stale ? "旧构建" : "已就绪"}</Tag>}>
                    <Descriptions size="small" column={1} styles={{ label: { width: 148, color: "var(--muted)" } }}>
                        <Descriptions.Item label="ComfyUI">{health?.comfyui ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="数据目录">{health?.data_dir ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="启动时间">{formatLocalTime(health?.started_at)}</Descriptions.Item>
                        <Descriptions.Item label="掉线观察窗">{health?.comfy_offline_grace_ms ? `${Math.round(health.comfy_offline_grace_ms / 1000)}s` : "—"}</Descriptions.Item>
                        <Descriptions.Item label="构建状态">{health?.stale ? "磁盘 dist 比进程新" : "与磁盘构建一致"}</Descriptions.Item>
                    </Descriptions>
                    <Space style={{ marginTop: 10 }} wrap>
                        <Button size="small" icon={<HddOutlined />}><Link to="/instances">实例管理</Link></Button>
                        <Button size="small" icon={<ApiOutlined />}><Link to="/text">文字模型</Link></Button>
                        <Button size="small" icon={<CloudServerOutlined />}><Link to="/runninghub">RunningHub</Link></Button>
                    </Space>
                </Card>

                <Card size="small" title={`任务状态（最近 ${tasks.length} 条）`}>
                    <Space direction="vertical" style={{ width: "100%" }} size={10}>
                        {[
                            { label: "运行中 / 排队", value: taskStats.running, color: "#1677ff" },
                            { label: "成功", value: taskStats.succeeded, color: "#52c41a" },
                            { label: "失败", value: taskStats.failed, color: "#ff4d4f" },
                        ].map((item) => (
                            <div key={item.label}>
                                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                                    <span style={{ color: "var(--muted)" }}>{item.label}</span>
                                    <strong>{item.value}</strong>
                                </div>
                                <Tooltip title={`${item.value} / ${tasks.length} 个任务`}>
                                    <Progress
                                        percent={tasks.length ? Math.round((item.value / tasks.length) * 100) : 0}
                                        showInfo
                                        format={() => `${item.value}/${tasks.length}`}
                                        strokeColor={item.color}
                                        size="small"
                                    />
                                </Tooltip>
                            </div>
                        ))}
                        <Button size="small" type="link" style={{ paddingLeft: 0 }}><Link to="/tasks">查看全部任务 →</Link></Button>
                    </Space>
                </Card>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 12, alignItems: "stretch" }}>
                <Card size="small" title="最近任务" extra={<Link to="/tasks">更多</Link>} styles={{ body: { minHeight: 272 } }}>
                    {recentTasks.length ? (
                        <List size="small" dataSource={recentTasks} renderItem={(item) => {
                            const meta = statusOf(item.status);
                            return (
                                <List.Item>
                                    <List.Item.Meta
                                        title={<Space size={6}><Tag color={meta.color}>{meta.label}</Tag><Typography.Text ellipsis style={{ maxWidth: 220 }}>{item.model || item.kind || "任务"}</Typography.Text></Space>}
                                        description={<Typography.Text type="secondary" style={{ fontSize: 11 }}>{formatLocalTime(item.created_at ? new Date(item.created_at).toISOString() : undefined)} · {item.kind ?? "任务"} · {item.id.slice(0, 8)}</Typography.Text>}
                                    />
                                </List.Item>
                            );
                        }} />
                    ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有任务" />}
                </Card>

                <Card size="small" title="最近产物" extra={<Link to="/logs">查看日志 →</Link>} styles={{ body: { minHeight: 272 } }}>
                    {recentOutputs.length ? (
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(104px, 1fr))", gap: 8 }}>
                            {recentOutputs.flatMap((log) => (log.outputs ?? []).slice(0, 1).map((output) => (
                                <Tooltip key={`${log.id}-${output.storageKey ?? output.url}`} title={log.model || log.workflow || "产物"}>
                                  <Link to="/logs">
                                    <div style={{ border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden", background: "var(--panel)" }}>
                                        {output.mimeType?.startsWith("image/") ? (
                                            <img src={output.url} alt={log.model || "产物"} style={{ width: "100%", height: 72, objectFit: "cover", display: "block" }} />
                                        ) : (
                                            <div style={{ height: 72, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)" }}>
                                                {output.mimeType?.startsWith("video/") ? <VideoCameraOutlined style={{ fontSize: 22 }} /> : <FileImageOutlined style={{ fontSize: 22 }} />}
                                            </div>
                                        )}
                                        <div style={{ padding: "4px 6px", fontSize: 10, color: "var(--muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                                            {log.model || log.workflow || "产物"}
                                        </div>
                                    </div>
                                  </Link>
                                </Tooltip>
                            )))}
                        </div>
                    ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有产物" />}
                </Card>
            </div>
        </div>
    );
}
