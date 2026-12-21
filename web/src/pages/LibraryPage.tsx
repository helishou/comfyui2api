import { useCallback, useEffect, useMemo, useState } from "react";
import { OperationProgress, type OperationEvent } from "../components/OperationProgress";
import { PrefTable } from "../components/PrefTable";
import { App as AntApp, Button, Card, Checkbox, Dropdown, Input, Modal, Popconfirm, Segmented, Space, Table, Tabs, Tag, Tooltip, Typography, Upload } from "antd";
import { CheckOutlined, CloseOutlined, DeleteOutlined, DownloadOutlined, ImportOutlined, MoreOutlined, ReloadOutlined, UploadOutlined } from "@ant-design/icons";
import { Link, useSearchParams } from "react-router-dom";

import { api, type WorkflowSummary, type ModelCapability, type EngineModel, type TelaPreset } from "../api";
import { sortRows, sortStateFrom, sortableColumn, type SortState } from "../lib/table-sort";
import { WorkflowSyncPanel } from "./SyncPage";

type LocalFile = { instance: string; relativePath: string; name: string; bytes: number; modifiedAt: number; ui: boolean };

const CAPS: Array<{ value: "all" | ModelCapability; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图像" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "text", label: "文本" },
];
const CAP_META: Record<string, { color: string; label: string }> = {
    image: { color: "blue", label: "图像" },
    video: { color: "purple", label: "视频" },
    audio: { color: "gold", label: "音频" },
    text: { color: "green", label: "文本" },
    workflow: { color: "default", label: "其他" },
};

/** 排序取值：标题回退到文件名（列里显示的也是这个），运行位置回退到 local，类型按中文文案排。 */
function librarySortValue(row: WorkflowSummary, key: string): unknown {
    switch (key) {
        case "title": return row.title || row.name;
        case "capability": return CAP_META[row.capability ?? "workflow"]?.label ?? row.capability ?? "";
        case "runTarget": return row.config?.runTarget ?? "local";
        default: return (row as unknown as Record<string, unknown>)[key];
    }
}

