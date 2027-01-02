import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OperationProgress, type OperationEvent } from "../components/OperationProgress";
import { PrefTable } from "../components/PrefTable";
import { Alert, App as AntApp, Button, Checkbox, Descriptions, Dropdown, Empty, Grid, Input, Modal, Pagination, Popconfirm, Segmented, Select, Space, Spin, Tabs, Tag, Tooltip, Typography, Upload } from "antd";
import { CheckOutlined, CloseOutlined, CopyOutlined, DeleteOutlined, DownloadOutlined, ImportOutlined, MoreOutlined, ReloadOutlined, UploadOutlined } from "@ant-design/icons";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { api, type WorkflowSummary, type EngineModel, type TelaPreset } from "../api";
import { sortRows, sortStateFrom, sortableColumn } from "../lib/table-sort";
import {
    filterWorkflowLibrary, librarySortValues, selectedEntries, sourceCapability, telaPresetAvailability, telaSourceLabel,
    workflowLibraryTotals, type LibraryCapability, type LibraryEngine, type LibraryEntry, type SourceListState,
} from "../lib/workflow-library";
import { readLibraryView, withLibraryReturn } from "../lib/workflow-library-location";
import { workflowDetailPath } from "../lib/execution-route-location";
import { useImeSearch } from "../hooks/use-ime-search";
import { WorkflowSyncPanel } from "./SyncPage";
import { LocalWorkflowPicker } from "./library-sections/LocalWorkflowPicker";
import { TelaPresetDetailModal } from "./library-sections/TelaPresetDetail";
import { TelaPresetCreate } from "./library-sections/TelaPresetCreate";
import { TelaPresetEditorModal } from "./library-sections/TelaPresetEditor";
import { localWorkflowKey, type LocalWorkflowFile } from "../lib/local-workflow-files";
import "./library-sections/local-workflow-picker.css";

const CAPS: Array<{ value: LibraryCapability; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图像" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "text", label: "文本" },
    { value: "workflow", label: "其他" },
];
const CAP_META: Record<string, { color: string; label: string }> = {
    image: { color: "blue", label: "图像" },
    video: { color: "purple", label: "视频" },
    audio: { color: "gold", label: "音频" },
    text: { color: "green", label: "文本" },
    workflow: { color: "default", label: "其他" },
};

const ENGINES: Array<{ value: LibraryEngine; label: string }> = [
    { value: "all", label: "全部引擎" },
    { value: "comfyui", label: "ComfyUI" },
    { value: "tela", label: "Tela" },
];
const PAGE_SIZE = 20;
const workflowUrl = workflowDetailPath;
const telaTryUrl = (id: string) => `/try?model=${encodeURIComponent(id)}`;

