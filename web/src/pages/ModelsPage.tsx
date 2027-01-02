import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { PrefTable } from "../components/PrefTable";
import {
    Alert,
    App as AntApp,
    Button,
    Drawer,
    Dropdown,
    Empty,
    Form,
    Input,
    Modal,
    Segmented,
    Select,
    Space,
    Switch,
    Table,
    Tag,
    Tooltip,
    Typography,
} from "antd";
import { CopyOutlined, DeleteOutlined, EditOutlined, MoreOutlined, PlusOutlined, ReloadOutlined, SearchOutlined } from "@ant-design/icons";

import { api, mediaUrl, type EngineModel, type RunSummary, type InputScenario, type ModelCapability, type TelaPreset, type WorkflowSummary } from "../api";
import { initialSceneRoutes, scenarioChoices, shortWorkflowName as shortName, UNSUPPORTED_ROUTE, workflowLabel } from "../lib/scene-routing";
import { findModelCover } from "../lib/model-cover";
import { sortRows, sortStateFrom, sortableColumn, type SortState } from "../lib/table-sort";
import { OmniPage } from "./OmniPage";
import { TELA_NATIVE_MODEL, TELA_MAGI_MODEL } from "../lib/execution-route-location";
import { NativeTelaModelDetail } from "../components/NativeTelaModelDetail";

/** 全能模型在「全能模型」标签页单独配置，不再混在普通模型列表里重复列出。 */
const isOmniModel = (row: EngineModel) => row.origin === "omni" || Boolean(row.omni);

/** 下拉里按执行后端分组，方便直接选 ComfyUI 版或 Tela 版。 */
const routeOptionGroups = (options: Array<{ value: string; label: string; disabled?: boolean }>) => {
    const unsupported = options.filter(item => item.value === UNSUPPORTED_ROUTE);
    const comfy = options.filter(item => item.value !== UNSUPPORTED_ROUTE && !/^tela-(?:h3|magi2)-preset-/.test(item.value));
    const tela = options.filter(item => item.value !== UNSUPPORTED_ROUTE && /^tela-(?:h3|magi2)-preset-/.test(item.value));
    return [
        ...unsupported,
        ...(comfy.length ? [{ label: "ComfyUI 工作流", options: comfy }] : []),
        ...(tela.length ? [{ label: "Tela 版", options: tela }] : []),
    ];
};

const CAPS: Array<{ value: "all" | ModelCapability; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图像" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "text", label: "文本" },
    { value: "workflow", label: "其他" },
];
const CAP_META: Record<ModelCapability, { color: string; label: string }> = {
    image: { color: "blue", label: "图像" },
    video: { color: "purple", label: "视频" },
    audio: { color: "gold", label: "音频" },
    text: { color: "green", label: "文本" },
    workflow: { color: "default", label: "其他" },
};
const ORIGIN_META: Record<string, { label: string; color?: string }> = {
    "canvas-sync": { label: "画布", color: "cyan" },
    "workflow-seed": { label: "默认" },
    manual: { label: "自建", color: "geekblue" },
    omni: { label: "全能", color: "purple" },
    tela: { label: "Tela", color: "magenta" },
    text: { label: "文本", color: "default" },
};
const SCENARIOS: InputScenario[] = ["text", "single", "multi"];
const SCENARIO_META: Record<InputScenario, { short: string; label: string }> = {
    text: { short: "文", label: "纯文本" },
    single: { short: "单", label: "单图" },
    multi: { short: "多", label: "多图" },
};

/** 绑定了 Tela 预设的模型按 Tela H3 的媒体能力展示，不套 ComfyUI 的固定槽位数量。 */
const isTelaBoundRow = (row: EngineModel) =>
    (row.workflows ?? []).some(name => /^tela-(?:h3|magi2)-preset-/.test(name)) ||
    Object.values(row.routing_resolved ?? {}).some(name => typeof name === "string" && /^tela-(?:h3|magi2)-preset-/.test(name));

/** 排序取值：能力按列里显示的中文文案（含 driver 推断的兜底），暴露按布尔转数字。 */
function modelSortValue(row: EngineModel, key: string): unknown {
    switch (key) {
        case "capability": {
            const meta = CAP_META[(row.capability_resolved ?? row.capability ?? "workflow") as ModelCapability];
            return meta?.label ?? "";
        }
        case "exposed": return row.exposed ? 1 : 0;
        default: return (row as unknown as Record<string, unknown>)[key];
    }
}

