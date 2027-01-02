import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PrefTable } from "../components/PrefTable";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { libraryReturnPath } from "../lib/workflow-library-location";
import {
    App as AntApp,
    Alert,
    Button,
    Card,
    Checkbox,
    ConfigProvider,
    Descriptions,
    Empty,
    Input,
    InputNumber,
    Modal,
    Popover,
    Progress,
    Segmented,
    Select,
    Space,
    Switch,
    Table,
    Tabs,
    Tag,
    Tooltip,
    Typography,
} from "antd";
import { ArrowLeftOutlined, ExportOutlined, PlayCircleOutlined, ReloadOutlined, SaveOutlined, StopOutlined, SyncOutlined } from "@ant-design/icons";

import { api, mediaUrl, type FlatNode, type RunSummary, type RunningHubProfile, type TaskSummary, type WorkflowDetail, type WorkflowFieldCfg } from "../api";
import { Upload } from "antd";
import { GraphView } from "../components/GraphView";
import { LoraManager } from "../components/LoraManager";
import { derivedConfigDefaults } from "../lib/output-nodes";
import { formatLocalTime } from "../lib/local-time";
import { JsonBlock, PromptBlock } from "../lib/prompt-display";
import { LlmSection } from "./workflow-sections/LlmSection";
import { HistorySection } from "./workflow-sections/HistorySection";
import { TelaConversionButton } from "./workflow-sections/TelaConversionButton";
import { moveMediaId, reorderMediaFields } from "../lib/run-fields";
import { ROLE_OPTIONS, coverageText } from "../lib/roles";
import { groupRunFields, workflowRunChoices, workflowRunValues, type RunInput, type RunInputs } from "../lib/run-fields";
import "./workflow-run.css";
import { standardRoleEdit, workflowDraftBlockReason } from "../lib/workflow-draft";
import { readFieldOptions } from "../../../src/workflows/field-options";

import { syncStatusMeta } from "../lib/workflow-sync-status";

const FIELD_TYPES: WorkflowFieldCfg["type"][] = ["text", "number", "boolean", "image", "video", "audio", "dropdown"];
const PROMPT_HINT = /prompt|text|description|instruction|台词|提示/i;
const MEDIA_TYPES: Array<WorkflowFieldCfg["type"]> = ["image", "video", "audio"];
/** 派生公式可用的标准角色（与后端 derive-expr / standard-params 的白名单一致） */
const DERIVE_ROLES = ["duration", "fps", "frames", "size", "width", "height"];
const DERIVE_EXAMPLES: Array<{ label: string; from: string[]; expr: string }> = [
    { label: "帧数=秒×帧率", from: ["duration", "fps"], expr: "round(duration*fps)" },
    { label: "帧数=H3网格", from: ["duration"], expr: "frames17(duration)" },
    { label: "宽=分辨率", from: ["size"], expr: "size.width" },
    { label: "高=分辨率", from: ["size"], expr: "size.height" },
];

/** 媒体字段只提交已经上传成功的引擎媒体地址。 */
function MediaPicker({ name, kind, value, onLoading, onChange }: {
    name?: string;
    kind: "image" | "video" | "audio";
    value?: string;
    onLoading?: (loading: boolean) => void;
    onChange: (url?: string) => void;
}) {
    const { message } = AntApp.useApp();
    const [fileName, setFileName] = useState("");
    const [loading, setLoading] = useState(false);
    const mediaLabel = { image: "图片", video: "视频", audio: "音频" }[kind];
    const label = name ?? mediaLabel;
    const updateLoading = (active: boolean) => { setLoading(active); onLoading?.(active); };
    return (
        <Space size={6} wrap>
            <Upload
                accept={`${kind}/*`}
                disabled={loading}
                showUploadList={false}
                beforeUpload={(file) => {
                    if (loading) return Upload.LIST_IGNORE;
                    updateLoading(true);
                    api.uploadMedia(file)
                        .then((stored) => {
                            setFileName(file.name);
                            onChange(stored.url);
                        })
                        .catch((error: unknown) => message.error(`${label}上传失败：${error instanceof Error ? error.message : String(error)}`))
                        .finally(() => updateLoading(false));
                    return Upload.LIST_IGNORE;
                }}
            >
                <Button size="small" loading={loading} aria-label={`${value ? "替换" : "选择"}${label}`}>
                    {loading ? "正在上传" : value ? "换一个" : `选择${mediaLabel}`}
                </Button>
            </Upload>
            {value ? (
                <>
                    <Tag color="green" className="workflow-run__chosen-file" title={fileName || undefined}>{fileName || "已选"}</Tag>
                    <Button size="small" type="link" disabled={loading} onClick={() => { setFileName(""); onChange(undefined); }} aria-label={`清除${label}`}>
                        清除
                    </Button>
                </>
            ) : null}
        </Space>
    );
}

function RunFieldControl({ field, value, workflowValue, onChange }: {
    field: WorkflowFieldCfg; value?: RunInput; workflowValue?: string | number | boolean;
    onChange: (value?: RunInput) => void;
}) {
    const name = field.name || field.id;
    const base = { "aria-label": name, "aria-required": field.required || undefined, size: "small" as const };
    const hasDefault = field.default !== undefined && field.default !== null && field.default !== "";
    // 字段没设默认值时，运行时真正生效的是工作流节点里写死的值；运行面板也要读到它。
    const effective = hasDefault ? field.default : workflowValue;
    const hasEffective = effective !== undefined && effective !== null && effective !== "";
    const fallback = hasEffective ? `使用默认：${String(effective)}` : undefined;
    if (field.type === "boolean") {
        return <Select {...base} className="workflow-run__choice" allowClear
            placeholder={hasEffective ? `使用默认：${Boolean(effective) ? "开" : "关"}` : "选择开或关"}
            options={[{ value: "true", label: "开" }, { value: "false", label: "关" }]}
            value={typeof value === "boolean" ? String(value) : undefined}
            onChange={next => onChange(next === undefined ? undefined : next === "true")} />;
    }
    if (field.type === "number") {
        return <InputNumber {...base} className="workflow-run__number" placeholder={fallback}
            value={typeof value === "number" && Number.isFinite(value) ? value : null}
            step={field.step && field.step > 0 ? field.step : undefined} onChange={next => onChange(next ?? undefined)} />;
    }
    if (field.type === "dropdown") {
        const choices = workflowRunChoices(field.options);
        if (choices.length) {
            const defaultChoice = hasEffective ? choices.find(choice => String(choice.value) === String(effective)) ?? choices[0] : undefined;
            return <Select {...base} className="workflow-run__choice" allowClear
                placeholder={defaultChoice ? `使用默认：${defaultChoice.label}` : "选择一项"}
                options={choices} value={choices.find(choice => choice.value === value)?.value} onChange={onChange} />;
        }
    }
    const textValue = typeof value === "string" ? value : "";
    if (field.type === "text") {
        return <Input.TextArea {...base} autoSize={{ minRows: 2, maxRows: 6 }}
            placeholder={hasEffective ? String(effective) : undefined} value={textValue} onChange={event => onChange(event.target.value || undefined)} />;
    }
    // Old imported dropdown definitions may not include an option list.
    return <Input {...base} placeholder={fallback} value={textValue} onChange={event => onChange(event.target.value || undefined)} />;
}

