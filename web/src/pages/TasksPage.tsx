import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    Alert, App as AntApp, Button, DatePicker, Dropdown, Empty, Grid, Input, Modal, Popconfirm, Progress,
    Segmented, Select, Space, Tag, Tooltip, Typography,
} from "antd";
import { DownloadOutlined, EllipsisOutlined, FilterOutlined, LinkOutlined, ReloadOutlined } from "@ant-design/icons";
import { useSearchParams } from "react-router-dom";
import dayjs from "dayjs";
import "./tasks-page.css";
import { api, type LogSummary, type RunDetail, type RunSummary } from "../api";
import { PrefTable } from "../components/PrefTable";
import { CanvasBatchJournal } from "../components/CanvasBatchJournal";
import { RunDetailDrawer } from "../components/RunDetailDrawer";
import { OutputPreview } from "../components/RunMediaPreview";
import { useRunResource } from "../hooks/use-run-resource";
import { useNow } from "../hooks/use-now";
import { formatDuration, formatElapsed } from "../lib/format-duration";
import { diagnosticText } from "../lib/run-diagnostics";
import { formatLocalTime } from "../lib/local-time";
import { canClearRunLogs, RUN_STATUS_OPTIONS, observedRunStatus, runStatusLabel, runTitle, shortName, telaPresetLabel, type TelaPresetName } from "../lib/run-history";
import { sortableColumn, sortRows, sortStateFrom, type SortState } from "../lib/table-sort";

import {
    DEFAULT_TASK_SORT, readTaskList, TASK_PAGE_SIZES, taskListKey, taskListPath, taskRowParams, type TaskDetailTab, type TaskFilters, type TaskListView,
} from "../lib/task-history-location";

