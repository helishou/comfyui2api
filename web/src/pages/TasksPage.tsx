import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Progress, Space, Table, Tag, Typography } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import { api, mediaUrl, type TaskSummary } from "../api";

export function TasksPage() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<TaskSummary[]>([]);
    const [loading, setLoading] = useState(false);

    const load = useCallback(() => {
        setLoading(true);
        api.tasks(50)
            .then((value) => setRows(value.data))
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(() => {
        load();
        const timer = setInterval(load, 5000);
        return () => clearInterval(timer);
    }, [load]);

    const running = rows.filter((row) => ["running", "queued"].includes(row.status)).length;
    const failed = rows.filter((row) => row.status === "failed").length;

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>
                        任务
                    </Typography.Title>
                    <Typography.Text type="secondary">执行引擎的在途与最近 50 次运行，每 5 秒自动刷新。</Typography.Text>
                </div>
                <Space>
                    <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                        刷新
                    </Button>
                </Space>
            </div>
            <div className="stat-row">
                <div className="stat-card">
                    <Typography.Text type="secondary">进行中</Typography.Text>
                    <div className="stat-value">{running}</div>
                </div>
                <div className="stat-card">
                    <Typography.Text type="secondary">最近失败</Typography.Text>
                    <div className="stat-value" style={{ color: failed ? "#f87171" : undefined }}>{failed}</div>
                </div>
                <div className="stat-card">
                    <Typography.Text type="secondary">记录条数</Typography.Text>
                    <div className="stat-value">{rows.length}</div>
                </div>
            </div>
            <Table<TaskSummary>
                size="small"
                rowKey="id"
                loading={loading}
                dataSource={rows}
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                columns={[
                    { title: "任务", dataIndex: "id", width: 110, render: (id: string) => <Typography.Text type="secondary">{id.slice(0, 8)}</Typography.Text> },
                    { title: "工作流", dataIndex: "model", render: (model: string | null | undefined) => model ?? "—" },
                    {
                        title: "状态",
                        dataIndex: "status",
                        width: 110,
                        render: (status: string) => <Tag color={status === "succeeded" ? "green" : status === "failed" ? "red" : status === "cancelled" ? "orange" : "blue"}>{status}</Tag>,
                    },
                    { title: "进度", width: 140, render: (_, row) => <Progress percent={Math.round((row.progress ?? 0) * 100)} size="small" /> },
                    { title: "错误", dataIndex: "error", render: (error: string | null | undefined) => (error ? <Typography.Text type="danger">{error}</Typography.Text> : "—") },
                    {
                        title: "产物",
                        render: (_, row) =>
                            (row.media ?? []).length ? (
                                <Space wrap size={4}>
                                    {(row.media ?? []).map((media) => (
                                        <a key={media.url} href={mediaUrl(media.url)} target="_blank" rel="noreferrer">
                                            {media.filename ?? "下载"}
                                        </a>
                                    ))}
                                </Space>
                            ) : (
                                "—"
                            ),
                    },
                    {
                        title: "",
                        width: 80,
                        render: (_, row) =>
                            ["queued", "running"].includes(row.status) ? (
                                <Button size="small" onClick={() => api.cancelTask(row.id).then(load).catch((error: Error) => message.error(error.message))}>
                                    取消
                                </Button>
                            ) : null,
                    },
                ]}
            />
        </div>
    );
}
