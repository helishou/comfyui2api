import { useCallback, useEffect, useMemo, useState } from "react";
import {
    App as AntApp,
    Button,
    DatePicker,
    Dropdown,
    Drawer,
    Empty,
    Input,
    Popconfirm,
    Segmented,
    Select,
    Space,
    Statistic,
    Switch,
    Table,
    Tag,
    Tooltip,
    Typography,
} from "antd";
import { CopyOutlined, DownloadOutlined, ReloadOutlined } from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";

import { api, mediaUrl, type GenerationLog, type LogSummary } from "../api";

const STATUS = ["success", "failed", "cancelled", "running", "queued"] as const;

const STATUS_LABEL: Record<string, string> = {
    success: "成功",
    failed: "失败",
    cancelled: "已取消",
    running: "运行中",
    queued: "排队中",
};

const STATUS_COLOR: Record<string, string> = {
    success: "green",
    failed: "red",
    cancelled: "default",
    running: "processing",
    queued: "blue",
};

type Filter = { status?: string; model?: string; platform?: string; q?: string; from?: string; to?: string };

function formatDuration(ms?: number) {
    if (!ms || ms <= 0) return "—";
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes} 分 ${seconds} 秒`;
}

type OutputLike = { url: string; mimeType?: string; storageKey?: string };

function isImage(output: OutputLike) {
    if (output.mimeType) return output.mimeType.startsWith("image/");
    return /image|(png|jpe?g|webp|gif|avif)/i.test(`${output.storageKey ?? ""}${output.url}`);
}

/** 生成日志：筛选、分页、产物预览。 */
export function LogsPage() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<GenerationLog[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [filter, setFilter] = useState<Filter>({});
    const [keyword, setKeyword] = useState("");
    const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [opened, setOpened] = useState<GenerationLog | null>(null);
    const [view, setView] = useState<"detail" | "workflow">("detail");
    const [summary, setSummary] = useState<LogSummary[]>([]);
    const [paging, setPaging] = useState({ page: 1, size: 20 });
    const [auto, setAuto] = useState(false);

    const query = useMemo<Record<string, string | number | undefined>>(
        () => ({
            ...filter,
            limit: paging.size,
            offset: (paging.page - 1) * paging.size,
        }),
        [filter, paging],
    );

    const load = useCallback(() => {
        setLoading(true);
        api
            .logs(query)
            .then((value) => {
                setRows(value.data);
                setTotal(Number((value as { total?: number }).total ?? value.data.length));
                setSelected([]);
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [query, message]);

    const loadSummary = useCallback(() => {
        api
            .logsSummary()
            .then((value) => setSummary(value.data))
            .catch(() => {
                /* 概览失败不影响明细 */
            });
    }, []);

    useEffect(load, [load]);
    useEffect(loadSummary, [loadSummary]);

    useEffect(() => {
        if (!auto) return;
        const timer = setInterval(() => {
            load();
            loadSummary();
        }, 5000);
        return () => clearInterval(timer);
    }, [auto, load, loadSummary]);

    const hasDuration = useMemo(() => rows.some((row) => Number(row.durationMs || 0) > 0), [rows]);

    const stats = useMemo(() => {
        const succeeded = summary.reduce((sum, item) => sum + item.succeeded, 0);
        const failed = summary.reduce((sum, item) => sum + item.failed, 0);
        const running = summary.reduce((sum, item) => sum + item.running, 0);
        const count = summary.reduce((sum, item) => sum + item.total, 0);
        return { count, succeeded, failed, running };
    }, [summary]);

    const exportRows = async (all = false) => {
        let payload = selected.length ? rows.filter((row) => selected.includes(row.id)) : rows;
        if (all) {
            try {
                const value = await api.logs({ ...filter, limit: 1000, offset: 0 });
                payload = value.data;
            } catch (error) {
                message.error((error as Error).message);
                return;
            }
        }
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `generation-logs-${dayjs().format("YYYYMMDD-HHmmss")}.json`;
        link.click();
        URL.revokeObjectURL(url);
    };

    const copyError = async (text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            message.success("错误信息已复制");
        } catch {
            message.error("复制失败，请手动选择文本");
        }
    };

    const workflowOptions = useMemo(
        () => summary.map((item) => ({ value: item.workflow, label: item.workflow === "(未命名)" ? "未命名" : item.workflow })),
        [summary],
    );

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>
                        生成日志
                    </Typography.Title>
                    <Typography.Text type="secondary">
                        每次生成留一条记录；可按状态、工作流、平台、关键词和时间范围筛选，产物支持预览。
                    </Typography.Text>
                </div>
                <Space wrap>
                    <Space size={6}>
                        <Typography.Text type="secondary">自动刷新</Typography.Text>
                        <Switch size="small" checked={auto} onChange={setAuto} />
                    </Space>
                    <Dropdown
                        disabled={!rows.length}
                        menu={{
                            items: [
                                { key: "page", label: selected.length ? `导出选中 ${selected.length} 条` : "导出本页" },
                                { key: "filtered", label: `导出全部筛选结果（${total} 条）` },
                            ],
                            onClick: ({ key }) => void exportRows(key === "filtered"),
                        }}
                    >
                        <Button icon={<DownloadOutlined />} disabled={!rows.length}>
                            导出
                        </Button>
                    </Dropdown>
                    <Popconfirm
                        title={`删除选中的 ${selected.length} 条日志？`}
                        disabled={!selected.length}
                        onConfirm={() =>
                            api
                                .removeLogs(selected)
                                .then((value) => {
                                    message.success(`已删除 ${value.removed} 条`);
                                    load();
                                    loadSummary();
                                })
                                .catch((error: Error) => message.error(error.message))
                        }
                    >
                        <Button danger disabled={!selected.length}>
                            删除选中
                        </Button>
                    </Popconfirm>
                    <Button
                        icon={<ReloadOutlined />}
                        loading={loading}
                        onClick={() => {
                            load();
                            loadSummary();
                        }}
                    >
                        刷新
                    </Button>
                </Space>
            </div>

            <div className="stat-row">
                <div className="stat-card">
                    <Statistic title="运行次数" value={stats.count} />
                </div>
                <div className="stat-card">
                    <Statistic title="成功" value={stats.succeeded} valueStyle={{ color: "#4ade80" }} />
                </div>
                <div className={`stat-card${stats.failed ? " is-alert" : ""}`}>
                    <Statistic title="失败" value={stats.failed} valueStyle={{ color: stats.failed ? "#f87171" : undefined }} />
                </div>
                <div className="stat-card">
                    <Statistic title="进行中" value={stats.running} valueStyle={{ color: stats.running ? undefined : "#6b7686" }} />
                </div>
            </div>

            <div className="toolbar-card">
                <Segmented
                    value={view}
                    onChange={(value) => setView(value as "detail" | "workflow")}
                    options={[
                        { value: "detail", label: "明细" },
                        { value: "workflow", label: "按工作流" },
                    ]}
                />
                {view === "detail" ? (
                    <Space wrap size={8}>
                        <Select
                            allowClear
                            style={{ width: 120 }}
                            placeholder="状态"
                            value={filter.status}
                            onChange={(status) => {
                                setPaging((p) => ({ ...p, page: 1 }));
                                setFilter((current) => ({ ...current, status }));
                            }}
                            options={STATUS.map((value) => ({ value, label: STATUS_LABEL[value] ?? value }))}
                        />
                        <Select
                            allowClear
                            showSearch
                            style={{ width: 240 }}
                            placeholder="工作流 / 模型"
                            value={filter.model}
                            onChange={(workflow) => {
                                setPaging((p) => ({ ...p, page: 1 }));
                                setFilter((current) => ({ ...current, model: workflow }));
                            }}
                            options={workflowOptions}
                        />
                        <Select
                            allowClear
                            style={{ width: 140 }}
                            placeholder="平台"
                            value={filter.platform}
                            onChange={(platform) => {
                                setPaging((p) => ({ ...p, page: 1 }));
                                setFilter((current) => ({ ...current, platform }));
                            }}
                            options={["workflow", "engine", "canvas"].map((value) => ({ value, label: value }))}
                        />
                        <DatePicker.RangePicker
                            showTime
                            allowClear
                            style={{ width: 320 }}
                            value={(range as never) ?? null}
                            onChange={(value) => {
                                setRange(value as never);
                                setPaging((p) => ({ ...p, page: 1 }));
                                setFilter((current) => ({
                                    ...current,
                                    from: value?.[0] ? value[0].toISOString() : undefined,
                                    to: value?.[1] ? value[1].toISOString() : undefined,
                                }));
                            }}
                        />
                        <Input.Search
                            allowClear
                            style={{ width: 240 }}
                            placeholder="提示词 / 错误关键词"
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value)}
                            onSearch={(value) => {
                                setPaging((p) => ({ ...p, page: 1 }));
                                setFilter((current) => ({ ...current, q: value.trim() || undefined }));
                            }}
                        />
                    </Space>
                ) : (
                    <Typography.Text type="secondary">点任意一行会切到明细并按该工作流筛选</Typography.Text>
                )}
            </div>

            {view === "detail" ? (
                <Table<GenerationLog>
                    size="middle"
                    rowKey="id"
                    loading={loading}
                    dataSource={rows}
                    locale={{ emptyText: <Empty description="没有匹配的日志" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                    rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys.map(String)) }}
                    pagination={{
                        current: paging.page,
                        pageSize: paging.size,
                        total,
                        showSizeChanger: true,
                        pageSizeOptions: [20, 50, 100],
                        showTotal: (value) => `共 ${value} 条`,
                        onChange: (page, size) => setPaging({ page, size }),
                    }}
                    columns={[
                        {
                            title: "时间",
                            dataIndex: "createdAt",
                            width: 165,
                            render: (value: string) => (
                                <Tooltip title={value}>
                                    <Typography.Text type="secondary" style={{ fontVariantNumeric: "tabular-nums" }}>
                                        {value?.replace("T", " ").slice(0, 19)}
                                    </Typography.Text>
                                </Tooltip>
                            ),
                        },
                        {
                            title: "状态",
                            dataIndex: "status",
                            width: 100,
                            render: (status: string, row) => {
                                const tag = <Tag color={STATUS_COLOR[status] ?? "blue"}>{STATUS_LABEL[status] ?? status}</Tag>;
                                return status === "failed" && row.error ? (
                                    <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{row.error.slice(0, 500)}</span>}>{tag}</Tooltip>
                                ) : (
                                    tag
                                );
                            },
                        },
                        {
                            title: "工作流 / 模型",
                            dataIndex: "model",
                            ellipsis: true,
                            render: (value: string | null, row) => {
                                const name = value ?? row.workflow ?? "—";
                                return (
                                    <Tooltip title={name}>
                                        <span className="mono-inline">{name}</span>
                                    </Tooltip>
                                );
                            },
                        },
                        { title: "平台", dataIndex: "platform", width: 100, render: (value: string) => <Tag bordered={false}>{value}</Tag> },
                        {
                            title: "提示词",
                            dataIndex: "prompt",
                            ellipsis: true,
                            render: (value: string | null) =>
                                value ? (
                                    <Tooltip title={value.length > 120 ? `${value.slice(0, 400)}…` : value}>
                                        <span className="log-prompt">{value}</span>
                                    </Tooltip>
                                ) : (
                                    <Typography.Text type="secondary">—</Typography.Text>
                                ),
                        },
                        {
                            title: "产物",
                            width: 150,
                            render: (_, row) => {
                                const outputs = row.outputs ?? [];
                                if (!outputs.length) return <Typography.Text type="secondary">—</Typography.Text>;
                                return (
                                    <Space size={6} wrap>
                                        {outputs.slice(0, 3).map((output, index) =>
                                            isImage(output) ? (
                                                <a key={`${row.id}-${index}`} href={mediaUrl(output.url)} target="_blank" rel="noreferrer">
                                                    <img className="log-thumb" src={mediaUrl(output.url)} alt={`产物 ${index + 1}`} />
                                                </a>
                                            ) : (
                                                <a key={`${row.id}-${index}`} href={mediaUrl(output.url)} target="_blank" rel="noreferrer">
                                                    #{index + 1}
                                                </a>
                                            ),
                                        )}
                                        {outputs.length > 3 ? <Typography.Text type="secondary">+{outputs.length - 3}</Typography.Text> : null}
                                    </Space>
                                );
                            },
                        },
                        ...(hasDuration
                            ? [{
                                  title: "耗时",
                                  dataIndex: "durationMs" as const,
                                  width: 100,
                                  render: (value?: number) => <Typography.Text type="secondary">{formatDuration(value)}</Typography.Text>,
                              }]
                            : []),
                        {
                            title: "操作",
                            width: 80,
                            render: (_, row) => (
                                <Button size="small" type="link" onClick={() => setOpened(row)}>
                                    详情
                                </Button>
                            ),
                        },
                    ]}
                />
            ) : (
                <Table<LogSummary>
                    size="middle"
                    rowKey="workflow"
                    dataSource={summary}
                    locale={{ emptyText: <Empty description="还没有运行记录" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                    pagination={{ pageSize: 20, hideOnSinglePage: true }}
                    onRow={(row) => ({
                        style: { cursor: "pointer" },
                        onClick: () => {
                            setFilter((current) => ({ ...current, model: row.workflow === "(未命名)" ? undefined : row.workflow }));
                            setPaging((p) => ({ ...p, page: 1 }));
                            setView("detail");
                        },
                    })}
                    columns={[
                        {
                            title: "工作流",
                            dataIndex: "workflow",
                            render: (value: string) =>
                                value === "(未命名)" ? <Typography.Text type="secondary">未命名</Typography.Text> : <span className="mono-inline">{value}</span>,
                        },
                        { title: "运行次数", dataIndex: "total", width: 100, sorter: (a, b) => a.total - b.total },
                        { title: "成功", dataIndex: "succeeded", width: 80, render: (value: number) => <Typography.Text type="success">{value}</Typography.Text> },
                        { title: "失败", dataIndex: "failed", width: 80, render: (value: number) => (value ? <Typography.Text type="danger">{value}</Typography.Text> : 0) },
                        { title: "进行中", dataIndex: "running", width: 90 },
                        {
                            title: "最近一次",
                            dataIndex: "lastAt",
                            width: 220,
                            render: (value: string, row) => (
                                <Space size={6}>
                                    <Typography.Text type="secondary">{value?.replace("T", " ").slice(0, 19)}</Typography.Text>
                                    <Tag color={STATUS_COLOR[row.lastStatus] ?? "blue"}>{STATUS_LABEL[row.lastStatus] ?? row.lastStatus}</Tag>
                                </Space>
                            ),
                        },
                    ]}
                />
            )}

            <Drawer width={620} open={Boolean(opened)} title={opened ? `日志 ${opened.id.slice(0, 8)}` : ""} onClose={() => setOpened(null)}>
                {opened ? (
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        <Space wrap size={6}>
                            <Tag color={STATUS_COLOR[opened.status] ?? "blue"}>{STATUS_LABEL[opened.status] ?? opened.status}</Tag>
                            <Tag bordered={false}>{opened.platform}</Tag>
                            {opened.model ? <Tag>{opened.model}</Tag> : null}
                            {opened.workflow && opened.workflow !== opened.model ? <Tag>{opened.workflow}</Tag> : null}
                            <Typography.Text type="secondary">{opened.createdAt?.replace("T", " ").slice(0, 19)}</Typography.Text>
                            <Typography.Text type="secondary">耗时 {formatDuration(opened.durationMs)}</Typography.Text>
                        </Space>

                        {(opened.outputs ?? []).length ? (
                            <div className="drawer-outputs">
                                {(opened.outputs ?? []).map((output, index) =>
                                    isImage(output) ? (
                                        <a key={index} href={mediaUrl(output.url)} target="_blank" rel="noreferrer">
                                            <img src={mediaUrl(output.url)} alt={`产物 ${index + 1}`} />
                                        </a>
                                    ) : (
                                        <a key={index} href={mediaUrl(output.url)} target="_blank" rel="noreferrer">
                                            产物 #{index + 1}
                                        </a>
                                    ),
                                )}
                            </div>
                        ) : null}

                        {opened.prompt ? (
                            <div>
                                <Typography.Text type="secondary">提示词</Typography.Text>
                                <Typography.Paragraph copyable={{ text: opened.prompt }} style={{ marginBottom: 0 }}>
                                    {opened.prompt}
                                </Typography.Paragraph>
                            </div>
                        ) : null}

                        {opened.error ? (
                            <div>
                                <Space size={6}>
                                    <Typography.Text type="danger">错误</Typography.Text>
                                    <Button size="small" type="link" icon={<CopyOutlined />} onClick={() => copyError(opened.error!)}>
                                        复制
                                    </Button>
                                </Space>
                                <pre className="engine-json engine-json-error">{opened.error}</pre>
                            </div>
                        ) : null}

                        <div>
                            <Typography.Text type="secondary">参数</Typography.Text>
                            <pre className="engine-json">{JSON.stringify(opened.params ?? {}, null, 2)}</pre>
                        </div>
                    </Space>
                ) : null}
            </Drawer>
        </div>
    );
}