export function LibraryPage() {
    const { message, modal } = AntApp.useApp();
    const screens = Grid.useBreakpoint();
    const compact = !screens.lg;
    const [searchParams, setSearchParams] = useSearchParams();
    const navigate = useNavigate();
    const libraryLink = (path: string) => withLibraryReturn(path, searchParams);
    const activeTab = searchParams.get("tab") === "sync" ? "sync" : "workflows";
    const showingWorkflows = activeTab === "workflows";
    const [hasOpenedWorkflows, setHasOpenedWorkflows] = useState(showingWorkflows);

    const selectTab = (key: string) => {
        setSearchParams((current) => {
            const next = new URLSearchParams(current);
            if (key === "sync") { next.set("tab", "sync"); next.delete("preset"); }
            else next.delete("tab");
            return next;
        });
    };

    const [rows, setRows] = useState<WorkflowSummary[]>([]);
    const [models, setModels] = useState<EngineModel[]>([]);
    const [tela, setTela] = useState<{ data: TelaPreset[]; enabled: boolean }>({ data: [], enabled: false });
    const [loading, setLoading] = useState(false);
    const [sourceState, setSourceState] = useState<SourceListState>("pending");
    const [presetState, setPresetState] = useState<SourceListState>("pending");
    const [editingPresetId, setEditingPresetId] = useState<string>();
    const presetDetailId = searchParams.get("preset") ?? undefined;
    const presetEditorOpen = !!presetDetailId && editingPresetId === presetDetailId;
    const setPresetDetailId = (id?: string) => {
        setEditingPresetId(undefined);
        setSearchParams(current => {
            const next = new URLSearchParams(current);
            if (id) next.set("preset", id);
            else next.delete("preset");
            return next;
        }, { replace: !id });
    };
    useEffect(() => setEditingPresetId(undefined), [presetDetailId]);
    const [originalDetailName, setOriginalDetailName] = useState<string>();
    const latestLoad = useRef(0);
    const { keyword, sort, capability: cap, engine, page } = readLibraryView(searchParams);
    const setQueryFilter = (key: "q" | "engine" | "cap" | "sort" | "page", value: string) => {
        setSearchParams(current => {
            const next = new URLSearchParams(current);
            if (value) next.set(key, value);
            else next.delete(key);
            if (key !== "page") next.delete("page");
            return next;
        }, { replace: true });
    };
    const searchInput = useImeSearch(keyword, value => setQueryFilter("q", value));
    const setPage = (value: number) => setQueryFilter("page", value === 1 ? "" : String(value));
    const [selected, setSelected] = useState<string[]>([]);
    const [runCounts, setRunCounts] = useState<Map<string, number>>(new Map());
    const [importOpen, setImportOpen] = useState(false);
    const [importTab,setImportTab] = useState("json");
    const [uploadName, setUploadName] = useState("");
    const [copySource, setCopySource] = useState<WorkflowSummary | TelaPreset>();
    const [copyName, setCopyName] = useState("");
    const [copyTitle, setCopyTitle] = useState("");
    const [copying, setCopying] = useState(false);

    const [localFiles, setLocalFiles] = useState<LocalWorkflowFile[]>([]);
    const [localLoading, setLocalLoading] = useState(false);
    const [localError, setLocalError] = useState<string>();
    const localRequest = useRef(0);
    const [importingLocalKey, setImportingLocalKey] = useState<string>();
    const [operation, setOperation] = useState<{
        open: boolean;
        title: string;
        subtitle: string;
        status: "running" | "success" | "error";
        events: OperationEvent[];
        percent?: number;
        elapsedMs: number;
    } | null>(null);

    const runOperation = async (title: string, subtitle: string, jobs: Array<{ label: string; run: () => Promise<unknown> }>, onDone?: (failed: number) => void) => {
        const start = Date.now();
        let events: OperationEvent[] = [{ label: "开始", message: subtitle, at: start }];
        setOperation({ open: true, title, subtitle, status: "running", events, percent: 0, elapsedMs: 0 });
        let done = 0;
        let failed = 0;
        await Promise.all(jobs.map(async (job) => {
            try {
                await job.run();
                events = [...events, { label: job.label, message: "完成", at: Date.now(), tone: "success" }];
            } catch (error) {
                failed += 1;
                events = [...events, { label: job.label, message: error instanceof Error ? error.message : String(error), at: Date.now(), tone: "error" }];
            } finally {
                done += 1;
                setOperation((current) => current ? { ...current, percent: Math.round((done / jobs.length) * 100), events, elapsedMs: Date.now() - start } : current);
            }
        }));
        setOperation((current) => current ? {
            ...current,
            status: failed ? "error" : "success",
            percent: 100,
            events: [...events, { label: "结束", message: `成功 ${jobs.length - failed}/${jobs.length}`, at: Date.now(), tone: failed ? "error" : "success" }],
        } : current);
        onDone?.(failed);
    };

    useEffect(() => {
        if (!showingWorkflows || !selected.length) return;
        document.body.classList.add("has-bulk-bar");
        return () => document.body.classList.remove("has-bulk-bar");
    }, [showingWorkflows, selected.length]);

    const load = useCallback(() => {
        const requested = ++latestLoad.current;
        const current = () => requested === latestLoad.current;
        setLoading(true);
        setSourceState("pending");
        setPresetState("pending");
        setSelected([]);
        const loadSources = api.workflows().then(result => {
            if (!current()) return;
            setRows(result.data);
            setSourceState("ready");
        }).catch(() => { if (current()) setSourceState("error"); });
        const loadPresets = api.telaWorkflows().then(result => {
            if (!current()) return;
            setTela(result);
            setPresetState("ready");
        }).catch(() => { if (current()) setPresetState("error"); });
        // A failure loading Omni metadata must not block browseable workflows.
        void api.models().then(result => { if (current()) setModels(result.data); }).catch(() => undefined);
        void api.runCounts().then(result => {
            if (current()) setRunCounts(new Map(result.data.map(row => [row.model, row.runs])));
        }).catch(() => undefined);
        void Promise.all([loadSources, loadPresets]).then(() => { if (current()) setLoading(false); });
    }, []);

    useEffect(() => {
        if (showingWorkflows) setHasOpenedWorkflows(true);
    }, [showingWorkflows]);

    useEffect(() => {
        if (hasOpenedWorkflows) load();
    }, [hasOpenedWorkflows, load]);

    const filtered = useMemo(() => filterWorkflowLibrary(rows, tela.data, {
        engine, capability: cap, keyword,
    }), [rows, tela.data, engine, cap, keyword]);
    const sortedRows = useMemo(() => sortRows(filtered, sort, (row, key) => librarySortValues[key]?.(row, runCounts)), [filtered, sort, runCounts]);
    const capCounts = useMemo(() => Object.fromEntries(CAPS.map(({ value }) => [
        value,
        filterWorkflowLibrary(rows, tela.data, { engine, capability: value, keyword }).length,
    ])), [rows, tela.data, engine, keyword]);
    const totals = useMemo(() => workflowLibraryTotals(filtered), [filtered]);
    const presetBySource = useMemo(() => new Map(tela.data.map(preset => [preset.sourceWorkflow, preset])), [tela.data]);
    const sourceByName = useMemo(() => new Map(rows.map(source => [source.name, source])), [rows]);
    const presetDetail = tela.data.find(preset => preset.id === presetDetailId);
    const originalDetail = originalDetailName ? sourceByName.get(originalDetailName) : undefined;
    const picked = selectedEntries(filtered, selected);
    const pickedLabel = (row: LibraryEntry) => row.kind === "source" ? row.source.title || row.source.name : row.preset.title || row.preset.id;
    const currentPage = Math.min(page, Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)));

    useEffect(() => { setSelected([]); }, [keyword, cap, engine]);

    // 工作流 → 挂在哪些 omni 模型下、触发词、是否启用。让用户在工作流库一眼看出
    // 这个流会不会被全能模型路由选中，不必翻 DB。
    const omniIndex = useMemo(() => {
        const index = new Map<string, Array<{ model: string; triggers: string[]; enabled: boolean }>>();
        for (const model of models) {
            const omni = model.omni;
            if (!omni?.enabled) continue;
            for (const cand of omni.candidates ?? []) {
                if (!cand.workflow) continue;
                const list = index.get(cand.workflow) ?? [];
                list.push({ model: model.name, triggers: cand.triggers ?? [], enabled: !!cand.enabled });
                index.set(cand.workflow, list);
            }
        }
        return index;
    }, [models]);
    const originalDetailOmni = originalDetail ? omniIndex.get(originalDetail.name) ?? [] : [];

    const loadLocal = () => {
        const request = ++localRequest.current;
        setLocalLoading(true);
        setLocalError(undefined);
        api.localComfyWorkflows()
            .then(value => { if (request === localRequest.current) setLocalFiles(value.data); })
            .catch((error: unknown) => {
                if (request === localRequest.current) setLocalError(error instanceof Error ? error.message : String(error));
            })
            .finally(() => { if (request === localRequest.current) setLocalLoading(false); });
    };

    const uploadJson = (file: File) => {
        file.text()
            .then((text) => api.upload(uploadName.trim() || file.name, JSON.parse(text) as unknown))
            .then((result) => {
                message.success(`已上传 ${result.name}`);
                setImportOpen(false);
                load();
            })
            .catch((error: Error) => message.error(`上传失败：${error.message}`));
    };

    const uploadPackage = (file: File) => {
        file.text()
            .then((text) => {
                const parsed = JSON.parse(text) as { name?: string; config?: unknown };
                const name = parsed.name || file.name.replace(/\.package\.json$/i, ".json");
                runOperation("导入工作流包", name, [{ label: name, run: () => api.importPackage(name, parsed) }], (failed) => {
                    if (failed) return;
                    message.success(`已导入 ${name}`);
                    setImportOpen(false);
                    load();
                });
            })
            .catch((error: Error) => message.error(`导入失败：${error.message}`));
    };

    const downloadJson = (filename: string, value: unknown) => {
        const blob = new Blob([JSON.stringify(value, null, 2)], { type: "application/json" });
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = filename;
        link.click();
        URL.revokeObjectURL(link.href);
    };

    const stemOf = (name: string) => name.replace(/\.json$/i, "").split("/").pop() || "workflow";

    /** 复制原工作流（图 + 字段配置 + 布局）为 custom/ 下的新副本，方便基于原流改参数。 */
    const openCopy = (source: WorkflowSummary | TelaPreset) => {
        const stem = "id" in source ? source.title : stemOf(source.name);
        setCopySource(source);
        setCopyName(`${stem} 副本`);
        setCopyTitle(`${source.title || stem} 副本`);
    };
    const confirmCopy = async () => {
        if (!copySource || copying) return;
        setCopying(true);
        try {
            if ("id" in copySource) {
                const { preset } = await api.duplicateTelaWorkflow(copySource.id, copyTitle.trim());
                message.success(`已复制为「${preset.title}」`);
            } else {
                const created = await api.duplicateWorkflow(copySource.name, { name: copyName.trim(), title: copyTitle.trim() });
                message.success(`已复制为「${created.title}」（${created.name}）`);
            }
            setCopySource(undefined);
            load();
        } catch (error) {
            message.error(`复制失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setCopying(false);
        }
    };

    /** 默认导出 ComfyUI 能直接 File→Load 的 UI 格式工作流。 */
    const exportOne = (name: string) =>
        api.exportWorkflowUi(name)
            .then((value) => downloadJson(`${stemOf(name)}.json`, value.workflow))
            .catch((error: Error) => message.error(`导出 ComfyUI 工作流失败：${error.message}`));

    /** 数据包：含画布字段配置，用于换机/备份后重新导入。 */
    const exportPackageOne = (name: string) =>
        api.exportPackage(name)
            .then((pkg) => downloadJson(`${stemOf(name)}.package.json`, pkg))
            .catch((error: Error) => message.error(error.message));

    const removeMany = () => {
        if (!picked.length) return;
        runOperation("批量删除工作流", `共 ${picked.length} 个`, picked.map((row) => ({
            label: pickedLabel(row),
            run: () => row.kind === "source" ? api.remove(row.source.name) : api.removeTelaWorkflow(row.preset.id),
        })), (failed) => {
            if (failed) message.error(`${failed} 个删除失败`);
            else message.success(`已删除 ${picked.length} 个`);
            setSelected([]);
            load();
        });
    };

    const exportSelected = () => {
        if (!picked.length) return;
        runOperation("批量导出工作流", `共 ${picked.length} 个`, picked.map((row) => ({
            label: pickedLabel(row),
            run: () => row.kind === "source"
                ? api.exportWorkflowUi(row.source.name).then((value) => downloadJson(`${stemOf(row.source.name)}.json`, value.workflow))
                : Promise.resolve(downloadJson(`${stemOf(row.preset.id)}.tela.json`, row.preset)),
        })), (failed) => {
            if (!failed) message.success(`已导出 ${picked.length} 个`);
        });
    };

    const deletePreset = (preset: TelaPreset) => {
        modal.confirm({
            title: `删除「${preset.title}」？`,
            content: "只删除 Tela 预设，保留原工作流。",
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            autoFocusButton: "cancel",
            onOk: async () => {
                try {
                    await api.removeTelaWorkflow(preset.id);
                    setSearchParams(current => {
                        if (current.get("preset") !== preset.id) return current;
                        const next = new URLSearchParams(current);
                        next.delete("preset");
                        return next;
                    }, { replace: true });
                    message.success("Tela 预设已删除");
                    load();
                } catch (error) {
                    message.error((error as Error).message);
                    throw error;
                }
            },
        });
    };

    const sourceLink = (preset: TelaPreset) => {
        if (preset.sourceWorkflow.startsWith("native/tela/")) return <Typography.Text type="secondary">原生 Tela · {preset.family === "magi2" ? "MAGI-2" : "MiniMax H3"}</Typography.Text>;
        if (/^tela-magi2-preset-/.test(preset.id) || preset.family === "magi2") return <Typography.Text type="secondary">MAGI-2 独立 Tela 端点</Typography.Text>;
        const source = sourceByName.get(preset.sourceWorkflow);
        const label = telaSourceLabel(source, sourceState);
        return source
            ? <Link to={libraryLink(workflowUrl(source.name))} title={source.title || source.name}>{label}</Link>
            : <Typography.Text type="secondary">{label}</Typography.Text>;
    };

    const availability = (preset: TelaPreset) =>
        presetState === "error" ? "暂无法核验 Tela 状态" : telaPresetAvailability(preset, tela.enabled);

    const renderIdentity = (row: LibraryEntry) => (
        <div className="workflow-library__identity">
            {row.kind === "source" ? (
                <Link className="workflow-library__name" to={libraryLink(workflowUrl(row.source.name))} title={row.source.title || row.source.name}>
                    {row.source.title || row.source.name}
                </Link>
            ) : (
                <button className="workflow-library__name workflow-library__name-button" type="button"
                    onClick={() => setPresetDetailId(row.preset.id)} title={row.preset.title}>{row.preset.title}</button>
            )}
            {row.kind === "preset" ? <Tag color="geekblue" className="workflow-library__badge">Tela</Tag> : null}
        </div>
    );

    const renderCapability = (row: LibraryEntry) => {
        const meta = CAP_META[row.kind === "preset" ? "video" : sourceCapability(row.source)] ?? CAP_META.workflow;
        return <Tag color={meta.color}>{meta.label}</Tag>;
    };

    const renderOmni = (row: LibraryEntry) => {
        const items = row.kind === "source" ? omniIndex.get(row.source.name) ?? [] : [];
        if (!items.length) return <Typography.Text type="secondary">—</Typography.Text>;
        const allTriggers = items.flatMap(item => item.triggers);
        const tip = <div style={{ maxWidth: 420 }}>{items.map((item, i) => (
            <div key={i} style={{ marginBottom: 6 }}>
                <b>{item.model}</b> · {item.enabled ? <span style={{ color: "#52c41a" }}>启用</span> : <span style={{ color: "#999" }}>禁用</span>}
                <div>{item.triggers.join(" / ") || "（无触发词）"}</div>
            </div>
        ))}</div>;
        return (
            <Tooltip title={tip}>
                <Space size={4} style={{ flexWrap: "nowrap", overflow: "hidden", opacity: items.some(item => item.enabled) ? 1 : 0.5 }}>
                    <Tag bordered={false} style={{ margin: 0, fontSize: 11, maxWidth: 132, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {allTriggers[0] || "无触发词"}
                    </Tag>
                    {allTriggers.length > 1 ? <Typography.Text type="secondary" style={{ fontSize: 11, whiteSpace: "nowrap" }}>+{allTriggers.length - 1}</Typography.Text> : null}
                </Space>
            </Tooltip>
        );
    };

    const renderActions = (row: LibraryEntry) => {
        if (row.kind === "preset") {
            const blocked = availability(row.preset);
            return (
                <Space size={2}>
                    {!blocked ? <Button size="small" type="link" onClick={() => navigate(libraryLink(telaTryUrl(row.preset.id)))}>试用</Button>
                        : <Button className="workflow-library__status" size="small" type="text" onClick={() => setPresetDetailId(row.preset.id)}>{blocked}</Button>}
                    <Dropdown trigger={["click"]} menu={{
                        items: [
                            { key: "copy", label: "复制工作流", icon: <CopyOutlined /> },
                            { key: "detail", label: "预设详情 / 复制 ID" },
                            { type: "divider" },
                            { key: "delete", danger: true, label: "删除 Tela 预设", icon: <DeleteOutlined /> },
                        ],
                        onClick: ({ key }) => key === "copy" ? openCopy(row.preset) : key === "delete" ? deletePreset(row.preset) : setPresetDetailId(row.preset.id),
                    }}>
                        <Button aria-label={`${row.preset.title}的更多操作`} size="small" type="text" icon={<MoreOutlined />} />
                    </Dropdown>
                </Space>
            );
        }

        const { source } = row;
        return (
            <Space size={2}>
                <Button size="small" type="link" onClick={() => navigate(libraryLink(workflowUrl(source.name) + "?tab=run"))}>运行</Button>
                <Dropdown trigger={["click"]} menu={{
                    items: [
                        { key: "copy", label: "复制工作流", icon: <CopyOutlined /> },
                        { key: "info", label: "工作流信息" },
                        { key: "ui", label: "导出工作流 .json", icon: <DownloadOutlined /> },
                        { key: "package", label: "导出数据包（含字段配置）", icon: <DownloadOutlined /> },
                        { type: "divider" },
                        { key: "delete", danger: true, label: "删除原工作流", icon: <DeleteOutlined /> },
                    ],
                    onClick: ({ key }) => {
                        if (key === "copy") return openCopy(source);
                        if (key === "info") return setOriginalDetailName(source.name);
                        if (key === "ui") return void exportOne(source.name);
                        if (key === "package") return void exportPackageOne(source.name);
                        if (key === "delete") modal.confirm({
                            title: `删除 ${source.name}？`,
                            content: presetBySource.has(source.name)
                                ? "会删除原工作流及其字段配置和来源记录。关联的 Tela 预设保留。"
                                : "会同时删掉字段配置与来源记录，不可撤销。",
                            okText: "删除",
                            okButtonProps: { danger: true },
                            cancelText: "取消",
                            autoFocusButton: "cancel",
                            onOk: async () => {
                                try {
                                    await api.remove(source.name);
                                    message.success("已删除");
                                    load();
                                } catch (error) {
                                    message.error((error as Error).message);
                                    throw error;
                                }
                            },
                        });
                    },
                }}>
                    <Button aria-label={`${source.title || source.name}的更多操作`} size="small" type="text" icon={<MoreOutlined />} />
                </Dropdown>
            </Space>
        );
    };

    const workflows = (
        <div className="engine-page workflow-library">
            <div className="list-toolbar workflow-library__filters">
                <div className="workflow-library__capabilities">
                    <Segmented aria-label="工作流类型" value={cap} onChange={value => setQueryFilter("cap", value === "all" ? "" : value)}
                        options={CAPS.map(item => ({
                            value: item.value,
                            label: <span>{item.label}<span className="seg-count">{capCounts[item.value] ?? 0}</span></span>,
                        }))} />
                </div>
                <Select<LibraryEngine> aria-label="执行引擎" className="workflow-library__engine"
                    options={ENGINES} value={engine} onChange={value => setQueryFilter("engine", value === "all" ? "" : value)} />
                <span className="grow" />
                <Input.Search aria-label="搜索工作流" allowClear placeholder="搜索标题、文件名或模型 ID"
                    {...searchInput} />
                <span className="list-toolbar__count" aria-live="polite">
                    {sourceState === "ready" || totals.originals ? `${totals.originals} 个原工作流` : "原工作流待核验"}
                    {" · "}
                    {presetState === "ready" || totals.presets ? `${totals.presets} 个 Tela 工作流` : "Tela 预设待核验"}
                </span>
            </div>

            {sourceState === "error" || presetState === "error" ? (
                <Alert type="warning" showIcon message={`未能刷新${sourceState === "error" ? "原工作流" : ""}${sourceState === "error" && presetState === "error" ? "和" : ""}${presetState === "error" ? "Tela 预设" : ""}，已加载的结果仍可查看。`}
                    action={<Button size="small" onClick={load}>重试</Button>} />
            ) : null}

            {picked.length ? (
                <div className="selection-bulk-bar" role="status">
                    <span className="selection-bulk-bar__count">已选择 <strong>{picked.length}</strong> 个工作流</span>
                    <Space size={6} wrap>
                        <Button size="small" icon={<CheckOutlined />}
                            onClick={() => setSelected(filtered.map(row => row.key))}>全选当前工作流</Button>
                        <Button size="small" icon={<CloseOutlined />} onClick={() => setSelected([])}>取消选择</Button>
                        <Button size="small" icon={<DownloadOutlined />} onClick={exportSelected}>导出</Button>
                        <Popconfirm title={`删除选中的 ${picked.length} 个工作流？`} description="原工作流与 Tela 预设各自独立删除，互不牵连。"
                            okText="删除" cancelText="取消" onConfirm={removeMany}>
                            <Button size="small" danger icon={<DeleteOutlined />}>删除</Button>
                        </Popconfirm>
                    </Space>
                </div>
            ) : null}

            {compact ? (
                <Spin spinning={loading && !sortedRows.length}>
                    <div className="workflow-library__compact-list">
                        {!sortedRows.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配的工作流" /> : null}
                        {sortedRows.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map(row => (
                            <div className="workflow-library__compact-row" key={row.key}>
                                <Checkbox aria-label={`选择 ${row.kind === "source" ? row.source.title || row.source.name : row.preset.title || row.preset.id}`} checked={selected.includes(row.key)}
                                    onChange={event => setSelected(current => event.target.checked ? [...current, row.key] : current.filter(key => key !== row.key))} />
                                <div className="workflow-library__compact-info">
                                    {renderIdentity(row)}
                                    <div className="workflow-library__compact-meta">
                                        {renderCapability(row)}
                                        <span>运行 {runCounts.get(row.kind === "source" ? row.source.name : row.preset.id) ?? 0} 次</span>
                                        {row.kind === "preset" ? sourceLink(row.preset) : renderOmni(row)}
                                    </div>
                                </div>
                                {renderActions(row)}
                            </div>
                        ))}
                        {sortedRows.length > PAGE_SIZE ? <Pagination size="small" current={currentPage} onChange={setPage}
                            pageSize={PAGE_SIZE} total={sortedRows.length} showSizeChanger={false} /> : null}
                    </div>
                </Spin>
            ) : (
                <PrefTable<LibraryEntry> tableKey="librarypage-unified"
                    size="small"
                    rowKey="key"
                    loading={loading && !sortedRows.length}
                    dataSource={sortedRows}
                    onChange={(_pagination, _filters, sorter, extra) => {
                        if (extra.action !== "sort") return;
                        const next = sortStateFrom(sorter, null);
                        setQueryFilter("sort", next ? `${next.key}:${next.order}` : "");
                    }}
                    pagination={{ current: currentPage, onChange: setPage, showSizeChanger: false, pageSize: PAGE_SIZE, hideOnSinglePage: true }}
                    rowSelection={{
                        selectedRowKeys: selected,
                        onChange: keys => setSelected(keys.map(String)),
                    }}
                    columns={[
                        { title: "标题", width: 288, ...sortableColumn("title", sort), render: (_, row) => renderIdentity(row) },
                        {
                            title: "文件名 / 原工作流", width: 200, ellipsis: true, ...sortableColumn("name", sort),
                            render: (_, row) => row.kind === "preset" ? sourceLink(row.preset)
                                : <Typography.Text type="secondary" ellipsis={{ tooltip: row.source.name }} copyable={{ text: row.source.name }}>{row.source.name}</Typography.Text>,
                        },
                        { title: "类型", width: 75, ...sortableColumn("capability", sort), render: (_, row) => renderCapability(row) },
                        { title: "全能触发词", width: 150, render: (_, row) => renderOmni(row) },
                        { title: "运行次数", width: 80, ...sortableColumn("runs", sort), render: (_, row) => runCounts.get(row.kind === "source" ? row.source.name : row.preset.id) ?? 0 },
                        { title: "运行位置", width: 90, ...sortableColumn("runTarget", sort), render: (_, row) => row.kind === "source" ? row.source.config?.runTarget ?? "local" : "Tela" },
                        { title: "操作", key: "actions", width: 148, fixed: "right", render: (_, row) => renderActions(row) },
                    ]}
                />
            )}

            <Modal open={showingWorkflows && !!originalDetail} title="工作流信息" onCancel={() => setOriginalDetailName(undefined)}
                footer={<Button onClick={() => setOriginalDetailName(undefined)}>关闭</Button>}>
                {originalDetail ? (
                    <Descriptions className="workflow-library__detail" size="small" column={1} items={[
                        { key: "title", label: "标题", children: originalDetail.title || originalDetail.name },
                        { key: "file", label: "文件名", children: <Typography.Text copyable>{originalDetail.name}</Typography.Text> },
                        { key: "fields", label: "字段", children: originalDetail.fieldCount === undefined ? "—" : `${originalDetail.fieldCount} 个` },
                        { key: "runTarget", label: "运行位置", children: originalDetail.config?.runTarget ?? "local" },
                        { key: "outputs", label: "输出节点", children: originalDetail.config?.outputNodes?.join(", ") || "叶子" },
                        { key: "omni", label: "全能触发词", children: originalDetailOmni.length ? originalDetailOmni.map((item, index) => (
                            <div key={index}>{item.model} · {item.enabled ? "启用" : "禁用"} · {item.triggers.join(" / ") || "无触发词"}</div>
                        )) : "—" },
                    ]} />
                ) : null}
            </Modal>

            {showingWorkflows && presetDetailId && !presetDetail && <Modal open title="Tela 工作流详情" onCancel={() => setPresetDetailId()}
                footer={<Button onClick={() => setPresetDetailId()}>关闭</Button>}>
                {presetState === "pending" ? <Spin aria-label="读取 Tela 工作流" /> : <Alert showIcon type="warning"
                    message={presetState === "error" ? "无法读取 Tela 工作流目录" : "该 Tela 工作流已不存在或已删除"}
                    description={`原任务记录的预设 ID：${presetDetailId}。不会跳转到其他预设。`}
                    action={presetState === "error" ? <Button onClick={load}>重试</Button> : undefined} />}
            </Modal>}
            {/* Details and editing are mutually exclusive. Two sibling Ant Modals
                with open=true compete for focus, keyboard input and mask stacking. */}
            {showingWorkflows && presetDetail && !presetEditorOpen ? <TelaPresetDetailModal
                open
                preset={presetDetail ?? null}
                sourceLink={presetDetail ? sourceLink(presetDetail) : null}
                availability={presetDetail ? availability(presetDetail) : undefined}
                availabilityHint={presetDetail ? (
                    presetState === "error" ? "刷新工作流库后再试。"
                        : !tela.enabled ? "配置 Tela 服务后可在这里试用。"
                            : presetDetail.family === "magi2" || /^tela-magi2-preset-/.test(presetDetail.id) ? "MAGI-2 预设由独立 Tela 服务提供，可在「编辑参数」调整默认值。"
                        : sourceByName.has(presetDetail.sourceWorkflow) ? "打开原工作流，重新转换并选择 Tela 视频模型。"
                                : sourceState === "ready" ? "重新导入同名原工作流后，再转换并选择 Tela 视频模型。"
                                    : "确认原工作流状态后，再转换并选择 Tela 视频模型。"
                ) : undefined}
                runCount={presetDetail ? runCounts.get(presetDetail.id) ?? 0 : 0}
                onClose={() => setPresetDetailId(undefined)}
                onEdit={() => setEditingPresetId(presetDetail.id)}
                onTry={() => { if (presetDetail) navigate(libraryLink(telaTryUrl(presetDetail.id))); }}
                onDelete={() => { if (presetDetail) deletePreset(presetDetail); }}
            /> : null}

            {showingWorkflows && presetDetail && presetEditorOpen ? <TelaPresetEditorModal
                key={presetDetail.id}
                preset={presetDetail}
                open
                onClose={() => setEditingPresetId(undefined)}
                onSaved={(updated) => {
                    setEditingPresetId(current => current === updated.id ? undefined : current);
                    setTela(current => ({ ...current, data: current.data.map(row => row.id === updated.id ? updated : row) }));
                    message.success("Tela 工作流参数已保存");
                }}
            /> : null}

            <Modal open={showingWorkflows && !!copySource} title={`复制工作流「${copySource?.title || (copySource && "name" in copySource ? copySource.name : "")}」`}
                onCancel={() => { if (!copying) setCopySource(undefined); }} onOk={confirmCopy}
                okText="复制" cancelText="取消" confirmLoading={copying} cancelButtonProps={{ disabled: copying }}>
                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                    {copySource && "name" in copySource && <div>
                        <Typography.Text type="secondary">新文件名（存到 custom/ 下，同名已占用时自动顺延）</Typography.Text>
                        <Input addonAfter=".json" value={copyName} onChange={event => setCopyName(event.target.value)}
                            aria-label="新文件名" placeholder="留空用「原名 副本」" disabled={copying} />
                    </div>}
                    <div>
                        <Typography.Text type="secondary">标题</Typography.Text>
                        <Input value={copyTitle} onChange={event => setCopyTitle(event.target.value)}
                            aria-label="新标题" placeholder="留空用「原标题 副本」" disabled={copying} />
                    </div>
                    <Typography.Text type="secondary">
                        {copySource && "id" in copySource
                            ? "保留 Tela 已保存的 checkpoint、LoRA、尺寸、采样和首尾帧配置，新副本拥有独立模型 ID；不改动原预设或全能触发词。"
                            : "会带上字段配置与节点布局；ComfyUI 来源链接和 RunningHub 云端绑定不跟随副本，模型与全能触发词也不自动改绑。"}
                    </Typography.Text>
                </Space>
            </Modal>

            <Modal open={showingWorkflows && importOpen} onCancel={() => setImportOpen(false)} footer={null} width={760} title="新增 / 导入工作流">
                <Tabs activeKey={importTab} onChange={setImportTab}
                    items={[
                        {key:"tela",label:"新建 Tela",children:importOpen ? <TelaPresetCreate onCreated={preset=>{
                            setTela(current=>({...current,enabled:true,data:[...current.data,preset]}));
                            setImportOpen(false);
                            setPresetDetailId(preset.id);
                            message.success("Tela 工作流已创建");
                        }}/> : null},
                        {
                            key: "json",
                            label: "上传 JSON",
                            children: (
                                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                                    <Input style={{ width: 320 }} placeholder="保存成什么名字（留空用文件名）" value={uploadName} onChange={(event) => setUploadName(event.target.value)} />
                                    <Upload accept=".json" showUploadList={false} beforeUpload={(file) => { uploadJson(file as File); return false; }}>
                                        <Button type="primary" icon={<UploadOutlined />}>
                                            选择工作流 JSON
                                        </Button>
                                    </Upload>
                                    <Typography.Text type="secondary">支持 UI 格式（带 nodes/links）与 API 格式。</Typography.Text>
                                </Space>
                            ),
                        },
                        {
                            key: "package",
                            label: "导入包",
                            children: (
                                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                                    <Upload accept=".json" showUploadList={false} beforeUpload={(file) => { uploadPackage(file as File); return false; }}>
                                        <Button type="primary" icon={<ImportOutlined />}>
                                            选择 .package.json
                                        </Button>
                                    </Upload>
                                    <Typography.Text type="secondary">包里有字段配置与输出节点，导入后直接可用。</Typography.Text>
                                </Space>
                            ),
                        },
                        {
                            key: "local",
                            label: "本机 ComfyUI",
                            children: (
                                importOpen ? <LocalWorkflowPicker files={localFiles} compact={!screens.md} loading={localLoading} error={localError}
                                    importingKey={importingLocalKey} onRefresh={loadLocal} onImport={async file => {
                                        setImportingLocalKey(localWorkflowKey(file));
                                        try {
                                            const result = await api.importComfyui(file.instance, file.relativePath);
                                            message.success(`已导入 ${result.name}`);
                                            setImportOpen(false);
                                            load();
                                        } catch (error) {
                                            message.error(error instanceof Error ? error.message : String(error));
                                        } finally {
                                            setImportingLocalKey(undefined);
                                        }
                                    }} /> : null
                            ),
                        },
                    ]}
                />
                <Space style={{ marginTop: 8 }}>
                    <Checkbox checked disabled />
                    <Typography.Text type="secondary">RunningHub 工作流请到「RunningHub」页发布（那边有站点与会话）。</Typography.Text>
                </Space>
            </Modal>
            {operation ? (
                <OperationProgress
                    open={showingWorkflows && operation.open}
                    title={operation.title}
                    subtitle={operation.subtitle}
                    status={operation.status}
                    percent={operation.percent}
                    events={operation.events}
                    elapsedMs={operation.elapsedMs}
                    onClose={() => setOperation(null)}
                />
            ) : null}
        </div>
    );

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>
                        工作流库
                    </Typography.Title>
                    <Typography.Text type="secondary">查看原工作流和已保存的 Tela 工作流，或对比 ComfyUI 来源。</Typography.Text>
                </div>
                {showingWorkflows ? (
                    <Space>
                        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                            刷新
                        </Button>
                        <Button onClick={()=>{setImportTab("tela");setImportOpen(true);}}>新建 Tela</Button>
                        <Button type="primary" icon={<ImportOutlined />} onClick={() => { setImportTab("json"); setImportOpen(true); loadLocal(); }}>
                            导入
                        </Button>
                    </Space>
                ) : null}
            </div>

            <Tabs
                aria-label="工作流库视图"
                activeKey={activeTab}
                onChange={selectTab}
                items={[
                    { key: "workflows", label: "工作流", children: workflows },
                    { key: "sync", label: "同步对比", children: <WorkflowSyncPanel /> },
                ]}
            />
        </div>
    );
}