export function TasksPage() {
    const { message } = AntApp.useApp();
    const viewport = Grid.useBreakpoint();
    const compact = viewport.md === false;
    const standard = !compact && viewport.xl === false;
    const [params, setParams] = useSearchParams();
    const listKey = taskListKey(params);
    const view = useMemo(() => readTaskList(new URLSearchParams(listKey)), [listKey]);
    const { filters, page, size, sort } = view;
    const [keyword, setKeyword] = useState(filters.q ?? "");
    useEffect(() => setKeyword(filters.q ?? ""), [filters.q]);
    const shareUrl = new URL(taskListPath(view), window.location.origin).href;
    const [manualLink, setManualLink] = useState("");
    const [selected, setSelected] = useState<string[]>([]);
    const [filtersOpen, setFiltersOpen] = useState(false);
    const [auto, setAuto] = useState(true);
    const [revision, setRevision] = useState(0);
    const [summaryOpen, setSummaryOpen] = useState(false);
    const [summarySort, setSummarySort] = useState<SortState>(null);
    const [telaPresets, setTelaPresets] = useState<Map<string, TelaPresetName>>(new Map());
    const [exporting, setExporting] = useState(false);
    const [pendingAction, setPendingAction] = useState<string | null>(null);
    const actionLock = useRef(false);
    const exportController = useRef<AbortController | null>(null);
    useEffect(() => () => exportController.current?.abort(), []);

    const query = useMemo(() => ({ ...filters, sort: sort?.key, order: sort?.order === "ascend" ? "asc" : "desc" }), [filters, sort]);
    const fetchPage = useCallback((signal: AbortSignal) => api.runs({ ...query, offset: (page - 1) * size, limit: size }, signal), [query, page, size]);
    const list = useRunResource(fetchPage, { auto, revision });
    const summary = useRunResource(api.runsSummary, { enabled: filtersOpen || summaryOpen, auto: auto && summaryOpen, revision });
    const counts=useRunResource(api.runtimeRunCounts,{auto,revision,intervalMs:10000});
    const engines=useRunResource(api.localEngines,{auto,revision,intervalMs:15000});
    const rows = list.data?.data ?? [];
    const total = list.data?.total ?? 0;
    // 只有列表里存在进行中的任务时才走时钟，静止的列表不产生每秒渲染。
    const ticking = rows.some((row) => row.status === "running" || row.status === "queued");
    const now = useNow(ticking);
    const selectedRows = rows.filter((row) => selected.includes(row.id));
    const advancedFilterCount = Number(Boolean(filters.model)) + Number(Boolean(filters.platform)) + Number(Boolean(filters.from || filters.to));
    const removable = selectedRows.length > 0 && selectedRows.every(canClearRunLogs);
    const summaryGroups = summary.data?.data;
    const groups = useMemo(() => sortRows(summaryGroups ?? [], summarySort, (row, key) => row[key as keyof LogSummary]), [summaryGroups, summarySort]);

    const updateView = useCallback((next: TaskListView, replace = false) => {
        // Keep a specific run/log open when normalizing an out-of-range shared page.
        const nextParams = taskRowParams(next, params.get("run"), params);
        if (nextParams.toString() !== params.toString()) setParams(nextParams, { replace });
    }, [params, setParams]);

    useEffect(() => { setSelected([]); setManualLink(""); }, [view]);
    useEffect(() => {
        if (!list.data) return;
        const lastPage = Math.max(1, Math.ceil(list.data.total / size));
        if (page > lastPage) updateView({ ...view, page: lastPage }, true);
    }, [list.data, page, size, updateView, view]);

    useEffect(() => {
        let live = true;
        api.telaWorkflows().then((res) => {
            if (live) setTelaPresets(new Map(res.data.map((preset) => [preset.id, { title: preset.title, sourceWorkflow: preset.sourceWorkflow }])));
        }).catch(() => { /* engines without tela presets keep the empty map and show raw ids */ });
        return () => { live = false; };
    }, [revision]);

    function applyFilter(patch: TaskFilters) {
        updateView({ ...view, filters: { ...filters, ...patch }, page: 1 });
    }
    function open(id: string | null, tab?: TaskDetailTab) {
        setParams(taskRowParams(view, id, params, tab), { replace: !id });
    }
    async function copyListLink() {
        try {
            await navigator.clipboard.writeText(shareUrl);
            setManualLink(""); message.success("列表链接已复制");
        } catch { setManualLink(shareUrl); }
    }
    const refresh = () => setRevision((n) => n + 1);
    async function action(row: RunSummary, mode: "cancel" | "reclaim") {
        if (actionLock.current || !row.taskId || (mode === "cancel" ? !row.canCancel : !row.canReclaim)) return;
        actionLock.current = true; setPendingAction(row.id);
        try {
            if (mode === "cancel") {
                const result = await api.cancelTask(row.taskId);
                message.info(result.remoteCancellation?.message || `任务当前状态：${runStatusLabel(result.status)}`);
            } else {
                const result = await api.reclaimTask(row.taskId);
                message.info(result.reclaim.status === "running" ? (row.lifecyclePhase === "archive_failed" ? "正在取回原成片，不重新生成" : "已接回原任务，正在核对执行结果") : `无需接回，当前状态：${runStatusLabel(result.status)}`);
            }
        } catch (error) { message.error((error as Error).message); }
        finally { actionLock.current = false; setPendingAction(null); refresh(); }
    }
    async function clearLogs() {
        if (!removable || actionLock.current) return;
        actionLock.current = true; setPendingAction("delete");
        try {
            const result = await api.removeRunLogs(selectedRows.map((row) => row.id));
            message.success(`已删除 ${result.removed} 条生成日志`);
            setSelected([]); refresh();
        } catch (error) { message.error((error as Error).message); }
        finally { actionLock.current = false; setPendingAction(null); }
    }

    // Export complete run details, not the truncated text/three previews in list rows.
    async function exportRuns(all: boolean) {
        if (exportController.current) return;
        const controller = new AbortController();
        exportController.current = controller;
        setExporting(true);
        try {
            const ids = new Set<string>();
            if (all) {
                for (let offset = 0; offset < total; offset += 500) {
                    const value = await api.runs({ ...query, limit: 500, offset }, controller.signal);
                    value.data.forEach((row) => ids.add(row.id));
                    if (value.data.length < 500) break;
                }
            } else (selectedRows.length ? selectedRows : rows).forEach((row) => ids.add(row.id));
            const details: RunDetail[] = [];
            const keys = [...ids];
            for (let i = 0; i < keys.length; i += 4) {
                details.push(...await Promise.all(keys.slice(i, i + 4).map((id) => api.runDetail(id, controller.signal))));
            }
            const url = URL.createObjectURL(new Blob([JSON.stringify(details, null, 2)], { type: "application/json" }));
            const a = document.createElement("a");
            a.href = url; a.download = `task-history-${dayjs().format("YYYYMMDD-HHmmss")}.json`; a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) {
            if (!controller.signal.aborted) message.error((error as Error).message);
        } finally {
            if (!controller.signal.aborted) setExporting(false);
            controller.abort(); exportController.current = null;
        }
    }

    return <div className="engine-page run-history">
        <div className="page-header tasks-page-header">
            <div className="task-page-title">
                <Typography.Title level={4} style={{ margin: 0 }}>任务</Typography.Title>
                <Typography.Text type="secondary">{list.data ? `${total} 次执行` : "队列与生成记录"}</Typography.Text>
            </div>
            <Space size={8}>
                <Button icon={<ReloadOutlined />} onClick={refresh} loading={list.loading}>刷新</Button>
                <Dropdown trigger={["click"]} menu={{ items: [
                    { key: "auto", label: auto ? "暂停自动刷新" : "开启自动刷新" },
                    { key: "summary", label: "工作流汇总" },
                    { key: "share", icon: <LinkOutlined />, label: "复制列表链接" },
                    { key: "page", icon: <DownloadOutlined />, label: selectedRows.length ? `导出选中 ${selectedRows.length} 条` : "导出本页", disabled: !rows.length || exporting },
                    { key: "all", label: `导出全部筛选结果（${total} 条）`, disabled: !rows.length || exporting },
                ], onClick: ({ key }) => {
                    if (key === "auto") setAuto(value => !value);
                    else if (key === "summary") setSummaryOpen(true);
                    else if (key === "share") void copyListLink();
                    else void exportRuns(key === "all");
                } }}>
                    <Button icon={<EllipsisOutlined />} aria-label="更多任务操作" title="更多任务操作" />
                </Dropdown>
            </Space>
        </div>
        {counts.data && <section className="task-overview" aria-label="全局执行任务汇总">
            <div className="task-overview-heading"><span>实时任务概况 · 点击筛选</span><span className="task-overview-meta">{counts.error ? "统计刷新失败" : auto ? "自动刷新" : "已暂停刷新"}</span></div>
            <div className="task-overview-grid">
                {([
                    ["running","运行中","running","processing"],
                    ["queued","排队中","queued","blue"],
                    ["reconciling","待核对原任务","reconciling","warning"],
                    ["archiveFailed","归档待恢复","archive_failed","warning"],
                    ["failed","执行失败","execution_failed","red"],
                ] as const).map(([key,label,status,tone])=><button type="button" key={key} className="task-count-card" data-tone={tone} aria-pressed={filters.status===status}
                    onClick={()=>applyFilter({status:filters.status===status?undefined:status})}>
                    <span><i/>{label}</span><strong>{counts.data![key]}</strong>
                </button>)}
            </div>
            {engines.data && <div className="task-engine-strip"><span>引擎</span>
                {engines.data.data.map(engine=><Tag key={engine.driver} color={engine.phase==="online"?"green":engine.phase==="starting"?"processing":"default"}>
                    {engine.driver==="tela"?"Tela":"ComfyUI"} · {({online:"在线",starting:"启动中",stopping:"退出中",offline:"离线",disabled:"未配置",unreachable:"连接异常",failed:"失败"} as const)[engine.phase]}
                    {engine.resourceHandoff?.waiting ? ` · 等待交接 ${engine.resourceHandoff.waiting}` : ""}
                </Tag>)}
                {engines.error && <Typography.Text type="secondary">引擎状态刷新失败</Typography.Text>}
            </div>}
        </section>}
        {manualLink === shareUrl && <label className="tasks-page-share-link">请手动复制列表链接
            <Input readOnly value={shareUrl} onFocus={e => e.target.select()} /></label>}
        <CanvasBatchJournal auto={auto} revision={revision} open={open} />
        <div className="toolbar-card run-filters">
            <div className="run-status-filters"><Segmented aria-label="按任务状态筛选" value={filters.status ?? ""} options={RUN_STATUS_OPTIONS.filter(o=>!["queued","running","reconciling","archive_failed","execution_failed"].includes(o.value)||!counts.data||filters.status===o.value)}
                onChange={(value) => applyFilter({ status: value || undefined })} /></div>
            <div className="tasks-page-filter-fields">
                <Input.Search aria-label="搜索任务" allowClear value={keyword} className="tasks-page-search" placeholder="任务 ID / 模型 / 提示词 / 错误" onChange={(e) => setKeyword(e.target.value)}
                    onSearch={(q) => { setKeyword(q.trim()); applyFilter({ q: q.trim() || undefined }); }} />
                <Button icon={<FilterOutlined />} aria-expanded={filtersOpen} aria-controls="task-advanced-filters" onClick={() => setFiltersOpen(open => !open)}>
                    筛选{advancedFilterCount ? ` · ${advancedFilterCount}` : ""}
                </Button>
                {Object.values(filters).some(Boolean) && <Button size="small" type="link" onClick={() => { setKeyword(""); updateView({ ...view, filters: {}, page: 1 }); }}>清除筛选</Button>}
            </div>
            <div className="tasks-page-advanced" id="task-advanced-filters" hidden={!filtersOpen}>
                <Select allowClear showSearch aria-label="筛选工作流或模型" className="tasks-page-model" placeholder="工作流 / 模型" value={filters.model}
                    onChange={(model) => applyFilter({ model })} options={groups.map(({ workflow }) => ({ value: workflow, label: telaPresetLabel(telaPresets, workflow) }))} />
                <Select allowClear aria-label="筛选平台" className="tasks-page-platform" placeholder="平台" value={filters.platform}
                    onChange={(platform) => applyFilter({ platform })} options={summary.data?.platforms.map((value) => ({ value, label: value }))} />
                <DatePicker.RangePicker allowClear showTime className="tasks-page-date"
                    value={filters.from && filters.to ? [dayjs(filters.from), dayjs(filters.to)] : null}
                    onChange={(range) => applyFilter({ from: range?.[0]?.toISOString(), to: range?.[1]?.toISOString() })} />
            </div>
        </div>
        {list.error && <Alert type={list.data ? "warning" : "error"} showIcon message={list.data ? "刷新失败，仍显示上次读取的任务" : "读取任务失败"} description={list.error} action={<Button size="small" onClick={refresh}>重试</Button>} />}
        {selectedRows.length > 0 && <Space>
            <Typography.Text type="secondary">已选 {selectedRows.length} 项</Typography.Text>
            <Tooltip title={removable ? undefined : "仅可删除已结束任务附带的生成日志"}>
                <Popconfirm title="删除选中任务关联的生成日志？" description="生成日志不可恢复。执行任务和产物文件保留；仅有日志的历史记录将移出列表。"
                    okText="删除日志" cancelText="取消" okButtonProps={{ danger: true }} disabled={!removable || Boolean(pendingAction)} onConfirm={clearLogs}>
                    <Button danger size="small" disabled={!removable || Boolean(pendingAction)}>删除生成日志</Button>
                </Popconfirm>
            </Tooltip>
        </Space>}
        <PrefTable<RunSummary> tableKey={compact ? "run-history-compact" : standard ? "run-history-standard-v2" : "run-history-v2"} size="small" rowKey="id" loading={list.loading} dataSource={rows}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={list.error ? "暂时无法显示任务" : "没有匹配的任务记录"} /> }}
            rowClassName={row=>["archiving","archive_failed","reconciling"].includes(row.lifecyclePhase??"")?"task-row-attention":row.status==="failed"?"task-row-failed":row.status==="running"?"task-row-running":""}
            rowSelection={{ selectedRowKeys: selectedRows.map((row) => row.id), onChange: (keys) => setSelected(keys.map(String)) }}
            pagination={{ current: page, pageSize: size, total, showSizeChanger: true, pageSizeOptions: TASK_PAGE_SIZES, showTotal: (n) => `共 ${n} 次执行`,
                onChange: (n, perPage) => updateView({ ...view, page: perPage === size ? n : 1, size: perPage }) }}
            onChange={(_p, _f, sorter, extra) => { if (extra.action === "sort") updateView({ ...view, sort: sortStateFrom(sorter, DEFAULT_TASK_SORT) ?? DEFAULT_TASK_SORT, page: 1 }); }}
            columns={([
                { title: "任务 / 工作流", width: compact ? 145 : 240, ...sortableColumn("model", sort), render: (_, row) => {
                    const { name, source, raw, model } = runTitle(row, telaPresets); const id = row.taskId || row.runtimeTaskId || row.logId || row.id;
                    return <div className="run-name"><a href={`?${taskRowParams(view, row.id, params).toString()}`} title={[name, source, model && `模型：${model}`, raw].filter(Boolean).join("\n")} onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                        event.preventDefault(); open(row.id);
                    }}>{shortName(name)}</a>
                        {model && model !== name && <Typography.Text type="secondary" ellipsis={{ tooltip: `模型：${model}` }}>模型：{shortName(model)}</Typography.Text>}
                        {source && <Typography.Text type="secondary" ellipsis={{ tooltip: [source, raw].filter(Boolean).join("\n") }}>子流：{shortName(source)}</Typography.Text>}
                        {!source && row.kind === "tela:video" && !row.executionRoute && !row.workflow && <Typography.Text type="secondary">子流未记录</Typography.Text>}
                        {row.prompt && <Typography.Text className="task-prompt-snippet" type="secondary" ellipsis={{tooltip:diagnosticText(row.prompt)}}>{diagnosticText(row.prompt)}</Typography.Text>}
                        <Typography.Text type="secondary" copyable={{ text: id }} title={id}>{id.slice(0, 12)}</Typography.Text>
                        <Typography.Text className="tasks-page-compact-time" type="secondary">{formatLocalTime(row.createdAt)}</Typography.Text>
                        {(compact || standard) && row.error && <button className="task-error-cell task-inline-error" data-warning={["archive_failed","reconciling","archiving"].includes(row.lifecyclePhase??"")} title={diagnosticText(row.error)} onClick={()=>open(row.id,"events")}><span>{diagnosticText(row.error)}</span></button>}
                        {compact && row.outputCount > 0 && <div className="task-inline-output">
                            <Button size="small" type="link" onClick={() => open(row.id, "content")}>查看产物（{row.outputCount}）</Button>
                        </div>}</div>;
                } },
                { title: "状态 / 进度", width: compact ? 90 : 125, ...sortableColumn("status", sort), render: (_, row) => <div className="task-status-cell">
                    <Tooltip title={row.error ? diagnosticText(row.error) : undefined}><Tag color={observedRunStatus(row).color}>
                        {observedRunStatus(row).label}</Tag></Tooltip>
                    {(row.status === "running" || row.status === "queued") && row.progress != null &&
                        <Progress size="small" percent={Math.round(row.progress * 100)} status={row.error ? "normal" : "active"} />}
                </div> },
                { title: "提交时间", width: 154, ...sortableColumn("createdAt", sort), render: (_, row) => formatLocalTime(row.createdAt) },
                { title: "平台", width: 82, dataIndex: "platform", ...sortableColumn("platform", sort), render: (value: string | null) => value || "—" },
                { key: "text", title: "异常信息", width: 188, render: (_, row) => row.error
                    ? <button className="task-error-cell" data-warning={["archive_failed","reconciling","archiving"].includes(row.lifecyclePhase??"")} title={diagnosticText(row.error)} onClick={()=>open(row.id,"events")}><span>{diagnosticText(row.error)}</span><small>查看执行记录 ›</small></button>
                    : <Typography.Text type="secondary">—</Typography.Text> },
                { key: "outputs", title: "产物", width: 110, render: (_, row) => <Space size={4} wrap>
                    {row.previewOutputs.map((output, index) => <OutputPreview key={output.url} output={output} index={index} />)}
                    {row.outputCount > row.previewOutputs.length && <Button type="link" size="small" onClick={() => open(row.id, "content")}>+{row.outputCount - row.previewOutputs.length}</Button>}
                    {!row.outputCount && "—"}
                </Space> },
                { title: "耗时", width: 74, ...sortableColumn("durationMs", sort), render: (_, row) => row.status === "running" || row.status === "queued"
                    ? formatElapsed(now - new Date(row.createdAt).getTime())
                    : formatDuration(row.durationMs) },
                { key: "actions", title: "操作", width: compact ? 94 : 135, fixed: compact ? undefined : "right", render: (_, row) => <Space size={2} wrap>
                    <Button size="small" type="link" onClick={() => open(row.id)}>详情</Button>
                    {row.canCancel && row.taskId && <Popconfirm title="取消这次执行？" description={shortName(runTitle(row, telaPresets).name)} onConfirm={() => action(row, "cancel")} okText="取消执行" cancelText="保留">
                        <Button size="small" disabled={Boolean(pendingAction)} loading={pendingAction === row.id}>取消</Button></Popconfirm>}
                    {row.canReclaim && row.taskId && <Tooltip title={row.lifecyclePhase === "archive_failed" ? "只从原任务取回已生成的成片" : "找回原执行，不重新提交"}>
                        <Button size="small" disabled={Boolean(pendingAction)} loading={pendingAction === row.id} onClick={() => void action(row, "reclaim")}>{row.lifecyclePhase === "archive_failed" ? "取回成片" : "接回原任务"}</Button></Tooltip>}
                </Space> },
            ] satisfies NonNullable<import("antd").TableProps<RunSummary>["columns"]>).filter(({ key }) => compact
                ? key === "model" || key === "status" || key === "actions"
                : !standard || (key !== "text" && key !== "durationMs" && key !== "platform"))} />
        <Modal open={summaryOpen} onCancel={() => setSummaryOpen(false)} footer={null} title="工作流汇总" width={740}>
            {summary.error && <Alert type="error" showIcon message={summary.error} action={<Button size="small" onClick={refresh}>重试</Button>} />}
            <PrefTable<LogSummary> tableKey="run-workflow-summary" size="small" rowKey="workflow" dataSource={groups} loading={summary.loading}
                pagination={{ pageSize: 10, hideOnSinglePage: true }} onChange={(_p, _f, sorter) => setSummarySort(sortStateFrom(sorter, null))}
                columns={[
                    { title: "工作流", dataIndex: "workflow", width: 205, ...sortableColumn("workflow", summarySort), render: (workflow: string) =>
                        <Button size="small" type="link" onClick={() => { applyFilter({ model: workflow }); setSummaryOpen(false); }}>{shortName(telaPresetLabel(telaPresets, workflow))}</Button> },
                    ...([{ key: "total", label: "全部" }, { key: "running", label: "进行中" }, { key: "succeeded", label: "成功" }, { key: "failed", label: "失败" }]
                        .map(({ key, label }) => ({ title: label, dataIndex: key, width: 75, ...sortableColumn(key, summarySort) }))),
                    { title: "最近一次", width: 180, ...sortableColumn("lastAt", summarySort), render: (_, row) => <Tooltip title={runStatusLabel(row.lastStatus)}>{formatLocalTime(row.lastAt)}</Tooltip> },
                ]} />
        </Modal>
        <RunDetailDrawer id={params.get("run")} auto={auto} revision={revision} telaPresets={telaPresets} close={() => open(null)}
            pendingAction={pendingAction} onAction={action} navigateRun={id=>open(id)}
            previousId={rows[rows.findIndex(row=>row.id===params.get("run"))-1]?.id}
            nextId={rows.findIndex(row=>row.id===params.get("run"))>=0 ? rows[rows.findIndex(row=>row.id===params.get("run"))+1]?.id : undefined}/>
    </div>;
}
