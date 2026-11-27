import { useCallback, useEffect, useMemo, useState } from "react";
import { PrefTable } from "../components/PrefTable";
import { App as AntApp, Button, Progress, Space, Table, Tag, Tooltip, Typography } from "antd";
import { CopyOutlined, ReloadOutlined } from "@ant-design/icons";

import { api, mediaUrl, type TaskSummary } from "../api";
import { sortableColumn, sortRows, sortStateFrom, type SortState } from "../lib/table-sort";

const STATUS_LABEL: Record<string, string> = {
    succeeded: "成功",
    failed: "失败",
    cancelled: "已取消",
    running: "运行中",
    queued: "排队中",
};
const STATUS_COLOR: Record<string, string> = {
    succeeded: "green",
    failed: "red",
    cancelled: "orange",
    running: "processing",
    queued: "blue",
};

export function TasksPage() {
    const { message } = AntApp.useApp();
    const [rawRows, setRawRows] = useState<TaskSummary[]>([]);
    const [sort, setSort] = useState<SortState>(null);
    const [loading, setLoading] = useState(false);

    const rows = useMemo(
        () => sortRows(rawRows, sort, (row, key) => (row as unknown as Record<string, unknown>)[key]),
        [rawRows, sort],
    );

    const load = useCallback(() => {
        setLoading(true);
        api.tasks(50)
            .then((value) => setRawRows(value.data))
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
            <div className="list-toolbar">
                <div className="toolbar-stats">
                    <span className="toolbar-stat">进行中<strong>{running}</strong></span>
                    <span className={`toolbar-stat${failed ? " is-alert" : ""}`}>最近失败<strong>{failed}</strong></span>
                    <span className="toolbar-stat">记录条数<strong>{rows.length}</strong></span>
                </div>
                <span className="grow" />
                <span className="list-toolbar__count">每 5 秒自动刷新</span>
            </div>
            <PrefTable<TaskSummary> tableKey="taskspage-1"
                size="small"
                rowKey="id"
                loading={loading}
                dataSource={rows}
                onChange={(_page, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                scroll={{ x: 1110 }}
                tableLayout="fixed"
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                columns={[
                    {
                        title: "任务",
                        dataIndex: "id",
                        width: 120,
                        ...sortableColumn("id", sort),
                        render: (id: string) => (
                            <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{id}</span>}>
                                <Typography.Text copyable={{ text: id, icon: <CopyOutlined />, tooltips: false }} style={{ fontSize: 11 }}>
                                    {id.slice(0, 8)}
                                </Typography.Text>
                            </Tooltip>
                        ),
                    },
                    {
                        title: "工作流",
                        dataIndex: "model",
                        width: 230,
                        ellipsis: true,
                        ...sortableColumn("model", sort),
                        // 显示去掉 custom/ 前缀与 .json 后缀的短名：列表里 80% 的宽度都在重复这两个片段，
                        // 长名反而被挤到只剩十几个字。完整路径放 Tooltip，需要时还能看到。
                        render: (model: string | null | undefined) => {
                            if (!model) return "—";
                            const short = String(model).replace(/^custom\//, "").replace(/\.json$/, "");
                            return <Tooltip title={model}>{short}</Tooltip>;
                        },
                    },
                    {
                        title: "状态",
                        dataIndex: "status",
                        width: 110,
                        ...sortableColumn("status", sort),
                        render: (status: string) => (
                            <Tag color={STATUS_COLOR[status] ?? "blue"}>{STATUS_LABEL[status] ?? status}</Tag>
                        ),
                    },
                    { title: "进度", width: 140, ...sortableColumn("progress", sort), render: (_, row) => <Progress percent={Math.round((row.progress ?? 0) * 100)} size="small" /> },
                    {
                        title: "错误",
                        dataIndex: "error",
                        width: 220,
                        ellipsis: true,
                        render: (error: string | null | undefined) =>
                            error ? (
                                <Tooltip title={<pre style={{ whiteSpace: "pre-wrap", margin: 0, maxHeight: 320, overflow: "auto" }}>{error}</pre>}>
                                    <Typography.Text type="danger" copyable={{ text: error, icon: <CopyOutlined />, tooltips: false }}>
                                        {error.split("\n")[0].slice(0, 80)}
                                    </Typography.Text>
                                </Tooltip>
                            ) : (
                                "—"
                            ),
                    },
                    {
                        title: "产物",
                        dataIndex: "media",
                        width: 260,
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