export function LibraryPage() {
    const { message } = AntApp.useApp();
    const [searchParams, setSearchParams] = useSearchParams();
    const activeTab = searchParams.get("tab") === "sync" ? "sync" : "workflows";
    const showingWorkflows = activeTab === "workflows";
    const [hasOpenedWorkflows, setHasOpenedWorkflows] = useState(showingWorkflows);

    const selectTab = (key: string) => {
        setSearchParams((current) => {
            const next = new URLSearchParams(current);
            if (key === "sync") next.set("tab", "sync");
            else next.delete("tab");
            return next;
        });
    };

    const [rows, setRows] = useState<WorkflowSummary[]>([]);
    const [models, setModels] = useState<EngineModel[]>([]);
    const [tela, setTela] = useState<{ data: TelaPreset[]; enabled: boolean }>({ data: [], enabled: false });
    const [loading, setLoading] = useState(false);
    const [keyword, setKeyword] = useState("");
    const [sort, setSort] = useState<SortState>(null);
    const [cap, setCap] = useState<"all" | ModelCapability>("all");
    const [selected, setSelected] = useState<string[]>([]);
    const [importOpen, setImportOpen] = useState(false);
    const [uploadName, setUploadName] = useState("");

    const [localFiles, setLocalFiles] = useState<LocalFile[]>([]);
    const [localLoading, setLocalLoading] = useState(false);
    const [busy, setBusy] = useState(false);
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
        setLoading(true);
        api.telaWorkflows().then(setTela).catch((error: Error) => message.error(error.message));
        Promise.all([api.workflows(), api.models().catch(() => ({ data: [] as EngineModel[] }))])
            .then(([workflows, modelResult]) => {
                setRows(workflows.data);
                setModels(modelResult.data);
                setSelected([]);
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(() => {
        if (showingWorkflows) setHasOpenedWorkflows(true);
    }, [showingWorkflows]);

    useEffect(() => {
        if (hasOpenedWorkflows) load();
    }, [hasOpenedWorkflows, load]);

    const filtered = useMemo(() => {
        const text = keyword.trim().toLowerCase();
        return rows.filter((row) => {
            if (cap !== "all" && row.capability !== cap) return false;
            if (!text) return true;
            return row.name.toLowerCase().includes(text) || (row.title ?? "").toLowerCase().includes(text);
        });
    }, [rows, keyword, cap]);

    const sortedRows = useMemo(() => sortRows(filtered, sort, librarySortValue), [filtered, sort]);

    const capCounts = useMemo(() => {
        const result: Record<string, number> = { all: rows.length };
        for (const row of rows) {
            const key = row.capability ?? "workflow";
            result[key] = (result[key] ?? 0) + 1;
        }
        return result;
    }, [rows]);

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

    const loadLocal = () => {
        setLocalLoading(true);
        api.localComfyWorkflows()
            .then((value) => setLocalFiles(value.data))
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLocalLoading(false));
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
        if (!selected.length) return;
        runOperation("批量删除工作流", `共 ${selected.length} 个`, selected.map((name) => ({
            label: name,
            run: () => api.remove(name),
        })), (failed) => {
            if (failed) message.error(`${failed} 个删除失败`);
            else message.success(`已删除 ${selected.length} 个`);
            setSelected([]);
            load();
        });
    };

    const exportSelected = () => {
        if (!selected.length) return;
        runOperation("批量导出工作流", `共 ${selected.length} 个`, selected.map((name) => ({
            label: name,
            run: () => api.exportWorkflowUi(name).then((value) => downloadJson(`${stemOf(name)}.json`, value.workflow)),
        })), (failed) => {
            if (!failed) message.success(`已导出 ${selected.length} 个`);
        });
    };

    const workflows = (
        <div className="engine-page">
            {tela.data.length ? (
                <Card title="Tela 工作流" size="small" extra={!tela.enabled ? <Tag color="orange">未配置 Tela 服务</Tag> : null}>
                    <Space direction="vertical" style={{ width: "100%" }}>
                        {tela.data.map(preset => (
                            <Space key={preset.id} wrap>
                                <Typography.Text strong>{preset.title}</Typography.Text>
                                <Typography.Text type="secondary" copyable={{ text: preset.id }}>{preset.id}</Typography.Text>
                                {rows.some(row => row.name === preset.sourceWorkflow)
                                    ? <Link to={`/w/${encodeURIComponent(preset.sourceWorkflow)}`}>原工作流</Link>
                                    : <Typography.Text type="secondary">原工作流已移除</Typography.Text>}
                                {tela.enabled ? <Link to={`/try?model=${encodeURIComponent(preset.id)}`}>试用</Link> : null}
                                <Popconfirm title={`删除「${preset.title}」？`} description="只删除 Tela 预设，保留原工作流。"
                                    onConfirm={() => api.removeTelaWorkflow(preset.id)
                                        .then(() => { setTela(current => ({ ...current, data: current.data.filter(row => row.id !== preset.id) })); message.success("Tela 工作流已删除"); })
                                        .catch((error: Error) => message.error(error.message))}>
                                    <Button danger type="text" size="small">删除</Button>
                                </Popconfirm>
                            </Space>
                        ))}
                    </Space>
                </Card>
            ) : null}

            <div className="list-toolbar">
                <Segmented
                    value={cap}
                    onChange={(value) => setCap(value as typeof cap)}
                    options={CAPS.map((item) => ({
                        value: item.value,
                        label: <span>{item.label}<span className="seg-count">{capCounts[item.value] ?? 0}</span></span>,
                    }))}
                />
                <span className="grow" />
                <Input.Search allowClear placeholder="按名称/标题过滤" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                <span className="list-toolbar__count">共 {filtered.length} 个</span>
            </div>

            {selected.length ? (
                <div className="selection-bulk-bar" role="status">
                    <span className="selection-bulk-bar__count">已选择 <strong>{selected.length}</strong> 个</span>
                    <Space size={6} wrap>
                        <Button size="small" icon={<CheckOutlined />} onClick={() => setSelected(filtered.map((row) => row.name))}>全选当前结果</Button>
                        <Button size="small" icon={<CloseOutlined />} onClick={() => setSelected([])}>取消选择</Button>
                        <Button size="small" icon={<DownloadOutlined />} onClick={exportSelected}>导出</Button>
                        <Popconfirm title={`删除选中的 ${selected.length} 个工作流？`} onConfirm={() => { removeMany(); setSelected([]); }}>
                            <Button size="small" danger icon={<DeleteOutlined />}>删除</Button>
                        </Popconfirm>
                    </Space>
                </div>
            ) : null}

            <PrefTable<WorkflowSummary> tableKey="librarypage-1"
                size="small"
                rowKey="name"
                loading={loading}
                dataSource={sortedRows}
                onChange={(_pagination, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                scroll={{ x: 1092 }}
                tableLayout="fixed"
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                rowSelection={{
                    selectedRowKeys: selected,
                    onChange: (keys) => setSelected(keys.map(String)),
                }}
                columns={[
                    {
                        title: "标题",
                        dataIndex: "title",
                        width: 180,
                        ellipsis: true,
                        ...sortableColumn("title", sort),
                        render: (title: string | undefined, row) => (
                            <Space size={6}>
                                <Link to={`/w/${encodeURIComponent(row.name)}`}>{title || row.name}</Link>
                            </Space>
                        ),
                    },
                    {
                        title: "文件名",
                        dataIndex: "name",
                        width: 300,
                        ellipsis: true,
                        ...sortableColumn("name", sort),
                        render: (name: string) => <Typography.Text type="secondary" ellipsis={{ tooltip: name }} copyable={{ text: name }}>{name}</Typography.Text>,
                    },
                    { title: "字段", dataIndex: "fieldCount", width: 80, ...sortableColumn("fieldCount", sort), render: (count: number | undefined) => (count === undefined ? "—" : `${count} 个`) },
                    {
                        title: "类型",
                        dataIndex: "capability",
                        width: 80,
                        ...sortableColumn("capability", sort),
                        render: (value: string | undefined) => {
                            const meta = CAP_META[value ?? "workflow"] ?? CAP_META.workflow;
                            return <Tag color={meta.color}>{meta.label}</Tag>;
                        },
                    },
                    {
                        title: "全能触发词",
                        width: 200,
                        render: (_, row) => {
                            const items = omniIndex.get(row.name) ?? [];
                            if (!items.length) return <Typography.Text type="secondary">—</Typography.Text>;
                            const allTriggers = items.flatMap((item) => item.triggers);
                            const anyEnabled = items.some((item) => item.enabled);
                            const shown = allTriggers.slice(0, 2);
                            const tip = (
                                <div style={{ maxWidth: 420 }}>
                                    {items.map((item, i) => (
                                        <div key={i} style={{ marginBottom: 6 }}>
                                            <b>{item.model}</b> · {item.enabled ? <span style={{ color: "#52c41a" }}>启用</span> : <span style={{ color: "#999" }}>禁用</span>}
                                            <div>{item.triggers.join(" / ") || "（无触发词）"}</div>
                                        </div>
                                    ))}
                                </div>
                            );
                            return (
                                <Tooltip title={tip}>
                                    <Space size={4} style={{ flexWrap: "nowrap", overflow: "hidden", opacity: anyEnabled ? 1 : 0.5 }}>
                                        <Tag bordered={false} style={{ margin: 0, fontSize: 11, maxWidth: 132, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{shown[0]}</Tag>
                                        {allTriggers.length > 1 ? <Typography.Text type="secondary" style={{ fontSize: 11, whiteSpace: "nowrap" }}>+{allTriggers.length - 1}</Typography.Text> : null}
                                    </Space>
                                </Tooltip>
                            );
                        },
                    },
                    { title: "运行位置", width: 100, ...sortableColumn("runTarget", sort), render: (_, row) => row.config?.runTarget ?? "local" },
                    { title: "输出节点", width: 120, render: (_, row) => (row.config?.outputNodes?.length ? row.config.outputNodes.join(", ") : <Typography.Text type="secondary">叶子</Typography.Text>) },
                    {
                        title: "操作",
                        dataIndex: "actions",
                        width: 116,
                        fixed: "right",
                        render: (_, row) => (
                            <Space size={2}>
                                {/* 行内只留主操作，次要动作收进「⋯」，避免三个文字按钮挤在一起、危险操作和常用操作同权重 */}
                                <Button size="small" type="link" href={`/w/${encodeURIComponent(row.name)}`}>
                                    打开
                                </Button>
                                <Dropdown
                                    trigger={["click"]}
                                    menu={{
                                        items: [
                                            { key: "ui", label: "导出工作流 .json", icon: <DownloadOutlined /> },
                                            { key: "package", label: "导出数据包（含字段配置）", icon: <DownloadOutlined /> },
                                            { type: "divider" },
                                            { key: "delete", danger: true, label: "删除", icon: <DeleteOutlined /> },
                                        ],
                                        onClick: ({ key }: { key: string }) => {
                                            if (key === "ui") { exportOne(row.name); return; }
                                            if (key === "package") { exportPackageOne(row.name); return; }
                                            if (key === "delete") {
                                                Modal.confirm({
                                                    title: `删除 ${row.name}？`,
                                                    content: "会同时删掉字段配置与 source 记录，不可撤销。",
                                                    okText: "删除",
                                                    okButtonProps: { danger: true },
                                                    cancelText: "取消",
                                                    onOk: () => api.remove(row.name).then(() => { message.success("已删除"); load(); }).catch((error: Error) => message.error(error.message)),
                                                });
                                            }
                                        },
                                    }}
                                >
                                    <Tooltip title="导出 / 删除">
                                        <Button size="small" type="text" icon={<MoreOutlined />} />
                                    </Tooltip>
                                </Dropdown>
                            </Space>
                        ),
                    },
                ]}
            />

            <Modal open={showingWorkflows && importOpen} onCancel={() => setImportOpen(false)} footer={null} width={760} title="导入工作流">
                <Tabs
                    items={[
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
                                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                                    <Space>
                                        <Button size="small" icon={<ReloadOutlined />} loading={localLoading} onClick={loadLocal}>
                                            刷新列表
                                        </Button>
                                        <Typography.Text type="secondary">读的是实例根目录下 user/default/workflows</Typography.Text>
                                    </Space>
                                    <PrefTable<LocalFile> tableKey="librarypage-2"
                                        size="small"
                                        rowKey={(file) => `${file.instance}::${file.relativePath}`}
                                        loading={localLoading}
                                        dataSource={localFiles}
                                        scroll={{ x: "max-content" }}
                                        pagination={{ pageSize: 8, hideOnSinglePage: true }}
                                        columns={[
                                            { title: "文件", dataIndex: "relativePath", render: (value: string, file) => <Space size={6}>{file.ui ? <Tag color="green">UI</Tag> : <Tag>API</Tag>}<Typography.Text>{value}</Typography.Text></Space> },
                                            { title: "大小", dataIndex: "bytes", width: 90, render: (bytes: number) => `${Math.round(bytes / 1024)} KB` },
                                            {
                                                title: "",
                                                width: 90,
                                                render: (_, file) => (
                                                    <Button
                                                        size="small"
                                                        type="link"
                                                        loading={busy}
                                                        onClick={() => {
                                                            setBusy(true);
                                                            api.importComfyui(file.instance, file.relativePath)
                                                                .then((result) => {
                                                                    message.success(`已导入 ${result.name}`);
                                                                    setImportOpen(false);
                                                                    load();
                                                                })
                                                                .catch((error: Error) => message.error(error.message))
                                                                .finally(() => setBusy(false));
                                                        }}
                                                    >
                                                        导入
                                                    </Button>
                                                ),
                                            },
                                        ]}
                                    />
                                </Space>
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
                    <Typography.Text type="secondary">管理归档工作流和 ComfyUI 来源同步。</Typography.Text>
                </div>
                {showingWorkflows ? (
                    <Space>
                        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                            刷新
                        </Button>
                        <Button type="primary" icon={<ImportOutlined />} onClick={() => { setImportOpen(true); loadLocal(); }}>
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