/**
 * 模型视图：模型是独立记录 —— 多个模型可共用同一工作流，一个模型也可按输入场景
 * （纯文本 / 单图 / 多图）分派到不同工作流。
 */
export function ModelsPage() {
    const { message } = AntApp.useApp();
    const [searchParams, setSearchParams] = useSearchParams();
    const [rows, setRows] = useState<EngineModel[]>([]);
    const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
    const [telaPresets, setTelaPresets] = useState<TelaPreset[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string>();
    const [cap, setCap] = useState<"all" | ModelCapability>("all");
    const [keyword, setKeyword] = useState("");
    const [sort, setSort] = useState<SortState>(null);
    const linkedId = searchParams.get("model");
    const linkedModel = linkedId ? rows.find(row => row.id === linkedId) : undefined;
    const tab = linkedModel ? (isOmniModel(linkedModel) ? "omni" : "models") : searchParams.get("tab") === "omni" ? "omni" : "models";
    const opened = linkedModel && !isOmniModel(linkedModel) && !linkedModel.readonly ? linkedModel : null;
    const nativeTelaParam = searchParams.get("native");
    const nativeTela = nativeTelaParam === TELA_NATIVE_MODEL || nativeTelaParam === TELA_MAGI_MODEL ? nativeTelaParam : null;
    const setTab = (value: "models" | "omni") => setSearchParams(value === "omni" ? { tab: "omni" } : {}, { replace: true });
    const setOpened = (row: EngineModel | null) => row
        ? setSearchParams({ model: row.id })
        : setSearchParams({}, { replace: true });
    const pickOmni = (id?: string) => setSearchParams(id
        ? new URLSearchParams({ tab: "omni", model: id }) : { tab: "omni" }, { replace: true });
    const [creating, setCreating] = useState(false);
    const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
    const [logs, setLogs] = useState<RunSummary[]>([]);
    const [form] = Form.useForm();

    const load = useCallback(() => {
        setLoading(true);
        setLoadError(undefined);
        Promise.all([
            api.models(),
            api.workflows({ imageInputCounts: true }),
            api.telaWorkflows().catch(() => ({ data: [] as TelaPreset[], enabled: false })),
            api.runs({ limit: 200 }).catch(() => ({ data: [] as RunSummary[] })),
        ])
            .then(([models, library, tela, history]) => {
                setRows(models.data);
                setWorkflows(library.data);
                setTelaPresets(tela.data);
                setLogs(history.data);
            })
            .catch((error: Error) => { setLoadError(error.message); message.error(error.message); })
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(load, [load]);

    /** 绑定与场景路由共用同一份候选：ComfyUI 工作流 + 同工作流转换出来的 Tela 版预设。 */
    const routeCandidates = useMemo<WorkflowSummary[]>(() => [
        ...workflows,
        ...telaPresets.map(preset => ({
            name: preset.id,
            title: preset.title,
            capability: "video" as ModelCapability,
            // Tela H3 支持 0 张到多张参考图，不按 ComfyUI 工作流的固定槽位限制。
            imageInputCounts: [0, 1, 2, 3, 4],
            config: null,
        })),
    ], [workflows, telaPresets]);

    const bindingOptions = useMemo(
        () => routeOptionGroups(routeCandidates.map(item => ({ value: item.name, label: workflowLabel(item) }))),
        [routeCandidates],
    );

    /** 列表里展示路由目标名：Tela 预设显示可读标题而不是哈希 ID。 */
    const shortRouteName = (name: string) => {
        const preset = telaPresets.find(item => item.id === name);
        return preset ? preset.title : shortName(name);
    };

    const patch = (id: string, change: Parameters<typeof api.saveModel>[1]) =>
        api.saveModel(id, change)
            .then((model) => {
                message.success("已保存");
                setRows((current) => current.map((row) => (row.id === id ? { ...row, ...model } : row)));
            })
            .catch((error: Error) => message.error(error.message));

    /** 目录附加项（default-text）的暴露开关会改变 /v1/models 的条目集合，保存后整表重载。 */
    const toggleExposed = (row: EngineModel, exposed: boolean) =>
        api.saveModel(row.id, { exposed })
            .then(() => { message.success("已保存"); load(); })
            .catch((error: Error) => message.error(error.message));

    const create = () => {
        form.validateFields()
            .then((values: { name: string; workflows: string[]; description?: string; exposed?: boolean }) => {
                const selected = values.workflows.flatMap(name => routeCandidates.find(item => item.name === name) ?? []);
                const comfySelected = selected.filter(item => !/^tela-(?:h3|magi2)-preset-/.test(item.name));
                // 混选时默认场景优先落到 ComfyUI 工作流；只绑 Tela 预设时才把它设为默认路由。
                const routing = initialSceneRoutes(comfySelected.length ? comfySelected : selected);
                return api.createModel({
                    name: values.name,
                    workflows: values.workflows,
                    routing,
                    exposed: values.exposed !== false,
                    description: values.description,
                });
            })
            .then(() => {
                message.success("已创建");
                setCreating(false);
                form.resetFields();
                load();
            })
            .catch((error: Error) => message.error(error.message));
    };

    const remove = (row: EngineModel) =>
        api
            .deleteModel(row.id)
            .then(() => {
                message.success("已删除");
                setRows((current) => current.filter((item) => item.id !== row.id));
            })
            .catch((error: Error) => message.error(error.message));

    const duplicate = (row: EngineModel) =>
        api
            .duplicateModel(row.id)
            .then(() => {
                message.success("已复制");
                load();
            })
            .catch((error: Error) => message.error(error.message));

    const bulkExpose = (exposed: boolean) =>
        Promise.all(selectedKeys.map((id) => api.saveModel(id, { exposed })))
            .then(() => {
                message.success(exposed ? `已暴露 ${selectedKeys.length} 个` : `已隐藏 ${selectedKeys.length} 个`);
                setRows((current) => current.map((row) => (selectedKeys.includes(row.id) ? { ...row, exposed } : row)));
                setSelectedKeys([]);
            })
            .catch((error: Error) => message.error(error.message));

    const bulkDelete = () =>
        Promise.all(selectedKeys.map((id) => api.deleteModel(id)))
            .then(() => {
                message.success(`已删除 ${selectedKeys.length} 个`);
                setRows((current) => current.filter((row) => !selectedKeys.includes(row.id)));
                setSelectedKeys([]);
            })
            .catch((error: Error) => message.error(error.message));

    const regularRows = useMemo(() => rows.filter((row) => !isOmniModel(row)), [rows]);
    const omniCount = rows.length - regularRows.length;

    const visible = useMemo(() => {
        const text = keyword.trim().toLowerCase();
        return regularRows.filter((row) => {
            if (cap !== "all" && (row.capability_resolved ?? row.capability) !== cap) return false;
            if (!text) return true;
            return [row.name, row.alias ?? "", ...(row.workflows ?? []), row.description ?? ""].join(" ").toLowerCase().includes(text);
        });
    }, [regularRows, cap, keyword]);

    const sortedRows = useMemo(() => sortRows(visible, sort, modelSortValue), [visible, sort]);

    const counts = useMemo(() => {
        const result: Record<string, number> = { all: regularRows.length };
        for (const row of regularRows) {
            const key = row.capability_resolved ?? row.capability ?? "workflow";
            result[key] = (result[key] ?? 0) + 1;
        }
        return result;
    }, [regularRows]);

    return (
        <div className="page">
            <div className="page-head">
                <div className="page-title">
                    <Typography.Title level={4} style={{ margin: 0 }}>
                        模型
                    </Typography.Title>
                    <span className="page-hint">
                        {tab === "omni"
                            ? "先核对实际输入，再由大模型选择兼容的工作流"
                            : "多个模型可共用同一工作流；一个模型可按场景分派到不同工作流"}
                    </span>
                </div>
                {tab === "models" ? (
                    <Space size={8} wrap>
                        <Input
                            allowClear
                            prefix={<SearchOutlined style={{ color: "#5b6472" }} />}
                            placeholder="搜模型名 / 工作流"
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value)}
                            style={{ width: 220 }}
                        />
                        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                            刷新
                        </Button>
                        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
                            新建模型
                        </Button>
                    </Space>
                ) : null}
            </div>

            <Segmented
                value={tab}
                onChange={(value) => setTab(value as "models" | "omni")}
                options={[
                    { value: "models", label: `模型 ${regularRows.length}` },
                    { value: "omni", label: `全能模型 ${omniCount}` },
                ]}
            />

            {linkedId && !linkedModel && <Alert showIcon type={loading ? "info" : "warning"}
                message={loading ? "正在读取请求模型…" : loadError ? "无法读取请求模型目录" : "该模型已不存在或已删除"}
                description={`原任务记录的模型 ID：${linkedId}。不会跳转到其他模型。`}
                action={<Space>{!loading && loadError && <Button size="small" onClick={load}>重试</Button>}
                    <Button size="small" onClick={() => setTab(tab)}>关闭</Button></Space>} />}
            {linkedModel?.readonly && <Alert showIcon type="info" message={linkedModel.name}
                description="此模型是只读目录项，没有独立工作流配置。"
                action={<Button size="small" onClick={() => setTab(tab)}>关闭</Button>} />}
            {tab === "models" ? (
            <div className="card">
                <div className="card-toolbar">
                    <Segmented
                        value={cap}
                        onChange={(value) => setCap(value as typeof cap)}
                        options={CAPS.map((item) => ({
                            value: item.value,
                            label: (
                                <span>
                                    {item.label}
                                    <span className="seg-count">{counts[item.value] ?? 0}</span>
                                </span>
                            ),
                        }))}
                    />
                    <span className="grow" />
                    {selectedKeys.length ? (
                        <span className="bulk-bar">
                            <span className="sel-count">已选 {selectedKeys.length}</span>
                            <Button size="small" onClick={() => bulkExpose(true)}>
                                批量暴露
                            </Button>
                            <Button size="small" onClick={() => bulkExpose(false)}>
                                批量隐藏
                            </Button>
                            <Button size="small" danger onClick={bulkDelete}>
                                删除
                            </Button>
                            <Button size="small" type="text" onClick={() => setSelectedKeys([])}>
                                取消
                            </Button>
                        </span>
                    ) : (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {visible.length === regularRows.length ? `共 ${regularRows.length} 条` : `筛选出 ${visible.length} 条 / 共 ${regularRows.length}`}
                        </Typography.Text>
                    )}
                </div>

                <PrefTable<EngineModel> tableKey="modelspage-1"
                    size="small"
                    rowKey="id"
                    rowSelection={{
                        selectedRowKeys: selectedKeys,
                        preserveSelectedRowKeys: true,
                        getCheckboxProps: (row) => ({ disabled: Boolean(row.readonly) }),
                        onChange: (keys) => setSelectedKeys(keys as string[]),
                    }}
                    loading={loading}
                    dataSource={sortedRows}
                    onChange={(_pagination, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                    tableLayout="auto"
                    scroll={{ x: "max-content" }}
                    pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false }}
                    locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的模型" /> }}
                    onRow={(row) => ({
                        onClick: () => { if (!row.readonly) setOpened(row); },
                        className: opened?.id === row.id ? "row-active" : undefined,
                        style: { cursor: row.readonly ? "default" : "pointer" },
                    })}
                    columns={[
                        {
                            title: "模型",
                            dataIndex: "name",
                            width: 380,
                            ellipsis: true,
                            ...sortableColumn("name", sort),
                            render: (_, row) => (
                                <div className="model-cell">
                                    <Tooltip title={row.description ? `${row.description} · ${row.alias || row.name}` : row.alias ? `${row.name}（对外 ID：${row.alias}）` : row.name} mouseEnterDelay={0.4}>
                                        <span className="model-name">{shortName(row.alias || row.name)}</span>
                                    </Tooltip>
                                    {row.alias ? (
                                        <Tag className="mini-tag" color="cyan">
                                            {row.name}
                                        </Tag>
                                    ) : null}
                                    {(() => {
                                        const meta = ORIGIN_META[row.origin ?? "manual"] ?? { label: row.origin ?? "未知" };
                                        return <Tag className="mini-tag" color={meta.color}>{meta.label}</Tag>;
                                    })()}
                                    {row.driver === "openai" ? (
                                        <Tooltip title={row.endpoint ? `${row.endpoint.baseUrl} · ${row.endpoint.upstreamModel ?? row.name}` : "OpenAI 兼容上游"}>
                                            <Tag className="mini-tag" color="orange">
                                                OpenAI
                                            </Tag>
                                        </Tooltip>
                                    ) : null}
                                </div>
                            ),
                        },
                        {
                            title: "能力",
                            width: 88,
                            ...sortableColumn("capability", sort),
                            render: (_, row) => {
                                const key = (row.capability_resolved ?? row.capability ?? "workflow") as ModelCapability;
                                return <span className={`cap-chip cap-${key}`}>{CAP_META[key].label}</span>;
                            },
                        },
                        {
                            title: "最近产物",
                            width: 78,
                            render: (_, row) => {
                                const cover = findModelCover(logs, row);
                                if (!cover) return <span className="cover-empty">—</span>;
                                const url = mediaUrl(cover.url);
                                return (
                                    <a href={url} target="_blank" rel="noreferrer" onClick={(event) => event.stopPropagation()} title="最近一次产物">
                                        {cover.kind === "video" ? (
                                            <video src={url} className="cover-thumb" muted playsInline preload="metadata" />
                                        ) : (
                                            <img src={url} className="cover-thumb" loading="lazy" alt="" />
                                        )}
                                    </a>
                                );
                            },
                        },
                        {
                            title: "工作流",
                            width: 320,
                            ellipsis: true,
                            render: (_, row) => {
                                if (row.readonly) {
                                    return <span className="wf-name">{row.description ?? (row.driver === "tela" ? "Tela 预设" : "默认文本模型")}</span>;
                                }
                                if (row.driver === "openai") {
                                    const endpoint = row.endpoint;
                                    const host = endpoint ? endpoint.baseUrl.replace(/^https?:\/\//, "") : "—";
                                    return (
                                        <Tooltip
                                            title={endpoint ? `${endpoint.baseUrl} · 上游模型 ${endpoint.upstreamModel ?? row.name}` : "上游未配置"}
                                            mouseEnterDelay={0.3}
                                        >
                                            <span className="wf-name">{host}</span>
                                        </Tooltip>
                                    );
                                }
                                const list = row.workflows ?? [];
                                const first = list[0];
                                if (first && shortName(first) === shortName(row.name) && list.length === 1) {
                                    return (
                                        <Tooltip title={first} mouseEnterDelay={0.3}>
                                            <span className="io-none">同上</span>
                                        </Tooltip>
                                    );
                                }
                                return (
                                    <Tooltip title={list.map(shortRouteName).join("、")} mouseEnterDelay={0.3}>
                                        <Space size={4}>
                                            <span className="wf-name">{first ? shortRouteName(first) : "—"}</span>
                                            {list.length > 1 ? <Tag className="mini-tag">{`+${list.length - 1}`}</Tag> : null}
                                            {(row.missing ?? []).length ? (
                                                <Tag className="mini-tag" color="red">
                                                    缺失
                                                </Tag>
                                            ) : null}
                                        </Space>
                                    </Tooltip>
                                );
                            },
                        },
                        {
                            title: "场景路由",
                            width: 92,
                            render: (_, row) => {
                                if (row.readonly) return <span className="route-unified">{row.driver === "tela" ? "原生" : "—"}</span>;
                                if (row.driver === "openai") return <span className="io-none">—</span>;
                                const routing = row.routing_resolved;
                                // "__unsupported__" 是画布沿用的哨兵值，不能当成"有值"点亮
                                const values = SCENARIOS.map((scenario) => {
                                    const value = routing?.[scenario] ?? null;
                                    return value && value !== "__unsupported__" ? value : null;
                                });
                                const unified = values[0] && values.every((value) => value === values[0]);
                                if (unified) {
                                    return (
                                        <Tooltip title={`纯文本 / 单图 / 多图 都走 ${shortRouteName(values[0]!)}`} mouseEnterDelay={0.3}>
                                            <span className="route-unified">统一</span>
                                        </Tooltip>
                                    );
                                }
                                return (
                                    <Space size={4}>
                                        {SCENARIOS.map((scenario, index) => (
                                            <Tooltip
                                                key={scenario}
                                                title={`${SCENARIO_META[scenario].label} → ${values[index] ?? "不支持"}`}
                                                mouseEnterDelay={0.2}
                                            >
                                                <span className={`route-chip ${values[index] ? "" : "route-chip-off"}`}>{SCENARIO_META[scenario].short}</span>
                                            </Tooltip>
                                        ))}
                                    </Space>
                                );
                            },
                        },
                        {
                            title: "输入",
                            width: 148,
                            render: (_, row) => {
                                if (row.readonly) {
                                    const labels: Record<string, string> = { images: "图", videos: "视", audios: "音" };
                                    const parts = (row.media_inputs ?? []).map((item) => labels[item]).filter(Boolean);
                                    return <span className="io-text">{parts.length ? parts.join(" · ") : "纯文本"}</span>;
                                }
                                if (row.driver === "openai") {
                                    const cap = row.capability_resolved ?? row.capability ?? "text";
                                    return <span className="io-text">{cap === "image" ? "提示词 / 参考图" : cap === "audio" ? "文本 → 音频" : "提示词 → 文本"}</span>;
                                }
                                if (isTelaBoundRow(row)) {
                                    return (
                                        <Tooltip title="Tela H3：支持图片 / 视频 / 音频参考，张数不限" mouseEnterDelay={0.3}>
                                            <span className="io-text">图 · 视 · 音</span>
                                        </Tooltip>
                                    );
                                }
                                const inputs = row.inputs;
                                const parts = [
                                    inputs?.images ? `图×${inputs.images}` : null,
                                    inputs?.videos ? `视×${inputs.videos}` : null,
                                    inputs?.audios ? `音×${inputs.audios}` : null,
                                ].filter(Boolean) as string[];
                                if (!parts.length) return <span className="io-none">纯文本</span>;
                                return (
                                    <Tooltip title={`图片输入槽 ${inputs?.images ?? 0} 个 · 视频 ${inputs?.videos ?? 0} 个 · 音频 ${inputs?.audios ?? 0} 个`} mouseEnterDelay={0.3}>
                                        <span className="io-text">{parts.join(" · ")}</span>
                                    </Tooltip>
                                );
                            },
                        },
                        {
                            title: "暴露",
                            width: 74,
                            ...sortableColumn("exposed", sort),
                            render: (_, row) => (
                                <span onClick={(event) => event.stopPropagation()}>
                                    <Tooltip title={row.exposed ? "出现在 /v1/models，调用方能用" : "已隐藏，调用方看不到"} mouseEnterDelay={0.3}>
                                        <Switch size="small" disabled={Boolean(row.readonly && !row.catalog_extra)} checked={row.exposed}
                                            onChange={(exposed) => row.catalog_extra ? toggleExposed(row, exposed) : patch(row.id, { exposed })} />
                                    </Tooltip>
                                </span>
                            ),
                        },
                        {
                            title: "",
                            width: 44,
                            render: (_, row) => (
                                <span onClick={(event) => event.stopPropagation()}>
                                    {row.readonly && !row.deletable ? null : <Dropdown
                                        trigger={["click"]}
                                        menu={{
                                            items: row.readonly
                                                ? [{ key: "delete", icon: <DeleteOutlined />, label: "删除目录项", danger: true }]
                                                : [
                                                    { key: "edit", icon: <EditOutlined />, label: "编辑" },
                                                    { key: "copy", icon: <CopyOutlined />, label: "复制一个" },
                                                    { type: "divider" },
                                                    { key: "delete", icon: <DeleteOutlined />, label: "删除", danger: true },
                                                ],
                                            onClick: ({ key }) => {
                                                if (key === "edit") setOpened(row);
                                                if (key === "copy") duplicate(row);
                                                if (key === "delete") remove(row);
                                            },
                                        }}
                                    >
                                        <Button type="text" size="small" icon={<MoreOutlined />} />
                                    </Dropdown>}
                                </span>
                            ),
                        },
                    ]}
                />
            </div>
            ) : <OmniPage embedded linkedModelId={linkedModel?.id} onPickModel={pickOmni} />}

            <Modal open={creating} title="新建模型" onCancel={() => setCreating(false)} onOk={create} okText="创建" destroyOnHidden width={520}>
                <Form form={form} layout="vertical" initialValues={{ exposed: true }}>
                    <Form.Item name="name" label="模型名（调用时用的 model）" rules={[{ required: true, message: "填个名字" }]}>
                        <Input placeholder="例如 t2i-fast" />
                    </Form.Item>
                    <Form.Item name="workflows" label="绑定工作流（可多选）" rules={[{ required: true, message: "至少选一个工作流" }]}>
                        <Select mode="multiple" options={bindingOptions} showSearch optionFilterProp="label" placeholder="选 ComfyUI 工作流或 Tela 预设" />
                    </Form.Item>
                    <Form.Item name="description" label="描述">
                        <Input.TextArea rows={2} placeholder="给调用方看的说明，可留空" />
                    </Form.Item>
                    <Form.Item name="exposed" label="出现在 /v1/models" valuePropName="checked" style={{ marginBottom: 0 }}>
                        <Switch />
                    </Form.Item>
                </Form>
            </Modal>

            <Drawer
                width="min(620px, 100vw)"
                destroyOnHidden
                open={Boolean(opened)}
                onClose={() => setOpened(null)}
                title={
                    opened ? (
                        <Space size={8}>
                            <span>{shortName(opened.alias || opened.name)}</span>
                            <Tag color={CAP_META[(opened.capability_resolved ?? "workflow") as ModelCapability].color}>
                                {CAP_META[(opened.capability_resolved ?? "workflow") as ModelCapability].label}
                            </Tag>
                        </Space>
                    ) : (
                        ""
                    )
                }
            >
                {opened ? (
                    <div className="drawer-sections" key={opened.id}>
                        <section className="panel">
                            <div className="panel-title">基本</div>
                            <div className="kv">
                                <span className="kv-label">模型名</span>
                                <Input
                                    defaultValue={opened.name}
                                    onBlur={(event) => {
                                        const name = event.target.value.trim();
                                        if (name && name !== opened.name) patch(opened.id, { name });
                                    }}
                                />
                            </div>
                            <div className="kv">
                                <span className="kv-label">别名</span>
                                <Input
                                    defaultValue={opened.alias ?? ""}
                                    placeholder="可选，调用时也能用"
                                    onBlur={(event) => patch(opened.id, { alias: event.target.value.trim() })}
                                />
                            </div>
                            <div className="kv">
                                <span className="kv-label">绑定工作流</span>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                    <Select
                                        mode="multiple"
                                        aria-label="绑定工作流"
                                        style={{ width: "100%" }}
                                        value={opened.workflows ?? []}
                                        onChange={(workflows: string[]) => patch(opened.id, { workflows }).then(() => load())}
                                        options={[
                                            ...bindingOptions,
                                            ...(opened.workflows ?? []).filter(value => !bindingOptions.some(group => "options" in group && group.options.some(option => option.value === value)))
                                                .map(value => ({ label: "库中已无", options: [{ value, label: value }] })),
                                        ]}
                                        showSearch
                                        optionFilterProp="label"
                                        placeholder="选 ComfyUI 工作流或 Tela 预设"
                                    />
                                </div>
                            </div>
                            <div className="kv">
                                <span className="kv-label">能力</span>
                                <Select
                                    value={(opened.capability_resolved ?? "workflow") as ModelCapability}
                                    onChange={(capability) => patch(opened.id, { capability })}
                                    options={CAPS.filter((item) => item.value !== "all").map((item) => ({ value: item.value, label: item.label }))}
                                    style={{ width: 160 }}
                                />
                                <span className="kv-hint">默认按输出节点判定</span>
                            </div>
                            <div className="kv">
                                <span className="kv-label">暴露</span>
                                <Switch checked={opened.exposed} onChange={(exposed) => patch(opened.id, { exposed })} />
                                <span className="kv-hint">{opened.exposed ? "出现在 /v1/models" : "调用方看不到它"}</span>
                            </div>
                            <div className="kv">
                                <span className="kv-label">ID</span>
                                <Typography.Text type="secondary" copyable={{ text: opened.id }} style={{ fontSize: 12 }}>
                                    {opened.id}
                                </Typography.Text>
                            </div>
                        </section>

                        <section className="panel">
                            <div className="panel-title">场景路由</div>
                            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 10 }}>
                                按模型输出和参考图张数筛选：纯文本 0 张，单图 1 张，多图 2 张及以上。每个场景可直接选 ComfyUI 工作流或对应 Tela 版预设。
                            </Typography.Paragraph>
                            {SCENARIOS.map((scenario) => {
                                const current = opened.routing_resolved?.[scenario];
                                const choices = scenarioChoices(routeCandidates, scenario, opened.capability_resolved ?? opened.capability, current);
                                const hints = [
                                    choices.legacy && `原配置已保留：${choices.legacy}。可替换或清除。`,
                                    !choices.compatible && (choices.unknownOutputs ? "没有已确认输出匹配的工作流。" : "没有匹配的工作流。"),
                                    choices.unknownInputs > 0 && `${choices.unknownInputs} 个工作流的参考图能力未知，未列入候选。`,
                                    scenario === "single" && current === UNSUPPORTED_ROUTE && opened.routing.multi && opened.routing.multi !== UNSUPPORTED_ROUTE
                                        && "未单独设置时，引擎会尝试已配置的多图路由。",
                                ].filter(Boolean).join(" ");
                                return (
                                    <div className="kv" key={scenario}>
                                        <span className="kv-label">{SCENARIO_META[scenario].label}</span>
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <Select
                                                aria-label={`${SCENARIO_META[scenario].label}工作流`}
                                                aria-describedby={hints ? `scene-hint-${scenario}` : undefined}
                                                style={{ width: "100%" }}
                                                value={current && current !== UNSUPPORTED_ROUTE ? current : undefined}
                                                onChange={(workflow) => patch(opened.id, { routing: { ...opened.routing, [scenario]: workflow || UNSUPPORTED_ROUTE } })}
                                                options={routeOptionGroups(choices.options)}
                                                showSearch
                                                optionFilterProp="label"
                                                allowClear
                                                placeholder="未设置"
                                            />
                                            {hints && <div id={`scene-hint-${scenario}`} style={{ marginTop: 3 }}>
                                                <Typography.Text type={choices.legacy ? "warning" : "secondary"} style={{ fontSize: 12 }}>{hints}</Typography.Text>
                                            </div>}
                                        </div>
                                    </div>
                                );
                            })}
                        </section>

                        <section className="panel">
                            <div className="panel-title">参数覆盖</div>
                            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 10 }}>
                                按场景给字段默认值（JSON，键是字段 id）；调用方显式传的同名字段优先。
                            </Typography.Paragraph>
                            {SCENARIOS.map((scenario) => (
                                <div className="kv" key={`p-${scenario}`}>
                                    <span className="kv-label">{SCENARIO_META[scenario].label}</span>
                                    <Input.TextArea
                                        className="mono"
                                        autoSize={{ minRows: 2, maxRows: 6 }}
                                        placeholder='{"seed": 999}'
                                        defaultValue={opened.params?.[scenario] ? JSON.stringify(opened.params[scenario]) : ""}
                                        onBlur={(event) => {
                                            const text = event.target.value.trim();
                                            let parsed: Record<string, unknown> | undefined;
                                            if (text) {
                                                try {
                                                    parsed = JSON.parse(text) as Record<string, unknown>;
                                                } catch {
                                                    message.error("参数覆盖不是合法 JSON");
                                                    return;
                                                }
                                            }
                                            patch(opened.id, { params: { ...opened.params, [scenario]: parsed } });
                                        }}
                                    />
                                </div>
                            ))}
                        </section>

                        <section className="panel">
                            <div className="panel-title">输出节点（主工作流）</div>
                            {(opened.output_nodes ?? []).length ? (
                                <Space size={6} wrap>
                                    {(opened.output_nodes ?? []).map((node) => (
                                        <Tag key={node.id} className="mono-tag">
                                            节点 {node.id} · {node.classType}
                                        </Tag>
                                    ))}
                                </Space>
                            ) : (
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                    主工作流缺失或没有输出节点
                                </Typography.Text>
                            )}
                        </section>
                    </div>
                ) : null}
                {opened ? (
                    <div className="drawer-footer">
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            改动即时保存（失焦即生效）
                        </Typography.Text>
                        <Button onClick={() => setOpened(null)}>完成</Button>
                    </div>
                ) : null}
            </Drawer>
            <NativeTelaModelDetail open={Boolean(nativeTela)} model={nativeTela ?? undefined} onClose={() => setTab(tab)} />
        </div>
    );
}
