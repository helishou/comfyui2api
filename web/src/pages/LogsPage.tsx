import { useCallback, useEffect, useMemo, useState } from "react";
import { PrefTable } from "../components/PrefTable";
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
    Switch,
    Table,
    Tag,
    Tooltip,
    Typography,
} from "antd";
import { CopyOutlined, DownloadOutlined, HistoryOutlined, ReloadOutlined } from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";

import { api, mediaUrl, type GenerationLog, type LogSummary } from "../api";
import { formatLocalTime } from "../lib/local-time";
import { PromptBlock } from "../lib/prompt-display";
import { formatDuration } from "../lib/format-duration";
import { sortRows, sortStateFrom, sortableColumn, type SortState } from "../lib/table-sort";

const STATUS = ["success", "failed", "cancelled", "running", "queued"] as const;

/** 标准参数 key → 中文名，与后端 log-stats.PARAM_LABELS 一致（单一协议，前端只负责显示）。 */
const STANDARD_LABEL: Record<string, string> = {
    size: "尺寸", seed: "随机种子", steps: "步数", cfg: "CFG", guidance: "引导强度",
    fps: "帧率", frames: "帧数", seconds: "时长", speed: "语速", quality: "质量",
    style: "风格", language: "语言", voice: "音色",
};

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

/** 明细默认时间倒序，与后端默认 ORDER BY 一致：列头一开始就显示这个状态，不至于「排了但没提示」。 */
const DEFAULT_LOG_SORT: SortState = { key: "createdAt", order: "descend" };

/** 参数区只留运行字段：解析报告与耗时已有独立区块，长提示词截断避免整屏重复。 */
function compactParams(params?: Record<string, unknown>) {
    if (!params) return {};
    const out = { ...params } as Record<string, unknown>;
    delete out.llm;
    delete out.timing;
    const fields = out.fields;
    if (fields && typeof fields === "object") {
        out.fields = Object.fromEntries(
            Object.entries(fields as Record<string, unknown>).map(([key, value]) => [
                key,
                typeof value === "string" && value.length > 120 ? `${value.slice(0, 80)}…（见提示词区块）` : value,
            ]),
        );
    }
    return out;
}

type OutputLike = { url: string; mimeType?: string; storageKey?: string; name?: string };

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

/** 输入参考图：按文件名读本地 ComfyUI input 原件；不在了就显示「丢失」。 */
function InputRefPreview({ refItem, index }: { refItem: { type?: string; name?: string; file?: string; storageKey?: string }; index: number }) {
    const [lost, setLost] = useState(false);
    const label = refItem.name || `输入 ${index + 1}`;
    const href = refItem.file
        ? `/api/logs/input-image?file=${encodeURIComponent(refItem.file)}`
        : refItem.storageKey ? mediaUrl(`/media/${refItem.storageKey}`) : "";
    if (!href || lost) {
        return (
            <div className="log-thumb log-thumb-lost" title={`${label}：本地文件已丢失`}>
                <span>丢失</span>
                <small>{label}</small>
            </div>
        );
    }
    const isAudio = /\.wav$|\.mp3$|\.flac$|\.m4a$/i.test(refItem.file || "");
    if (isAudio) {
        return (
            <a className="log-thumb log-thumb-audio" href={href} target="_blank" rel="noreferrer" title={label}>♪</a>
        );
    }
    return (
        <a href={href} target="_blank" rel="noreferrer" title={`${label}（本地原件）`}>
            <img className="log-thumb" src={href} alt={label} loading="lazy" onError={() => setLost(true)} />
        </a>
    );
}

/** 视频缩略图：先试服务端首帧 PNG，404/抽帧失败再退回 <video> 元数据首帧。 */
function VideoThumb({ href, className, label }: { href: string; className: string; label: string }) {
    const [failed, setFailed] = useState(false);
    if (failed) return <video className={className} src={href} muted playsInline preload="metadata" />;
    return <img className={className} src={`${href}/poster`} alt={label} loading="lazy" onError={() => setFailed(true)} />;
}

