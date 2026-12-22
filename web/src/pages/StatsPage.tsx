import { useEffect, useMemo, useState } from "react";
import {
    App as AntApp, Alert, Button, Card, DatePicker, Empty, Input, Select, Space, Statistic, Tag, Tooltip, Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { ReloadOutlined } from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";

import { api, type RoutingModelRow, type RoutingStatsResponse, type WorkflowStat, type WorkflowStatsResponse } from "../api";
import { PrefTable } from "../components/PrefTable";
import { formatDuration } from "../lib/format-duration";
import { formatLocalTime } from "../lib/local-time";
import { sortRows, sortStateFrom, sortableColumn, type SortState } from "../lib/table-sort";

const { RangePicker } = DatePicker;

const STATUS_OPTIONS = [
    { value: "success", label: "成功" },
    { value: "failed", label: "失败" },
    { value: "cancelled", label: "已取消" },
    { value: "running", label: "运行中" },
    { value: "queued", label: "排队中" },
];

/** 默认口径与原「排序方式」默认值一致：平均耗时慢的在前，没有有效时长的沉底。 */
const DEFAULT_SORT: SortState = { key: "avgMs", order: "descend" };
const DEFAULT_MODEL_SORT: SortState = { key: "total", order: "descend" };

type Filters = {
    range: [Dayjs, Dayjs] | null;
    status?: string;
    platform?: string;
    model?: string;
    q?: string;
    paramKey?: string;
    paramValue?: string;
};

const EMPTY_FILTERS: Filters = { range: null };

export function StatsPage() {
    const { message } = AntApp.useApp();
    const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
    const [result, setResult] = useState<WorkflowStatsResponse | null>(null);
    const [routing, setRouting] = useState<RoutingStatsResponse | null>(null);
    const [loading, setLoading] = useState(false);
    const [refresh, setRefresh] = useState(0);
    // 排序只在前端：一次请求就拿到全部工作流的聚合行，列头排序不必再打后端接口。
    const [sort, setSort] = useState<SortState>(DEFAULT_SORT);
    const [modelSort, setModelSort] = useState<SortState>(DEFAULT_MODEL_SORT);

    // 过滤条件随 refresh 一起被 React 批处理，effect 里拿到的 filters 一定是最新一版。
    useEffect(() => {
        let active = true;
        const query: Record<string, string> = {};
        if (filters.range?.[0] && filters.range?.[1]) {
            query.from = filters.range[0].startOf("day").toISOString();
            query.to = filters.range[1].endOf("day").toISOString();
        }
        if (filters.status) query.status = filters.status;
        if (filters.platform) query.platform = filters.platform;
        if (filters.model) query.model = filters.model;
        if (filters.q) query.q = filters.q;
        if (filters.paramKey && filters.paramValue) {
            query.params = JSON.stringify({ [filters.paramKey]: filters.paramValue });
        }
        setLoading(true);
        api.stats(query)
            .then((value) => { if (active) setResult(value); })
            .catch((error: Error) => { if (active) message.error(error.message); })
            .finally(() => { if (active) setLoading(false); });
        // 选路质量与工作流统计同一套过滤条件，一起刷。
        api.statsRouting(query)
            .then((value) => { if (active) setRouting(value); })
            .catch(() => { if (active) setRouting(null); });
        return () => { active = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [refresh]);

    const apply = (patch: Partial<Filters>) => {
        setFilters((prev) => ({ ...prev, ...patch }));
        setRefresh((value) => value + 1);
    };
    const chooseParam = (key?: string) => {
        setFilters((prev) => ({ ...prev, paramKey: key, paramValue: undefined }));
        setRefresh((value) => value + 1);
    };
    const reset = () => {
        setFilters(EMPTY_FILTERS);
        setRefresh((value) => value + 1);
    };

    const paramOptions = useMemo(() => {
        const found = result?.availableParams.find((item) => item.key === filters.paramKey);
        return (found?.values ?? []).map((item) => ({ value: item.value, label: `${item.value}（${item.count} 次）` }));
    }, [result, filters.paramKey]);

    // 全量行在本地排完再交给表格分页，跨页顺序才是对的。
    const rows = useMemo(
        () => sortRows(result?.data ?? [], sort, (row, key) => (row as unknown as Record<string, unknown>)[key]),
        [result, sort],
    );
    const modelRows = useMemo(
        () => sortRows(routing?.data.byModel ?? [], modelSort, (row, key) => (row as unknown as Record<string, unknown>)[key]),
        [routing, modelSort],
    );

    const columns: ColumnsType<WorkflowStat> = [
        {
            title: "工作流", dataIndex: "workflow", width: 320, ...sortableColumn("workflow", sort),
            render: (value: string) => (
                <Tooltip title={value} mouseEnterDelay={0.4}>
                    <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{value}</span>
                </Tooltip>
            ),
        },
        { title: "次数", dataIndex: "total", width: 90, align: "right", ...sortableColumn("total", sort) },
        {
            title: "成功", dataIndex: "succeeded", width: 80, align: "right", ...sortableColumn("succeeded", sort),
            render: (value: number) => <span style={{ color: value ? "#4ade80" : undefined }}>{value}</span>,
        },
        {
            title: "失败", dataIndex: "failed", width: 80, align: "right", ...sortableColumn("failed", sort),
            render: (value: number) => <span style={{ color: value ? "#f87171" : undefined }}>{value}</span>,
        },
        {
            title: "成功率", dataIndex: "successRate", width: 100, align: "right", ...sortableColumn("successRate", sort),
            render: (value: number | null) => value === null ? "—" : `${value}%`,
        },
        {
            title: "平均时长", dataIndex: "avgMs", width: 110, align: "right", ...sortableColumn("avgMs", sort),
            render: (value: number | null) => <Typography.Text strong>{formatDuration(value)}</Typography.Text>,
        },
        { title: "最短", dataIndex: "minMs", width: 110, align: "right", ...sortableColumn("minMs", sort), render: (value: number | null) => formatDuration(value) },
        { title: "最长", dataIndex: "maxMs", width: 110, align: "right", ...sortableColumn("maxMs", sort), render: (value: number | null) => formatDuration(value) },
        { title: "最近运行", dataIndex: "lastAt", width: 170, ...sortableColumn("lastAt", sort), render: (value: string) => formatLocalTime(value) },
    ];

    const summary = result?.summary;
    const activeParam = filters.paramKey && filters.paramValue
        ? `${result?.availableParams.find((item) => item.key === filters.paramKey)?.label ?? filters.paramKey} = ${filters.paramValue}`
        : null;

    return (
        <div className="engine-page">
            <Typography.Title level={4} style={{ marginTop: 0 }}>工作流统计</Typography.Title>
            <Typography.Paragraph type="secondary" style={{ marginTop: -8 }}>
                按生成日志聚合各工作流的运行次数与耗时；标准参数从日志字段按角色归一化，可对历史记录直接筛选。点列头按该列排序，再点一次反向。
            </Typography.Paragraph>

            <div className="filter-bar" style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
                <RangePicker
                    value={filters.range as unknown as [Dayjs, Dayjs]}
                    allowEmpty={[true, true]}
                    presets={[
                        { label: "今天", value: [dayjs().startOf("day"), dayjs()] },
                        { label: "近 7 天", value: [dayjs().subtract(6, "day").startOf("day"), dayjs()] },
                        { label: "近 30 天", value: [dayjs().subtract(29, "day").startOf("day"), dayjs()] },
                    ]}
                    onChange={(value) => apply({ range: value?.[0] && value?.[1] ? [value[0], value[1]] : null })}
                />
                <Select
                    allowClear placeholder="状态" style={{ width: 120 }} options={STATUS_OPTIONS}
                    value={filters.status} onChange={(value) => apply({ status: value })}
                />
                <Select
                    allowClear showSearch placeholder="标准参数" style={{ width: 150 }}
                    options={(result?.availableParams ?? []).map((item) => ({ value: item.key, label: item.label }))}
                    value={filters.paramKey} onChange={chooseParam}
                />
                <Select
                    allowClear showSearch placeholder="参数值" style={{ width: 200 }}
                    options={paramOptions} value={filters.paramValue}
                    disabled={!filters.paramKey || !paramOptions.length}
                    onChange={(value) => apply({ paramValue: value })}
                    notFoundContent="该参数暂无可用值"
                />
                <Input
                    allowClear placeholder="平台" style={{ width: 130 }} value={filters.platform}
                    onChange={(event) => setFilters((prev) => ({ ...prev, platform: event.target.value || undefined }))}
                    onPressEnter={() => apply({})}
                    onBlur={() => apply({})}
                />
                <Input
                    allowClear placeholder="模型" style={{ width: 160 }} value={filters.model}
                    onChange={(event) => setFilters((prev) => ({ ...prev, model: event.target.value || undefined }))}
                    onPressEnter={() => apply({})}
                    onBlur={() => apply({})}
                />
                <Input
                    allowClear placeholder="关键词" style={{ width: 160 }} value={filters.q}
                    onChange={(event) => setFilters((prev) => ({ ...prev, q: event.target.value || undefined }))}
                    onPressEnter={() => apply({})}
                    onBlur={() => apply({})}
                />
                <Space>
                    <Button type="primary" icon={<ReloadOutlined />} loading={loading} onClick={() => apply({})}>查询</Button>
                    <Button onClick={reset}>重置</Button>
                </Space>
            </div>

            {activeParam && (
                <div style={{ marginBottom: 12 }}>
                    <Tag closable onClose={() => chooseParam(undefined)} color="blue">参数筛选：{activeParam}</Tag>
                </div>
            )}

            {result?.truncated && (
                <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message="统计结果不完整"
                    description={
                        <>本次只扫描了最近 {result.scanned} 条匹配日志（上限 {result.maxScan} 条），更早的记录未计入。
                            需要全量统计请到「杂项设置 → 统计扫描上限」调大后刷新。</>
                    }
                />
            )}

            <div className="stat-row" style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", marginBottom: 16 }}>
                <div className="stat-card"><Statistic title="工作流数" value={summary?.workflows ?? 0} /></div>
                <div className="stat-card"><Statistic title="运行次数" value={summary?.total ?? 0} /></div>
                <div className="stat-card">
                    <Statistic title="成功率" value={summary?.successRate ?? 0} suffix="%" valueStyle={{ color: "#4ade80" }} />
                </div>
                <div className="stat-card">
                    <Statistic title="平均时长" value={formatDuration(summary?.avgMs)} />
                </div>
            </div>

            {routing?.data && routing.data.routed > 0 ? (
                <Card
                    size="small"
                    title="选路方式（全能模型的索引质量）"
                    style={{ marginBottom: 16 }}
                    extra={
                        <Space size={8} wrap>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                有路由信息 {routing.data.routed} 条
                            </Typography.Text>
                            <Tag color={(routing.data.fallbackRate ?? 0) >= 60 ? "red" : (routing.data.fallbackRate ?? 0) >= 30 ? "gold" : "green"}>
                                走场景默认 {routing.data.fallbackRate ?? 0}%
                            </Tag>
                        </Space>
                    }
                >
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        <Space size={8} wrap>
                            {routing.data.modes.map((mode) => (
                                <Tag
                                    key={mode.mode}
                                    color={mode.mode === "default" ? "gold" : mode.mode === "soft" ? "blue" : mode.mode === "rule" ? "geekblue" : "green"}
                                >
                                    {mode.label} {mode.total}（{mode.share}%）
                                </Tag>
                            ))}
                        </Space>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            「走场景默认」越低越好：它表示提示词没命中任何触发词，直接落回了场景默认工作流。要压低它，去「模型 → 全能模型 → 索引体检」补触发词或写路由规则。
                            注：弱命中与规则判定是 2026-11-25 才有的方式，更早的日志只会落在字面命中或场景默认。
                        </Typography.Text>
                        <PrefTable<RoutingModelRow>
                            size="small"
                            tableKey="routing-by-model"
                            rowKey="model"
                            dataSource={modelRows}
                            pagination={false}
                            scroll={{ y: 200 }}
                            onChange={(_pagination, _filters, sorter) => setModelSort(sortStateFrom(sorter, DEFAULT_MODEL_SORT))}
                            columns={[
                                { title: "模型", dataIndex: "model", width: 260, ...sortableColumn("model", modelSort), render: (value: string) => <Tooltip title={value}><span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{value}</span></Tooltip> },
                                { title: "路由次数", dataIndex: "total", width: 100, align: "right" as const, ...sortableColumn("total", modelSort) },
                                { title: "走默认", dataIndex: "fallback", width: 90, align: "right" as const, ...sortableColumn("fallback", modelSort) },
                                {
                                    title: "默认占比", dataIndex: "fallbackRate", width: 100, align: "right" as const, ...sortableColumn("fallbackRate", modelSort),
                                    render: (value: number | null) => value === null ? "—" : <span style={{ color: value >= 60 ? "#f87171" : value >= 30 ? "#fbbf24" : "#4ade80" }}>{value}%</span>,
                                },
                                { title: "平均耗时", dataIndex: "avgMs", width: 110, align: "right" as const, ...sortableColumn("avgMs", modelSort), render: (value: number | null) => formatDuration(value) },
                            ]}
                        />
                    </Space>
                </Card>
            ) : null}

            <PrefTable<WorkflowStat>
                tableKey="workflow-stats"
                rowKey="workflow"
                loading={loading}
                columns={columns}
                dataSource={rows}
                onChange={(_pagination, _filters, sorter) => setSort(sortStateFrom(sorter, DEFAULT_SORT))}
                pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (total) => `共 ${total} 个工作流` }}
                locale={{ emptyText: <Empty description="没有符合条件的生成记录" /> }}
            />
        </div>
    );
}