function guessType(node: FlatNode, input: FlatNode["inputs"][number]): WorkflowFieldCfg["type"] {
    if (/^LoadImage$/i.test(node.classType)) return "image";
    if (/^LoadVideo$/i.test(node.classType)) return "video";
    if (/^LoadAudio$/i.test(node.classType)) return "audio";
    // 整链节点（南风等）把媒体槽位做成节点输入：图片1~9 / 视频1~3 / 音频1~3，
    // 值是 '未选择' 占位字符串，靠值类型分不出来，只能按输入名认。
    if (/^(图片|image)/i.test(input.name)) return "image";
    if (/^(视频|video)/i.test(input.name)) return "video";
    if (/^(音频|audio)/i.test(input.name)) return "audio";
    if (input.type === "number") return "number";
    if (input.type === "boolean") return "boolean";
    return "text";
}

export function WorkflowPage() {
    const { name = "" } = useParams();
    return <WorkflowEditor key={name} name={name} />;
}

function WorkflowEditor({ name }: { name: string }) {
    const { message } = AntApp.useApp();
    const [detail, setDetail] = useState<WorkflowDetail | null>(null);
    const [loadError, setLoadError] = useState<string>();
    const [nodes, setNodes] = useState<FlatNode[]>([]);
    const [config, setConfig] = useState<WorkflowDetail["config"] | null>(null);
    const [llmModels, setLlmModels] = useState<Array<{ id: string; qualifiedId: string; channel: string }>>([]);
    const [llmDefault, setLlmDefault] = useState("");
    const [llmProbe, setLlmProbe] = useState("");
    const [llmPreview, setLlmPreview] = useState<{ prompt: string; params: Record<string, unknown>; notes: string; ms: number; error?: string } | null>(null);
    const [llmBusy, setLlmBusy] = useState<"" | "preview" | "fields">("");
    const [dirty, setDirty] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const draftDirty = useRef(false);
    const draftVersion = useRef(0);
    const storing = useRef(false);
    const loadSequence = useRef(0);
    const [saving, setSaving] = useState(false);
    const [search, setSearch] = useSearchParams();
    const requestedTab = search.get("tab");
    const tab = requestedTab === "graph" || requestedTab === "run" || requestedTab === "history" ? requestedTab : "fields";
    const setTab = (next: string) => setSearch(current => {
        const updated = new URLSearchParams(current);
        if (next === "fields") updated.delete("tab");
        else updated.set("tab", next);
        return updated;
    });
    const [grouped, setGrouped] = useState(false);
    const [selectedNode, setSelectedNode] = useState<string | null>(null);
    const [profiles, setProfiles] = useState<RunningHubProfile[]>([]);
    const [values, setValues] = useState<RunInputs>({});
    const [pendingUploads, setPendingUploads] = useState<Set<string>>(() => new Set());
    const setRunValue = (id: string, value?: RunInput) => setValues(current => ({ ...current, [id]: value }));
    const setUploading = (id: string, uploading: boolean) => setPendingUploads(current => {
        const next = new Set(current);
        if (uploading) next.add(id);
        else next.delete(id);
        return next;
    });
    const [task, setTask] = useState<TaskSummary | null>(null);
    const [running, setRunning] = useState(false);
    const [history, setHistory] = useState<RunSummary[]>([]);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [dragOverId, setDragOverId] = useState<string | null>(null);
    const [coverage, setCoverage] = useState<{ supported: string[]; missing: string[] } | null>(null);
    const dragIdRef = useRef<string | null>(null);

    const refreshCoverage = useCallback((target: string) => {
        api.standardFields(target)
            .then((result) => setCoverage({ supported: result.supported, missing: result.missing }))
            .catch(() => setCoverage(null));
    }, []);

    // Graph/LoRA refreshes may complete while the operator is editing fields.
    // Refresh the graph regardless, but only replace a clean configuration.
    const load = useCallback(async () => {
        const request = ++loadSequence.current;
        setLoadError(undefined);
        try {
            const [loadedDetail, loadedNodes] = await Promise.all([api.workflow(name), api.nodes(name)]);
            const raw = loadedDetail.workflow as { nodes?: unknown };
            const graph = Array.isArray(raw.nodes)
                ? ((await api.convertGraph(loadedDetail.workflow).catch(() => null))?.workflow as Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }> | null)
                : (loadedDetail.workflow as Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>);
            if (request !== loadSequence.current) return;
            setDetail(loadedDetail);
            setNodes(loadedNodes.nodes);
            if (!draftDirty.current) {
                const defaults = graph ? derivedConfigDefaults(loadedDetail.config, graph) : null;
                setConfig({
                    ...loadedDetail.config,
                    ...(defaults?.outputNodes ? { outputNodes: defaults.outputNodes } : {}),
                    ...(defaults?.previewNodeId ? { previewNodeId: defaults.previewNodeId } : {}),
                });
            }
            refreshCoverage(name);
        } catch (error) {
            if (request === loadSequence.current) {
                setLoadError((error as Error).message);
                message.error((error as Error).message);
            }
        }
    }, [name, message, refreshCoverage]);

    const withSavedConfig = async (operation: () => Promise<void>) => {
        const blocked = workflowDraftBlockReason(draftDirty.current, storing.current);
        if (blocked) { message.warning(blocked); return; }
        storing.current = true;
        setRefreshing(true);
        try {
            await operation();
        } catch (error) {
            message.error((error as Error).message);
        } finally {
            storing.current = false;
            setRefreshing(false);
        }
    };

    const fillStandardFields = () => withSavedConfig(async () => {
        const result = await api.fillStandardFields(name);
        setCoverage({ supported: result.supported, missing: result.missing });
        await load();
        const roles = (result.added ?? []).map((item) => item.role);
        message.success(roles.length ? `补齐 ${roles.length} 个字段：${roles.join(" / ")}` : "图里没有可补的标准输入");
    });

    const autoDetectStandardFields = () => withSavedConfig(async () => {
        const result = await api.detectStandardFields(name, true);
        setCoverage({ supported: result.supported, missing: result.missing });
        await load();
        message.success(`已按识别结果绑定标准角色（${result.roles.filter((role) => role.bound).length} 个）`);
    });

    const loadHistory = useCallback(() => {
        setHistoryLoading(true);
        api.runs({ model: name, limit: 50 })
            .then((value) => setHistory(value.data))
            .catch((error: Error) => message.error(error.message))
            .finally(() => setHistoryLoading(false));
    }, [name, message]);

    useEffect(() => {
        void load();
        return () => { loadSequence.current++; };
    }, [load]);
    useEffect(() => {
        api.runningHubProfiles()
            .then((value) => setProfiles(value.data))
            .catch(() => setProfiles([]));
    }, []);
    useEffect(() => {
        if (tab === "history") loadHistory();
    }, [tab, loadHistory]);

    useEffect(() => {
        api.llmState()
            .then((value) => {
                setLlmModels(value.models);
                setLlmDefault(value.settings.defaultModel);
            })
            .catch(() => undefined);
    }, []);

    const update = (change: Partial<WorkflowDetail["config"]>) => {
        draftVersion.current++;
        draftDirty.current = true;
        setConfig((current) => (current ? { ...current, ...change } : current));
        setDirty(true);
    };
    const runLlmPreview = () => {
        const blocked = workflowDraftBlockReason(draftDirty.current, storing.current);
        if (blocked) { message.warning(blocked); return; }
        if (!llmProbe.trim()) { message.warning("先写一段提示词再试跑"); return; }
        setLlmBusy("preview");
        api.llmPreview(name, { prompt: llmProbe.trim(), ...(config?.llm?.model ? { model: config.llm.model } : {}) })
            .then((value) => {
                const compiled = value.compiled;
                const displayParams = value.paramsByDisplayName;
                setLlmPreview({
                    prompt: compiled.prompt,
                    params: displayParams && Object.keys(displayParams).length ? displayParams : compiled.params,
                    notes: compiled.notes,
                    ms: compiled.llm?.ms ?? 0,
                    ...(compiled.llm?.error ? { error: compiled.llm.error } : {}),
                });
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLlmBusy(""));
    };

    const runLlmFields = () => {
        const blocked = workflowDraftBlockReason(draftDirty.current, storing.current);
        if (blocked) { message.warning(blocked); return; }
        setLlmBusy("fields");
        api.llmFields(name, { ...(config?.llm?.model ? { model: config.llm.model } : {}) })
            .then((value) => {
                if (value.llm?.error) { message.error(`分析失败：${value.llm.error}`); return; }
                if (!value.fields.length) { message.info("模型没给出新字段"); return; }
                Modal.confirm({
                    title: `LLM 建议 ${value.fields.length} 个字段（${value.llm?.ms ?? 0}ms）`,
                    width: 720,
                    content: (
                        <PrefTable tableKey="workflowpage-1"
                            size="small"
                            rowKey={(row) => `${row.node}.${row.input}`}
                            pagination={false}
                            scroll={{ x: "max-content" }}
                            dataSource={value.fields}
                            columns={[
                                { title: "节点", dataIndex: "node", width: 80 },
                                { title: "输入", dataIndex: "input", width: 140 },
                                { title: "名称", dataIndex: "name", width: 110 },
                                { title: "类型", dataIndex: "type", width: 90 },
                                { title: "角色", dataIndex: "role", width: 110, render: (role?: string) => role ?? "—" },
                                { title: "理由", dataIndex: "reason", ellipsis: true },
                            ]}
                        />
                    ),
                    okText: "应用这些字段",
                    onOk: () => withSavedConfig(async () => {
                        const applied = await api.llmFields(name, { ...(config?.llm?.model ? { model: config.llm.model } : {}), apply: true });
                        await load();
                        message.success(`已加入 ${applied.added ?? 0} 个字段，当前共 ${applied.fieldCount ?? 0} 个`);
                    }),
                });
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLlmBusy(""));
    };

    const updateField = (index: number, change: Partial<WorkflowFieldCfg>) => {
        if (!config) return;
        update({ fields: config.fields.map((field, at) => (at === index ? { ...field, ...change } : field)) });
    };

    /** 字段绑定的节点输入在工作流里写死的值：默认留空时真正生效的值。 */
    const workflowValueOf = (field: WorkflowFieldCfg): string | number | boolean | undefined =>
        nodes.find((node) => node.id === field.node)?.inputs.find((input) => input.name === field.input)?.value;

    /**
     * 字段默认值控件。
     *
     * 数字类型不能走「受控字符串 + Number()」：敲 `0.65` 的过程中 `Number("0.") === 0`，
     * 输入框被回写成 "0"，小数点当场被吃掉 —— 实测打进 0.65 得到的是 65，
     * 表现就是「默认值设不进去」。交给 InputNumber 自己维护输入缓冲，
     * 只在值合法时把数字写回配置。
     */
    const defaultValueInput = (field: WorkflowFieldCfg, index: number, placeholder = "留空则用工作流里的值") => {
        const graphValue = workflowValueOf(field);
        const hasExplicit = field.default !== undefined && field.default !== null && field.default !== "";
        const effectivePlaceholder = hasExplicit || graphValue === undefined
            ? placeholder
            : `${placeholder ? `${placeholder}：` : ""}工作流值 ${String(graphValue)}`;
        if (field.type === "boolean") {
            return <Switch size="small" checked={field.default === true} onChange={(checked) => updateField(index, { default: checked })} />;
        }
        if (field.type === "image" || field.type === "video" || field.type === "audio") {
            return <MediaPicker kind={field.type} value={typeof field.default === "string" ? field.default : undefined} onChange={(value) => updateField(index, { default: value })} />;
        }
        const choices = readFieldOptions(field.options);
        if (field.type === "dropdown" && choices.length) {
            return (
                <Select
                    size="small"
                    style={{ width: "100%" }}
                    allowClear
                    placeholder={effectivePlaceholder || "默认选项"}
                    value={field.default === undefined || field.default === null ? undefined : String(field.default)}
                    onChange={(value) => updateField(index, { default: value })}
                    options={choices.map((value) => ({ value: String(value), label: String(value) }))}
                />
            );
        }
        // 前端类型表里没有 slider，但引擎侧允许；用字符串比较兼容两种来源
        if (field.type === "number" || (field.type as string) === "slider") {
            const numeric = typeof field.default === "number"
                ? field.default
                : field.default === undefined || field.default === null || field.default === ""
                    ? undefined
                    : Number(field.default);
            return (
                <InputNumber
                    size="small"
                    style={{ width: "100%" }}
                    placeholder={effectivePlaceholder}
                    value={Number.isFinite(numeric as number) ? numeric as number : undefined}
                    step={field.step ?? 0.01}
                    min={field.min}
                    max={field.max}
                    onChange={(value) => updateField(index, { default: typeof value === "number" ? value : undefined })}
                />
            );
        }
        return (
            <Input
                size="small"
                placeholder={effectivePlaceholder}
                value={field.default === undefined || field.default === null ? "" : String(field.default)}
                onChange={(event) => updateField(index, { default: event.target.value })}
            />
        );
    };

    const moveField = (index: number, delta: number) => {
        if (!config) return;
        const target = index + delta;
        if (target < 0 || target >= config.fields.length) return;
        const next = [...config.fields];
        [next[index], next[target]] = [next[target], next[index]];
        update({ fields: next });
    };

    /** 类型建议：字段声明的类型和它指向的节点输入明显不符时给个提醒（不改数据，只提示）。 */
    const suggestOf = (field: WorkflowFieldCfg): string | null => {
        const node = nodes.find((item) => item.id === field.node);
        const input = node?.inputs.find((entry) => entry.name === field.input);
        const guess = node && input ? guessType(node, input) : null;
        if (!guess) return null;
        const media = ["image", "video", "audio"];
        if (media.includes(field.type) && !media.includes(guess)) return `建议 ${guess}`;
        if (!media.includes(field.type) && media.includes(guess)) return `建议 ${guess}`;
        if (field.type === "number" && guess !== "number") return `建议 ${guess}`;
        return null;
    };

    const nodeOptions = useMemo(() => nodes.map((node) => ({ value: node.id, label: `${node.id} · ${node.classType}${node.title ? ` (${node.title})` : ""}` })), [nodes]);
    const mappedInputs = useMemo(() => {
        const map: Record<string, string> = {};
        for (const field of config?.fields ?? []) {
            for (const nodeId of String(field.node).split(",").map((id) => id.trim())) {
                if (nodeId) map[`${nodeId}::${field.input}`] = field.id;
            }
        }
        return map;
    }, [config]);

    const groupedFields = useMemo(() => {
        if (!config) return [];
        const order: string[] = [];
        const map = new Map<string, WorkflowFieldCfg[]>();
        for (const field of config.fields) {
            for (const nodeId of String(field.node).split(",").map((id) => id.trim())) {
                if (!map.has(nodeId)) {
                    map.set(nodeId, []);
                    order.push(nodeId);
                }
                const bucket = map.get(nodeId) as WorkflowFieldCfg[];
                if (!bucket.includes(field)) bucket.push(field);
            }
        }
        return order.map((nodeId) => ({ nodeId, fields: map.get(nodeId) as WorkflowFieldCfg[] }));
    }, [config]);

    const addField = (node: FlatNode, input: FlatNode["inputs"][number]) => {
        if (!config) return;
        if (mappedInputs[`${node.id}::${input.name}`]) return;
        const sameNode = config.fields.filter((field) => field.node === node.id).length;
        const field: WorkflowFieldCfg = {
            id: `${node.classType}_${input.name}${sameNode ? `_${sameNode + 1}` : ""}`,
            name: input.name,
            node: node.id,
            input: input.name,
            type: guessType(node, input),
            ...(typeof input.value === "string" || typeof input.value === "number" || typeof input.value === "boolean" ? { default: input.value } : {}),
            ...(PROMPT_HINT.test(input.name) || PROMPT_HINT.test(node.classType) ? { isPrompt: true } : {}),
        };
        update({ fields: [...config.fields, field] });
        message.success(`已把 ${node.id}.${input.name} 设为字段`);
    };

    const removeFieldOf = (fieldId: string) => update({ fields: (config?.fields ?? []).filter((field) => field.id !== fieldId) });

    const save = async () => {
        if (!config || storing.current || !draftDirty.current) return;
        const snapshot = draftVersion.current;
        storing.current = true;
        setSaving(true);
        try {
            await api.saveConfig(name, config);
            if (draftVersion.current === snapshot) {
                draftDirty.current = false;
                setDirty(false);
            }
            await load();
            message.success(draftDirty.current ? "上一版已保存，后续改动仍未保存" : "配置已保存");
        } catch (error) {
            message.error((error as Error).message);
        } finally {
            storing.current = false;
            setSaving(false);
        }
    };

    const run = () => {
        if (!config || running || pendingUploads.size) return;
        const blocked = workflowDraftBlockReason(draftDirty.current, storing.current);
        if (blocked) { message.warning(blocked); return; }
        const { values: fields } = workflowRunValues(config.fields, values);
        setRunning(true);
        api.run(name, fields)
            .then((started) => {
                message.success(`已提交 ${started.taskId.slice(0, 8)}`);
                return started.taskId;
            })
            .then((taskId) => {
                const timer = setInterval(() => {
                    api.task(taskId)
                        .then((state) => {
                            setTask(state);
                            if (["succeeded", "failed", "cancelled"].includes(state.status)) {
                                clearInterval(timer);
                                setRunning(false);
                                if (state.status === "succeeded") message.success("执行完成");
                                else message.error(state.error || `任务${state.status}`);
                            }
                        })
                        .catch(() => {
                            clearInterval(timer);
                            setRunning(false);
                        });
                }, 1500);
            })
            .catch((error: Error) => {
                message.error(error.message);
                setRunning(false);
            });
    };

    if (!detail || !config) return loadError ? <Alert showIcon type="warning"
        message="无法读取指定工作流" description={<Space direction="vertical"><Typography.Text>{name}</Typography.Text>
            <Typography.Text>{loadError}</Typography.Text></Space>}
        action={<Space><Button onClick={load}>重试</Button><Link to={libraryReturnPath(search)}>返回工作流库</Link></Space>} />
        : <Alert type="info" message="读取中…" />;

    const activeNode = nodes.find((node) => node.id === selectedNode) ?? null;

    /**
     * 图里点中节点 → 就地配字段：直接改值、类型、标准角色，不用再切到「字段」页签。
     * 画布那套「点节点改字段」的等价物。
     */
    const nodePanel = activeNode ? (
        <Card
            size="small"
            title={
                <Space size={6} wrap>
                    <Tag>{activeNode.id}</Tag>
                    <Typography.Text strong>{activeNode.classType}</Typography.Text>
                    {activeNode.outputLike ? <Tag color="green">输出</Tag> : null}
                </Space>
            }
            extra={
                <Button size="small" type="text" onClick={() => setSelectedNode(null)}>
                    收起
                </Button>
            }
            style={{ position: "sticky", top: 12, maxHeight: "calc(100vh - 220px)", overflow: "auto" }}
        >
            {(() => {
                const editable = activeNode.inputs.filter((input) => input.type !== "link");
                if (!editable.length) {
                    return <Empty description="这个节点的输入都来自连线，没有可覆写的常量" image={Empty.PRESENTED_IMAGE_SIMPLE} />;
                }
                return (
                    <Space direction="vertical" size={10} style={{ width: "100%" }}>
                        {editable.map((input) => {
                            const index = config.fields.findIndex((field) => field.node === activeNode.id && field.input === input.name);
                            const field = index >= 0 ? config.fields[index] : null;
                            if (!field) {
                                return (
                                    <div key={input.name} style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
                                        <Space size={6} style={{ minWidth: 0 }}>
                                            <Typography.Text code>{input.name}</Typography.Text>
                                            <Typography.Text type="secondary" style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 210 }} title={String(input.value ?? "")}>
                                                {input.type}
                                                {input.value !== undefined ? ` = ${String(input.value)}` : ""}
                                            </Typography.Text>
                                        </Space>
                                        <Button size="small" onClick={() => addField(activeNode, input)}>
                                            设为字段
                                        </Button>
                                    </div>
                                );
                            }
                            return (
                                <div key={input.name} style={{ border: "1px solid var(--ant-color-border, #303030)", borderRadius: 6, padding: 8 }}>
                                    <Space size={6} style={{ width: "100%", justifyContent: "space-between" }}>
                                        <Space size={6}>
                                            <Typography.Text code>{input.name}</Typography.Text>
                                            <Tag color="blue">字段</Tag>
                                            {field.isPrompt ? <Tag color="gold">提示词</Tag> : null}
                                            {(() => {
                                                const graphValue = workflowValueOf(field);
                                                const blank = field.default === undefined || field.default === null || field.default === "";
                                                return graphValue !== undefined && blank ? (
                                                    <Tag
                                                        color="cyan"
                                                        style={{ cursor: "pointer" }}
                                                        title="点击把工作流里的值写入默认值"
                                                        onClick={() => updateField(index, { default: graphValue })}
                                                    >
                                                        工作流值：{String(graphValue)}
                                                    </Tag>
                                                ) : null;
                                            })()}
                                        </Space>
                                        <Button size="small" type="text" danger onClick={() => removeFieldOf(field.id)}>
                                            移除
                                        </Button>
                                    </Space>
                                    <Space direction="vertical" size={4} style={{ width: "100%", marginTop: 6 }}>
                                        <Input
                                            size="small"
                                            addonBefore="名称"
                                            placeholder="显示名"
                                            value={field.name ?? ""}
                                            onChange={(event) => updateField(index, { name: event.target.value })}
                                        />
                                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                            类型 / 标准角色（OpenAI 参数映射）
                                        </Typography.Text>
                                        <Space.Compact style={{ width: "100%" }}>
                                            <Select
                                                size="small"
                                                style={{ width: 160 }}
                                                value={field.type}
                                                onChange={(type) => updateField(index, { type })}
                                                options={FIELD_TYPES.map((value) => ({ value, label: value }))}
                                            />
                                            <Select
                                                size="small"
                                                allowClear
                                                style={{ flex: 1 }}
                                                placeholder="标准角色（OpenAI 参数）"
                                                value={field.role || undefined}
                                                onChange={(role: string | undefined) => updateField(index, standardRoleEdit(role))}
                                                options={ROLE_OPTIONS.map((option) => ({ value: option.value, label: option.param ? `${option.label} · ${option.param}` : option.label }))}
                                            />
                                        </Space.Compact>
                                        {field.type === "boolean" ? (
                                            <Space size={6}>
                                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>默认值</Typography.Text>
                                                {defaultValueInput(field, index, "默认值（留空则用工作流里的值）")}
                                            </Space>
                                        ) : defaultValueInput(field, index, "默认值（留空则用工作流里的值）")}
                                        <Space size={12} wrap>
                                            <Checkbox checked={field.isPrompt === true} onChange={(event) => updateField(index, { isPrompt: event.target.checked })}>
                                                作为提示词
                                            </Checkbox>
                                            <Checkbox checked={field.required === true} onChange={(event) => updateField(index, { required: event.target.checked })}>
                                                必填
                                            </Checkbox>
                                            <Checkbox checked={field.optionalWhenEmpty === true} onChange={(event) => updateField(index, { optionalWhenEmpty: event.target.checked })}>
                                                空则剪枝
                                            </Checkbox>
                                        </Space>
                                    </Space>
                                </div>
                            );
                        })}
                    </Space>
                );
            })()}
        </Card>
    ) : null;

    // 扫描加载节点补媒体字段（画布同款）：本地导入的流常常没配字段，运行页签就是空的。
    // 注意节点图两种格式：UI 图（nodes 数组）要先经 /convert-graph 转成 API 图才能按 class_type 扫。
    const autoDetectMediaFields = () => {
        const run = (graph: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>) => {
            const counters = { image: 0, video: 0, audio: 0 };
            const suggested: WorkflowFieldCfg[] = [];
            for (const [nodeId, node] of Object.entries(graph ?? {})) {
                const cls = String(node?.class_type ?? "");
                let type: WorkflowFieldCfg["type"] | null = null;
                let input = "";
                if (cls === "LoadImage") {
                    type = "image";
                    input = "image";
                } else if (cls === "LoadAudio") {
                    type = "audio";
                    input = "audio";
                } else if (/(?:^|_)LoadVideo/.test(cls)) {
                    type = "video";
                    input = "video";
                }
                if (!type) continue;
                counters[type as "image" | "video" | "audio"] += 1;
                suggested.push({
                    id: `f_auto_${nodeId}_${input}`,
                    node: nodeId,
                    input,
                    name: type === "image" ? `参考图 ${counters.image}` : type === "video" ? `参考视频 ${counters.video}` : `参考音频 ${counters.audio}`,
                    type,
                });
            }
            const seen = new Set(config.fields.map((field) => `${field.node}::${field.input}`));
            const added = suggested.filter((field) => !seen.has(`${field.node}::${field.input}`));
            if (!added.length) {
                message.info(suggested.length ? "媒体节点都已经有字段了" : "这份图里没找到媒体加载节点");
                return;
            }
            update({ fields: [...config.fields, ...added] });
            message.success(`已补 ${added.length} 个媒体字段`);
        };

        if (Array.isArray((detail.workflow as { nodes?: unknown }).nodes)) {
            api.convertGraph(detail.workflow)
                .then((converted) => run(converted.workflow as Record<string, { class_type?: string }>))
                .catch((error: Error) => message.error(`转换节点图失败：${error.message}`));
            return;
        }
        run(detail.workflow as Record<string, { class_type?: string }>);
    };

    const fieldsTable = (
        <PrefTable<WorkflowFieldCfg> tableKey="workflowpage-2"
            size="small"
            rowKey={(field, index) => `${field.id}-${index}`}
            dataSource={config.fields}
            scroll={{ x: "max-content" }}
            pagination={false}
            expandable={{
                expandedRowRender: (field, index) => (
                    <Space wrap size={12}>
                        <Space size={4}>
                            <Typography.Text type="secondary">最小</Typography.Text>
                            <InputNumber size="small" style={{ width: 90 }} value={field.min} onChange={(value) => updateField(index, { min: value ?? undefined })} />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">最大</Typography.Text>
                            <InputNumber size="small" style={{ width: 90 }} value={field.max} onChange={(value) => updateField(index, { max: value ?? undefined })} />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">步长</Typography.Text>
                            <InputNumber size="small" style={{ width: 80 }} value={field.step} onChange={(value) => updateField(index, { step: value ?? undefined })} />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">选项</Typography.Text>
                            <Input
                                size="small"
                                style={{ width: 260 }}
                                placeholder="逗号分隔，dropdown 用"
                                value={readFieldOptions(field.options).join(",")}
                                onChange={(event) => updateField(index, { options: event.target.value.split(",").map((item) => item.trim()).filter(Boolean) })}
                            />
                        </Space>
                        <Checkbox checked={field.randomEnabled === true} onChange={(event) => updateField(index, { randomEnabled: event.target.checked })}>
                            默认随机（seed 类字段）
                        </Checkbox>
                    </Space>
                ),
            }}
            columns={[
                { title: "字段 id", width: 150, render: (_, field, index) => <Input size="small" value={field.id} onChange={(event) => updateField(index, { id: event.target.value })} /> },
                { title: "显示名", width: 140, render: (_, field, index) => <Input size="small" value={field.name ?? ""} onChange={(event) => updateField(index, { name: event.target.value })} /> },
                {
                    title: "类型",
                    width: 110,
                    render: (_, field, index) => <Select size="small" style={{ width: "100%" }} value={field.type} onChange={(type) => updateField(index, { type })} options={FIELD_TYPES.map((value) => ({ value, label: value }))} />,
                },
                {
                    title: "标准角色",
                    width: 132,
                    render: (_, field, index) => (
                        <Select
                            size="small"
                            allowClear
                            style={{ width: "100%" }}
                            placeholder="未绑定"
                            value={field.role || undefined}
                            onChange={(role: string | undefined) => updateField(index, standardRoleEdit(role))}
                            options={ROLE_OPTIONS.map((option) => ({ value: option.value, label: option.param ? `${option.label} · ${option.param}` : option.label }))}
                        />
                    ),
                },
                {
                    title: "节点.输入",
                    width: 210,
                    render: (_, field, index) => (
                        <Space.Compact>
                            <Select size="small" style={{ width: 92 }} value={field.node} onChange={(node) => updateField(index, { node })} options={nodeOptions} showSearch optionFilterProp="label" />
                            <Select
                                size="small"
                                style={{ width: 112 }}
                                value={field.input}
                                onChange={(input) => updateField(index, { input })}
                                options={(nodes.find((item) => item.id === field.node)?.inputs ?? []).filter((entry) => entry.type !== "link").map((entry) => ({ value: entry.name, label: entry.name }))}
                            />
                        </Space.Compact>
                    ),
                },
                {
                    title: "默认值",
                    render: (_, field, index) => defaultValueInput(field, index, ""),
                },
                {
                    title: "派生公式",
                    width: 120,
                    render: (_, field, index) => {
                        const derive = field.derive;
                        const setDerive = (next?: { from: string[]; expr: string }) => updateField(index, { derive: next });
                        const editor = (
                            <Space direction="vertical" size={6} style={{ width: 320 }}>
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                    由标准参数算出本字段值；留空=不派生。变量只能取 from 里的角色。
                                </Typography.Text>
                                <Select
                                    size="small"
                                    mode="multiple"
                                    style={{ width: "100%" }}
                                    placeholder="依赖的标准角色（from）"
                                    value={derive?.from ?? []}
                                    onChange={(from: string[]) => setDerive({ from, expr: derive?.expr ?? "" })}
                                    options={DERIVE_ROLES.map((value) => ({ value, label: value }))}
                                />
                                <Input
                                    size="small"
                                    placeholder="公式，如 round(duration*fps)"
                                    value={derive?.expr ?? ""}
                                    onChange={(event) => {
                                        const expr = event.target.value;
                                        setDerive(expr ? { from: derive?.from ?? [], expr } : undefined);
                                    }}
                                />
                                <Select
                                    size="small"
                                    style={{ width: "100%" }}
                                    placeholder="插入常用公式"
                                    value={undefined}
                                    onChange={(expr: string) => {
                                        const example = DERIVE_EXAMPLES.find((item) => item.expr === expr);
                                        if (example) setDerive({ from: example.from, expr: example.expr });
                                    }}
                                    options={DERIVE_EXAMPLES.map((item) => ({ value: item.expr, label: item.label }))}
                                />
                                <Button size="small" danger disabled={!derive} onClick={() => setDerive(undefined)}>清除</Button>
                            </Space>
                        );
                        return (
                            <Popover content={editor} title="派生公式" trigger="click" placement="bottomRight">
                                {derive?.expr ? (
                                    <Tag color="blue" style={{ cursor: "pointer", margin: 0 }}>{derive.expr}</Tag>
                                ) : (
                                    <Button size="small" type="dashed" style={{ fontSize: 12 }}>＋派生</Button>
                                )}
                            </Popover>
                        );
                    },
                },
                {
                    title: "建议",
                    width: 78,
                    render: (_, field) => {
                        const hint = suggestOf(field);
                        return hint ? <Tag color="orange">{hint}</Tag> : <Typography.Text type="secondary">—</Typography.Text>;
                    },
                },
                { title: "提示词", width: 70, render: (_, field, index) => <Checkbox checked={field.isPrompt === true} onChange={(event) => updateField(index, { isPrompt: event.target.checked })} /> },
                { title: "必填", width: 60, render: (_, field, index) => <Checkbox checked={field.required === true} onChange={(event) => updateField(index, { required: event.target.checked })} /> },
                { title: "空则剪枝", width: 84, render: (_, field, index) => <Checkbox checked={field.optionalWhenEmpty === true} onChange={(event) => updateField(index, { optionalWhenEmpty: event.target.checked })} /> },
                {
                    title: "顺序",
                    width: 96,
                    render: (_, __, index) => (
                        <Space size={0}>
                            <Button size="small" type="text" disabled={index === 0} onClick={() => moveField(index, -1)}>
                                ↑
                            </Button>
                            <Button size="small" type="text" disabled={index === config.fields.length - 1} onClick={() => moveField(index, 1)}>
                                ↓
                            </Button>
                        </Space>
                    ),
                },
                {
                    title: "",
                    width: 60,
                    render: (_, __, index) => (
                        <Button size="small" type="link" danger onClick={() => update({ fields: config.fields.filter((_, at) => at !== index) })}>
                            删除
                        </Button>
                    ),
                },
            ]}
        />
    );

    const { missingFields } = workflowRunValues(config.fields, values);
    const requiredMissingCount = missingFields.length;
    const configBlocked = workflowDraftBlockReason(dirty, saving || refreshing);

    const runPanel = (
        <Space direction="vertical" size={10} style={{ width: "100%" }}>
            <div className="run-toolbar">
                <span className="list-toolbar__count" role="status">
                    {config.fields.length} 个字段{requiredMissingCount ? ` · ${requiredMissingCount} 个必填未填` : " · 必填已填齐"}
                    {pendingUploads.size ? ` · 上传中：${pendingUploads.size}` : ""}
                </span>
                <span className="grow" />
                <Button type="primary" icon={<PlayCircleOutlined />} loading={running} disabled={Boolean(configBlocked) || pendingUploads.size > 0} onClick={run}>
                    执行
                </Button>
            </div>
            {configBlocked ? <Alert type="info" showIcon message={configBlocked} /> : null}
            {config.fields.length === 0 ? (
                <Alert
                    type="warning"
                    message="这个工作流还没配字段"
                    description={
                        <Space>
                            <span>先去「字段」页签加，或者让引擎扫一遍图里的媒体加载节点。</span>
                            <Button size="small" onClick={autoDetectMediaFields}>
                                自动识别媒体字段
                            </Button>
                        </Space>
                    }
                />
            ) : null}
            {groupRunFields(config.fields).map((group) => (
                <div key={group.key} className="run-group">
                    <div className="run-group-title">{group.label}</div>
                    <Space direction="vertical" size={6} style={{ width: "100%" }}>
                        {group.fields.map((field) =>
                            group.key === "media" ? (
                                <div
                                    key={field.id}
                                    className={`run-media-row ${dragOverId === field.id ? "drag-over" : ""}`}
                                    draggable
                                    title="拖动调整媒体字段的显示顺序，不改变字段绑定的节点"
                                    onDragStart={(event) => {
                                        dragIdRef.current = field.id;
                                        event.dataTransfer.effectAllowed = "move";
                                    }}
                                    onDragOver={(event) => {
                                        event.preventDefault();
                                        event.dataTransfer.dropEffect = "move";
                                        if (dragIdRef.current && dragIdRef.current !== field.id) setDragOverId(field.id);
                                    }}
                                    onDragLeave={() => setDragOverId((current) => (current === field.id ? null : current))}
                                    onDrop={(event) => {
                                        event.preventDefault();
                                        const fromId = dragIdRef.current;
                                        dragIdRef.current = null;
                                        setDragOverId(null);
                                        if (!fromId || fromId === field.id) return;
                                        const ids = config.fields.filter((item) => MEDIA_TYPES.includes(item.type)).map((item) => item.id);
                                        update({ fields: reorderMediaFields(config.fields, moveMediaId(ids, fromId, field.id)) });
                                    }}
                                    onDragEnd={() => {
                                        dragIdRef.current = null;
                                        setDragOverId(null);
                                    }}
                                >
                                    <span className="run-media-grip" aria-hidden="true">⋮⋮</span>
                                    <Space size={6} wrap>
                                        <Typography.Text type="secondary">{field.name || field.id}</Typography.Text>
                                        {field.required ? <span className="req">*</span> : null}
                                        <MediaPicker
                                            name={field.name || field.id}
                                            kind={field.type as "image" | "video" | "audio"}
                                            value={typeof values[field.id] === "string" ? values[field.id] as string : undefined}
                                            onLoading={uploading => setUploading(field.id, uploading)}
                                            onChange={url => setRunValue(field.id, url)}
                                        />
                                    </Space>
                                </div>
                            ) : (
                                <div key={field.id} className="workflow-run__field">
                                    <Typography.Text type="secondary">
                                        {field.name || field.id}{field.required ? <span className="req" aria-hidden="true">*</span> : null}
                                    </Typography.Text>
                                    <RunFieldControl field={field} value={values[field.id]} workflowValue={workflowValueOf(field)} onChange={value => setRunValue(field.id, value)} />
                                </div>
                            ),
                        )}
                    </Space>
                </div>
            ))}
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                拖动可调整媒体字段的显示顺序，保存后生效。每项媒体仍传给它绑定的节点；要交换参考图，请更换对应字段的图片。
            </Typography.Text>
            {task ? (
                <Space direction="vertical" size={6} style={{ width: "100%" }}>
                    <Space>
                        <Tag color={task.status === "succeeded" ? "green" : task.status === "failed" ? "red" : "blue"}>{task.status}</Tag>
                        <Typography.Text type="secondary">{task.id}</Typography.Text>
                        {["queued", "running"].includes(task.status) ? (
                            <Button size="small" icon={<StopOutlined />} onClick={() => api.cancelTask(task.id).catch((error: Error) => message.error(error.message))}>
                                取消
                            </Button>
                        ) : null}
                    </Space>
                    <Progress percent={Math.round((task.progress ?? 0) * 100)} size="small" />
                    {task.error ? <Alert type="error" message={task.error} /> : null}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                        {(task.media ?? []).map((media) => {
                            const url = mediaUrl(media.url);
                            const isImage = /\.(png|jpe?g|webp|gif)$/i.test(media.filename ?? media.url) || (media.mime_type ?? "").startsWith("image/");
                            const isVideo = /\.(mp4|webm|mov)$/i.test(media.filename ?? media.url) || (media.mime_type ?? "").startsWith("video/");
                            const isAudio = /\.(wav|mp3|flac|ogg)$/i.test(media.filename ?? media.url) || (media.mime_type ?? "").startsWith("audio/");
                            return (
                                <div key={media.url} style={{ border: "1px solid #2a2f3a", borderRadius: 8, padding: 6, background: "#0d0f13" }}>
                                    {isImage ? <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={media.filename ?? ""} style={{ maxWidth: 220, maxHeight: 160, display: "block" }} /></a> : null}
                                    {isVideo ? <video src={url} controls style={{ maxWidth: 240, display: "block" }} /> : null}
                                    {isAudio ? <audio src={url} controls style={{ width: 240, display: "block" }} /> : null}
                                    <Space size={6} style={{ marginTop: 4 }}>
                                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>{media.filename ?? "产物"}</Typography.Text>
                                        <a href={url} download={media.filename ?? undefined} target="_blank" rel="noreferrer">
                                            <Typography.Text style={{ fontSize: 12 }}>下载</Typography.Text>
                                        </a>
                                    </Space>
                                </div>
                            );
                        })}
                    </div>
                </Space>
            ) : null}
        </Space>
    );

    const syncFromComfy = () => withSavedConfig(async () => {
        await api.syncFromComfy(name);
        await load();
        message.success("已从 ComfyUI 重新读取节点图");
    });

    const openInComfy = () =>
        api
            .openInComfy(name)
            .then((result) => {
                // 推送成功 = 已经在开着的 ComfyUI 里载入了，不用再开标签页（与画布一致）
                if (result.ok && result.pushed) {
                    message.success(`已在 ComfyUI 客户端打开：${result.file}`);
                    return;
                }
                if (result.url) window.open(result.url, "_blank", "noopener");
                if (result.ok && result.written) {
                    message.info(`已写入 ${result.file}（${result.pushError ?? "未推送"}），在 ComfyUI 里 File → Load 载入`);
                    return;
                }
                message.warning(result.error ?? "打开失败");
            })
            .catch((error: Error) => message.error(error.message));

    return (
        <ConfigProvider componentDisabled={refreshing}>
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Space size={8} wrap>
                        <Link className="ant-btn ant-btn-sm" to={libraryReturnPath(search)}>
                            <ArrowLeftOutlined /> <span>返回工作流库</span>
                        </Link>
                        <Typography.Title level={4} style={{ margin: 0 }}>
                            {detail.config.title || name}
                        </Typography.Title>
                        {detail.source ? (
                            <Tooltip title={`${detail.source.instance} · ${detail.source.relativePath}`}>
                                <Tag color={detail.source.syncState && syncStatusMeta[detail.source.syncState].color}>
                                    {detail.source.syncState ? syncStatusMeta[detail.source.syncState].label : "未对比原文件"}
                                </Tag>
                            </Tooltip>
                        ) : null}
                        {dirty ? <Tag color="orange">未保存</Tag> : null}
                    </Space>
                    <Typography.Text type="secondary" style={{ display: "block", marginTop: 4 }} copyable={{ text: name }}>
                        {name} · {nodes.length} 个节点 · {config.fields.length} 个字段
                    </Typography.Text>
                </div>
                <Space size={6} wrap>
                    {detail.source ? (
                        <Button icon={<SyncOutlined />} onClick={syncFromComfy} disabled={Boolean(configBlocked) || detail.source.syncState === "missing" || detail.source.syncState === "unavailable"} title={configBlocked ?? "从本机 ComfyUI 的工作流文件重新读取节点图"}>
                            从 ComfyUI 同步
                        </Button>
                    ) : null}
                    {detail.telaConvertible ? <TelaConversionButton key={name} name={name} dirty={dirty} /> : null}
                    <Button icon={<ExportOutlined />} onClick={openInComfy} title="把这份节点图写进 ComfyUI 并在浏览器里打开">
                        在 ComfyUI 打开
                    </Button>
                    <Button icon={<ReloadOutlined />} disabled={Boolean(configBlocked)} title={configBlocked} onClick={() => withSavedConfig(load)}>
                        重新读取
                    </Button>
                    <Button type="primary" icon={<SaveOutlined />} disabled={!dirty || refreshing} loading={saving} onClick={save}>
                        保存配置
                    </Button>
                </Space>
            </div>

            {tab !== "run" && <>
            <Card size="small" title="基本配置" extra={<Typography.Text type="secondary" style={{ fontSize: 11 }}>改动后点右上「保存配置」生效</Typography.Text>}>
                <div className="config-grid">
                    <div className="field">
                        <div className="field__label">标题</div>
                        <Input id="cfg-title" value={config.title ?? ""} onChange={(event) => update({ title: event.target.value })} />
                    </div>
                    <div className="field">
                        <div className="field__label">描述</div>
                        <Input id="cfg-description" value={config.description ?? ""} onChange={(event) => update({ description: event.target.value })} placeholder="一句话说明这个工作流做什么" />
                    </div>
                    <div className="field">
                        <div className="field__label">运行位置</div>
                        <Select
                                style={{ width: 140 }}
                                value={config.runTarget ?? "local"}
                                onChange={(runTarget) => update({ runTarget })}
                                options={[
                                    { value: "local", label: "本机 ComfyUI" },
                                    { value: "cloud", label: "RunningHub" },
                                    { value: "hybrid", label: "混合" },
                                ]}
                        />
                    </div>
                    <div className="field">
                        <div className="field__label">RunningHub 档案<span className="field__hint">云端跑时使用</span></div>
                        <Select
                            id="cfg-rh-profile"
                            allowClear
                            placeholder="不选=用全局默认"
                            value={config.runningHubProfileId ?? undefined}
                            onChange={(runningHubProfileId) => update({ runningHubProfileId })}
                            options={profiles.map((profile) => ({ value: profile.id, label: profile.name || profile.id }))}
                        />
                    </div>
                    <div className="field field--wide">
                        <div className="field__label">输出节点<span className="field__hint">不选 = 按图的叶子节点自动判定</span></div>
                        <Space size={6} align="start">
                            <Select
                                mode="multiple"
                                style={{ minWidth: 320 }}
                                placeholder="不选=图的叶子节点"
                                value={config.outputNodes ?? []}
                                onChange={(outputNodes) => update({ outputNodes })}
                                options={nodes.map((node) => ({ value: node.id, label: `${node.id} · ${node.classType}` }))}
                            />
                            <Button
                                size="small"
                                type="text"
                                onClick={() => update({ outputNodes: nodes.filter((node) => node.outputLike).map((node) => node.id) })}
                                title="勾选所有会产出文件的节点"
                            >
                                全选产出节点
                            </Button>
                            <Button size="small" type="text" onClick={() => update({ outputNodes: [] })} title="清空后按图的叶子节点自动判定">
                                清空
                            </Button>
                        </Space>
                    </div>
                    <div className="field">
                        <div className="field__label">预览节点<span className="field__hint">不设 = 自动挑一个</span></div>
                        <Select allowClear placeholder="不设=自动" value={config.previewNodeId ?? undefined} onChange={(previewNodeId) => update({ previewNodeId })} options={nodeOptions} />
                    </div>
                    <div className="field field--wide">
                        <div className="field__label">时长目标<span className="field__hint">可选：把请求里的时长写到哪个数值输入</span></div>
                        <Space size={10} wrap align="end">
                            <div className="sub-field">
                                <small>节点</small>
                                <Select
                                    allowClear
                                    style={{ width: 220 }}
                                    placeholder="选节点"
                                    value={config.durationTarget?.nodeId}
                                    onChange={(nodeId) => {
                                        const node = nodes.find((item) => item.id === nodeId);
                                        const input = node?.inputs.find((entry) => entry.type === "number")?.name ?? "";
                                        update({ durationTarget: nodeId ? { nodeId, input, unit: config.durationTarget?.unit ?? "seconds" } : null });
                                    }}
                                    options={nodeOptions}
                                />
                            </div>
                            <div className="sub-field">
                                <small>输入名</small>
                                <Select
                                    allowClear
                                    style={{ width: 170 }}
                                    placeholder="数值输入"
                                    value={config.durationTarget?.input}
                                    onChange={(input) => update({ durationTarget: config.durationTarget ? { ...config.durationTarget, input } : null })}
                                    options={(nodes.find((item) => item.id === config.durationTarget?.nodeId)?.inputs ?? []).filter((entry) => entry.type === "number").map((entry) => ({ value: entry.name, label: entry.name }))}
                                />
                            </div>
                            <div className="sub-field">
                                <small>单位</small>
                                <Select
                                    style={{ width: 120 }}
                                    value={config.durationTarget?.unit ?? "seconds"}
                                    onChange={(unit) => update({ durationTarget: config.durationTarget ? { ...config.durationTarget, unit } : null })}
                                    options={[
                                        { value: "seconds", label: "秒" },
                                        { value: "frames", label: "帧" },
                                    ]}
                                />
                            </div>
                        </Space>
                    </div>
                </div>
            </Card>

            <LlmSection
                config={config}
                update={update}
                llmModels={llmModels}
                llmDefault={llmDefault}
                llmBusy={llmBusy}
                runLlmFields={runLlmFields}
                llmProbe={llmProbe}
                setLlmProbe={setLlmProbe}
                runLlmPreview={runLlmPreview}
                llmPreview={llmPreview}
            />
            </>}
            <Card size="small" styles={{ body: { paddingTop: 8 } }}>
                <Tabs
                    activeKey={tab}
                    onChange={setTab}
                    tabBarStyle={{ position: "sticky", top: -20, zIndex: 4, background: "var(--panel)" }}
                    items={[
                        {
                            key: "fields",
                            label: `字段（${config.fields.length}）`,
                            children: (
                                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                                    <div className="list-toolbar">
                                        <Segmented
                                            size="small"
                                            value={grouped ? "group" : "list"}
                                            onChange={(value: string | number) => setGrouped(value === "group")}
                                            options={[
                                                { value: "list", label: "列表" },
                                                { value: "group", label: "按节点分组" },
                                            ]}
                                        />
                                        <span className="grow" />
                                        {coverage ? (
                                            <span className="list-toolbar__count">{coverageText(coverage)}</span>
                                        ) : null}
                                        <Tooltip title="扫描图里的加载节点，把参考图 / 视频 / 音频补成媒体字段">
                                            <Button size="small" onClick={autoDetectMediaFields}>
                                                识别媒体字段
                                            </Button>
                                        </Tooltip>
                                        <Tooltip title={configBlocked ?? "按提示词、宽高、seed、steps、cfg 等常见角色，从已配字段里认出标准参数"}>
                                            <Button size="small" disabled={Boolean(configBlocked)} onClick={autoDetectStandardFields}>
                                                识别标准参数
                                            </Button>
                                        </Tooltip>
                                        <Tooltip title={configBlocked ?? "从节点图里找「本来能改但没露出来」的输入（提示词 / 宽高 / seed / steps / cfg），补成字段并绑好角色"}>
                                            <Button size="small" type="primary" disabled={Boolean(configBlocked)} onClick={fillStandardFields}>
                                                补齐标准字段
                                            </Button>
                                        </Tooltip>
                                    </div>
                                    {grouped
                                        ? groupedFields.map((group) => (
                                              <Card
                                                  key={group.nodeId}
                                                  size="small"
                                                  title={
                                                      <Space size={6}>
                                                          <Tag>{group.nodeId}</Tag>
                                                          <Typography.Text>{nodes.find((node) => node.id === group.nodeId)?.classType ?? ""}</Typography.Text>
                                                          <Typography.Text type="secondary">{group.fields.length} 个字段</Typography.Text>
                                                      </Space>
                                                  }
                                              >
                                                  <Space wrap size={6}>
                                                      {group.fields.map((field) => (
                                                          <Tag key={field.id} color={field.isPrompt ? "blue" : "default"}>
                                                              {field.name || field.id} · {field.type}
                                                              {field.isPrompt ? " · 提示词" : ""}
                                                          </Tag>
                                                      ))}
                                                  </Space>
                                              </Card>
                                          ))
                                        : fieldsTable}
                                </Space>
                            ),
                        },
                        {
                            key: "graph",
                            label: `节点图（${nodes.length}）`,
                            children: (
                                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                                    <LoraManager workflowName={name} onSaved={load} />
                                    <div style={{ display: "grid", gridTemplateColumns: activeNode ? "minmax(0, 1fr) 460px" : "minmax(0, 1fr)", gap: 12, alignItems: "start" }}>
                                        <GraphView
                                            workflow={detail.workflow}
                                            fieldNodes={config.fields.flatMap((field) => String(field.node).split(",").map((id) => id.trim()))}
                                            outputNodes={config.outputNodes ?? []}
                                            onSelect={(nodeId) => setSelectedNode(nodeId)}
                                            activeId={selectedNode}
                                            workflowName={name}
                                            onGraphChanged={load}
                                        />
                                        {activeNode ? nodePanel : null}
                                    </div>
                                    <Descriptions column={1} size="small" bordered title="节点输入一览">
                                        {nodes.map((node) => (
                                            <Descriptions.Item
                                                key={node.id}
                                                label={
                                                    <Space size={4}>
                                                        <Tag>{node.id}</Tag>
                                                        <Typography.Text>{node.classType}</Typography.Text>
                                                        {node.outputLike ? <Tag color="green">输出</Tag> : null}
                                                        <Button size="small" type="link" onClick={() => setSelectedNode(node.id)}>
                                                            配字段
                                                        </Button>
                                                    </Space>
                                                }
                                            >
                                                <Space wrap size={[8, 4]}>
                                                    {node.inputs.map((input) => (
                                                        <Tag key={input.name} color={input.type === "link" ? "default" : "blue"}>
                                                            {input.name}
                                                            {input.type === "link" ? " →" : ` = ${String(input.value ?? "").slice(0, 24)}`}
                                                        </Tag>
                                                    ))}
                                                </Space>
                                            </Descriptions.Item>
                                        ))}
                                    </Descriptions>
                                </Space>
                            ),
                        },
                        { key: "run", label: "运行", children: runPanel },
                        {
                            key: "history",
                            label: "历史",
                            children: <HistorySection history={history} historyLoading={historyLoading} loadHistory={loadHistory} />,
                        },                    ]}
                />
            </Card>
        </div>
        </ConfigProvider>
    );
}