/** 产物预览：图片出缩略图、视频出首帧（带播放角标）、音频出图标；点开原文件。 */
function OutputPreview({ output, index, className }: { output: OutputLike; index: number; className?: string }) {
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
                <VideoThumb href={href} className={thumbClass} label={label} />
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
    const [platforms, setPlatforms] = useState<string[]>([]);
    const [paging, setPaging] = useState({ page: 1, size: 20 });
    const [auto, setAuto] = useState(false);
    // 明细是服务端分页：只在当前页排序会给出跨页错误的顺序，所以排序交给后端。
    const [sort, setSort] = useState<SortState>(DEFAULT_LOG_SORT);
    // 汇总表由后端一次给全量，本地排序即可。
    const [summarySort, setSummarySort] = useState<SortState>(null);

    // 前置解析报告与耗时拆分由执行器写进日志 params（老日志没有这两块，自动隐藏）
    const llmReport = (opened?.params?.llm ?? null) as Record<string, unknown> | null;
    const timing = (opened?.params?.timing ?? null) as Record<string, unknown> | null;
    // 全能模型的选路依据：说清这次为什么走到了这个工作流（字面命中/弱命中/场景默认）。
    const omniRoute = (opened?.params?.omni ?? null) as {
        workflow?: string;
        matchedTriggers?: string[];
        reason?: string;
        match?: "literal" | "soft" | "default";
        candidates?: number;
        untrigged?: number;
        excludedByImages?: number;
        ms?: number;
        model?: string;
    } | null;

    const sortParam = useMemo<Record<string, string | undefined>>(
        () => (sort ? { sort: sort.key, order: sort.order === "descend" ? "desc" : "asc" } : {}),
        [sort],
    );

    const query = useMemo<Record<string, string | number | undefined>>(
        () => ({
            ...filter,
            ...sortParam,
            limit: paging.size,
            offset: (paging.page - 1) * paging.size,
        }),
        [filter, paging, sortParam],
    );

    const summaryRows = useMemo(
        () => sortRows(summary, summarySort, (row, key) => (row as unknown as Record<string, unknown>)[key]),
        [summary, summarySort],
    );

    /** keepSelection：自动刷新只换数据，不清空用户正在勾选的行。 */
    const load = useCallback((keepSelection = false) => {
        setLoading(true);
        api
            .logs(query)
            .then((value) => {
                setRows(value.data);
                setTotal(Number((value as { total?: number }).total ?? value.data.length));
                if (!keepSelection) setSelected([]);
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [query, message]);

    const loadSummary = useCallback(() => {
        api
            .logsSummary()
            .then((value) => {
                setSummary(value.data);
                // 平台是自由文本，写死候选会漏掉 canvas-image / canvas-video 等真实值。
                setPlatforms(value.platforms ?? []);
            })
            .catch(() => {
                /* 概览失败不影响明细 */
            });
    }, []);

    useEffect(() => {
        load();
    }, [load]);
    useEffect(loadSummary, [loadSummary]);

    useEffect(() => {
        if (!auto) return;
        const timer = setInterval(() => {
            load(true);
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
                // 后端按 offset 分页；“导出全部”必须翻完，不能只拿前 1000 条。
                const collected: GenerationLog[] = [];
                const pageSize = 1000;
                for (let offset = 0; offset < total; offset += pageSize) {
                    const value = await api.logs({ ...filter, ...sortParam, limit: pageSize, offset });
                    collected.push(...value.data);
                    if (value.data.length < pageSize) break;
                }
                payload = collected;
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

            <div className="kpi-band">
                <div className="kpi kpi--sm">
                    <div className="kpi__head"><HistoryOutlined />运行次数</div>
                    <div className="kpi__value">{stats.count}</div>
                </div>
                <div className="kpi kpi--sm">
                    <div className="kpi__head"><i className="c-ok" style={{ width: 6, height: 6, borderRadius: 2 }} />成功</div>
                    <div className="kpi__value" style={{ color: "#4ade80" }}>{stats.succeeded}</div>
                </div>
                <div className="kpi kpi--sm">
                    <div className="kpi__head"><i className="c-fail" style={{ width: 6, height: 6, borderRadius: 2 }} />失败</div>
                    <div className="kpi__value" style={{ color: stats.failed ? "#f87171" : undefined }}>{stats.failed}</div>
                </div>
                <div className="kpi kpi--sm">
                    <div className="kpi__head"><i className="c-run" style={{ width: 6, height: 6, borderRadius: 2 }} />进行中</div>
                    <div className="kpi__value">{stats.running}</div>
                </div>
            </div>

            <div className="toolbar-card logs-toolbar">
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
                            style={{ width: 100 }}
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
                            style={{ width: 180 }}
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
                            style={{ width: 100 }}
                            placeholder="平台"
                            value={filter.platform}
                            onChange={(platform) => {
                                setPaging((p) => ({ ...p, page: 1 }));
                                setFilter((current) => ({ ...current, platform }));
                            }}
                            options={platforms.map((value) => ({ value, label: value }))}
                        />
                        <DatePicker.RangePicker
                            showTime
                            allowClear
                            style={{ width: 220 }}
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
                            style={{ width: 180 }}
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
                <PrefTable<GenerationLog> tableKey="logspage-1"
                    size="middle"
                    rowKey="id"
                    loading={loading}
                    dataSource={rows}
                    scroll={{ x: "max-content" }}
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
                    onChange={(_pagination, _filters, sorter, extra) => {
                        // antd 翻页也会触发表级 onChange（action="paginate"）。若在这里把页码
                        // 重置回 1，会覆盖 pagination.onChange 刚设的新页，导致永远翻不动。
                        // 只有排序/筛选变化才回到第一页。
                        if (extra.action === "paginate") return;
                        setSort(sortStateFrom(sorter, DEFAULT_LOG_SORT));
                        setPaging((p) => ({ ...p, page: 1 }));
                    }}
                    columns={[
                        {
                            title: "时间",
                            dataIndex: "createdAt",
                            width: 165, ...sortableColumn("createdAt", sort),
                            render: (value: string) => (
                                <Tooltip title={value}>
                                    <Typography.Text type="secondary" style={{ fontVariantNumeric: "tabular-nums" }}>
                                        {formatLocalTime(value)}
                                    </Typography.Text>
                                </Tooltip>
                            ),
                        },
                        {
                            title: "状态",
                            dataIndex: "status",
                            width: 100, ...sortableColumn("status", sort),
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
                            width: 210, ...sortableColumn("model", sort),
                            render: (value: string | null, row) => {
                                const workflow = row.workflow ?? null;
                                const shortWorkflow = workflow
                                    ? String(workflow).replace(/^custom\//, "").replace(/\.json$/, "")
                                    : null;
                                // workflow 类型的日志没有 model（只有画布/全能模型调用才有），
                                // 主行直接回落成工作流短名，既不显示「—」也不必在副行重复同一个名字。
                                const model = value ?? shortWorkflow ?? "—";
                                const showWorkflow = Boolean(workflow && value && workflow !== value);
                                return (
                                    <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                                        <Tooltip title={model}>
                                            <span className="mono-inline" style={{ fontSize: 12 }}>{model}</span>
                                        </Tooltip>
                                        {showWorkflow ? (
                                            <Tooltip title={`实际路由工作流：${workflow}`}>
                                                <Typography.Text type="secondary" style={{ fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                                                    ↳ {shortWorkflow}
                                                </Typography.Text>
                                            </Tooltip>
                                        ) : null}
                                    </div>
                                );
                            },
                        },
                        { title: "平台", dataIndex: "platform", width: 100, ...sortableColumn("platform", sort), render: (value: string) => <Tag bordered={false}>{value}</Tag> },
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
                                        {outputs.slice(0, 3).map((output, index) => (
                                            <OutputPreview key={`${row.id}-${index}`} output={output} index={index} />
                                        ))}
                                        {outputs.length > 3 ? <Typography.Text type="secondary">+{outputs.length - 3}</Typography.Text> : null}
                                    </Space>
                                );
                            },
                        },
                        ...(hasDuration
                            ? [{
                                  title: "耗时",
                                  dataIndex: "durationMs" as const,
                                  width: 100, ...sortableColumn("durationMs", sort),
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
                <PrefTable<LogSummary> tableKey="logspage-2"
                    size="middle"
                    rowKey="workflow"
                    dataSource={summaryRows}
                    scroll={{ x: "max-content" }}
                    locale={{ emptyText: <Empty description="还没有运行记录" image={Empty.PRESENTED_IMAGE_SIMPLE} /> }}
                    pagination={{ pageSize: 20, hideOnSinglePage: true }}
                    onChange={(_pagination, _filters, sorter) => setSummarySort(sortStateFrom(sorter, null))}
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
                            dataIndex: "workflow", ...sortableColumn("workflow", summarySort),
                            render: (value: string) =>
                                value === "(未命名)" ? <Typography.Text type="secondary">未命名</Typography.Text> : <span className="mono-inline">{value}</span>,
                        },
                        { title: "运行次数", dataIndex: "total", width: 100, ...sortableColumn("total", summarySort) },
                        { title: "成功", dataIndex: "succeeded", width: 80, ...sortableColumn("succeeded", summarySort), render: (value: number) => <Typography.Text type="success">{value}</Typography.Text> },
                        { title: "失败", dataIndex: "failed", width: 80, ...sortableColumn("failed", summarySort), render: (value: number) => (value ? <Typography.Text type="danger">{value}</Typography.Text> : 0) },
                        { title: "进行中", dataIndex: "running", width: 90, ...sortableColumn("running", summarySort) },
                        {
                            title: "最近一次",
                            dataIndex: "lastAt",
                            width: 220, ...sortableColumn("lastAt", summarySort),
                            render: (value: string, row) => (
                                <Space size={6}>
                                    <Typography.Text type="secondary">{formatLocalTime(value)}</Typography.Text>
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
                            <Typography.Text type="secondary">{formatLocalTime(opened.createdAt)}</Typography.Text>
                            <Typography.Text type="secondary">耗时 {formatDuration(opened.durationMs)}</Typography.Text>
                        </Space>

                        {(opened.outputs ?? []).length ? (
                            <div className="drawer-outputs">
                                {(opened.outputs ?? []).map((output, index) => (
                                    <OutputPreview key={index} output={output} index={index} className="drawer-output" />
                                ))}
                            </div>
                        ) : null}

                        {(opened.references ?? []).length ? (
                            <div>
                                <Typography.Text type="secondary">输入参考图（本地原件，文件已清理则标「丢失」）</Typography.Text>
                                <div className="drawer-outputs" style={{ marginTop: 4 }}>
                                    {(opened.references ?? []).map((refItem, index) => (
                                        <InputRefPreview key={index} refItem={refItem} index={index} />
                                    ))}
                                </div>
                            </div>
                        ) : null}

                        {omniRoute ? (
                            <div>
                                <Typography.Text type="secondary">选路依据（全能模型）</Typography.Text>
                                <Space wrap size={6} style={{ marginTop: 4 }}>
                                    {omniRoute.match ? (
                                        <Tag color={omniRoute.match === "default" ? "gold" : omniRoute.match === "soft" ? "blue" : "green"}>
                                            {omniRoute.match === "default" ? "场景默认" : omniRoute.match === "soft" ? "弱命中" : "字面命中"}
                                        </Tag>
                                    ) : null}
                                    {omniRoute.matchedTriggers?.length ? <Tag bordered={false}>命中：{omniRoute.matchedTriggers.join("、")}</Tag> : null}
                                    {typeof omniRoute.candidates === "number" ? <Tag bordered={false}>参与候选 {omniRoute.candidates}</Tag> : null}
                                    {omniRoute.untrigged ? <Tag color="orange">{omniRoute.untrigged} 个候选没有触发词</Tag> : null}
                                    {omniRoute.excludedByImages ? <Tag bordered={false}>{omniRoute.excludedByImages} 个因图片数不足排除</Tag> : null}
                                    {omniRoute.model ? <Tag bordered={false}>{omniRoute.model}</Tag> : null}
                                    <Tag bordered={false}>{formatDuration(Number(omniRoute.ms ?? 0))}</Tag>
                                </Space>
                                {omniRoute.reason ? (
                                    <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 0 }}>
                                        {omniRoute.reason}
                                    </Typography.Paragraph>
                                ) : null}
                            </div>
                        ) : null}

                        {opened.prompt ? <PromptBlock text={opened.prompt} label="提示词" /> : null}

                        {timing ? (
                            <div>
                                <Typography.Text type="secondary">耗时明细</Typography.Text>
                                <Space wrap size={12} style={{ marginTop: 4 }}>
                                    <Tag bordered={false}>前置解析 {formatDuration(Number(timing.llmMs ?? 0))}</Tag>
                                    <Tag bordered={false}>跑图 {formatDuration(Number(timing.generationMs ?? 0))}</Tag>
                                    <Tag color="blue">合计 {formatDuration(Number(timing.totalMs ?? 0))}</Tag>
                                </Space>
                            </div>
                        ) : null}

                        {llmReport ? (
                            <div>
                                <Typography.Text type="secondary">前置 LLM 解析</Typography.Text>
                                <Space wrap size={6} style={{ marginTop: 4 }}>
                                    {llmReport.model ? <Tag>{String(llmReport.model)}</Tag> : null}
                                    <Tag bordered={false}>{formatDuration(Number(llmReport.ms ?? 0))}</Tag>
                                    {llmReport.cached ? <Tag color="green">缓存</Tag> : null}
                                    {llmReport.error ? <Tag color="red">解析失败</Tag> : null}
                                </Space>
                                {typeof llmReport.notes === "string" && llmReport.notes ? (
                                    <Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
                                        {String(llmReport.notes)}
                                    </Typography.Paragraph>
                                ) : null}
                                {typeof llmReport.promptBefore === "string" ? (
                                    <div style={{ marginTop: 6 }}>
                                        <Typography.Text type="secondary">解析前提示词</Typography.Text>
                                        <Typography.Paragraph copyable style={{ marginBottom: 0, whiteSpace: "pre-wrap" }}>
                                            {String(llmReport.promptBefore)}
                                        </Typography.Paragraph>
                                    </div>
                                ) : null}
                                {typeof llmReport.promptAfter === "string" ? (
                                    <div style={{ marginTop: 6 }}>
                                        <PromptBlock text={String(llmReport.promptAfter)} label="解析后提示词" />
                                    </div>
                                ) : null}
                                <div style={{ marginTop: 6 }}>
                                    <Typography.Text type="secondary">解析写入的参数</Typography.Text>
                                    <pre className="engine-json">{JSON.stringify(llmReport.parsedParams ?? llmReport.params ?? {}, null, 2)}</pre>
                                </div>
                                {llmReport.error ? <pre className="engine-json engine-json-error">{String(llmReport.error)}</pre> : null}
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
                            <Typography.Text type="secondary">关键参数</Typography.Text>
                            {(() => {
                                const standard = opened.standard ?? {};
                                const entries = Object.entries(standard)
                                    .filter(([, value]) => value !== undefined && value !== "")
                                    // 尺寸/时长/帧数等视觉参数排前，其余按协议顺序
                                    .sort(([a], [b]) => {
                                        const rank = (k: string) => ["size", "seconds", "fps", "frames", "steps", "seed"].indexOf(k);
                                        return (rank(a) < 0 ? 99 : rank(a)) - (rank(b) < 0 ? 99 : rank(b));
                                    });
                                if (!entries.length) return (
                                    <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 0 }}>
                                        该工作流未暴露标准参数（尺寸/时长等写入了生成字段，见下方原始参数）
                                    </Typography.Paragraph>
                                );
                                return (
                                    <Space wrap size={6} style={{ marginTop: 4 }}>
                                        {entries.map(([key, value]) => (
                                            <Tag key={key} bordered={false} color={key === "size" || key === "seconds" ? "blue" : undefined}>
                                                {STANDARD_LABEL[key] ?? key}：{value}
                                            </Tag>
                                        ))}
                                    </Space>
                                );
                            })()}
                            <details style={{ marginTop: 6 }}>
                                <summary style={{ cursor: "pointer" }}>原始参数（含生成字段）</summary>
                                <pre className="engine-json" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 220, overflow: "auto" }}>
                                    {JSON.stringify(compactParams(opened.params), null, 2)}
                                </pre>
                                {(llmReport || timing) ? (
                                    <pre className="engine-json" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 260, overflow: "auto" }}>
                                        {JSON.stringify(opened.params ?? {}, null, 2)}
                                    </pre>
                                ) : null}
                            </details>
                        </div>
                    </Space>
                ) : null}
            </Drawer>
        </div>
    );
}
