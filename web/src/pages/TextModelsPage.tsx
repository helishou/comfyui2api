import { useCallback, useEffect, useMemo, useState } from "react";
import { PrefTable } from "../components/PrefTable";
import {
    Alert, App as AntApp, Button, Card, Checkbox, Collapse, Empty, Form, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Tooltip, Typography,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import { api, type TextChannel } from "../api";
import { sortableColumn, sortRows, sortStateFrom, type SortState } from "../lib/table-sort";

/** 思考等级：空 = 不干预（不发 reasoning_effort），off = 关闭思考模式 */
const EFFORT_OPTIONS = [
    { value: "", label: "不干预" },
    { value: "off", label: "off · 关闭思考" },
    { value: "minimal", label: "minimal · 最省" },
    { value: "low", label: "low · 低" },
    { value: "medium", label: "medium · 中" },
    { value: "high", label: "high · 高" },
];

/** 关闭思考的发出写法：上游字段各家不同，渠道选一种 */
const OFF_STYLE_OPTIONS = [
    { value: "none", label: 'none · reasoning_effort="none"' },
    { value: "thinking-disabled", label: "thinking-disabled · thinking:{type:disabled}" },
    { value: "enable-thinking-false", label: "enable-thinking-false · enable_thinking:false" },
    { value: "budget-zero", label: "budget-zero · thinking_budget:0" },
];

/** 自定义请求头：一行一个 `名字=值`；空行与不含 `=` 的行忽略。内置 authorization / content-type 优先。 */
function parseHeaders(text: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of (text ?? "").split(/\r?\n/)) {
        const at = line.indexOf("=");
        if (at < 0) continue;
        const key = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        if (key && value) out[key] = value;
    }
    return out;
}

function headersToText(headers: Record<string, string> | undefined): string {
    return Object.entries(headers ?? {}).map(([key, value]) => `${key}=${value}`).join("\n");
}

type FormValues = { name: string; baseUrl: string; apiKey?: string; models?: string[]; reasoningEffort?: string; reasoningOffStyle?: string; modelReasoning?: Record<string, string>; headersText?: string };

/**
 * 模型勾选面板。
 *
 * 之前是一个 `mode="tags"` 的 Select：渠道一多，已选标签在窄弹窗里被折叠成「+2 …」，
 * 既看不到是哪两个、也没法单独删掉——用户只能整条渠道重来。这里换成：
 * 上面搜索/全选/清空，中间可滚动的候选勾选列表，下面平铺已选标签（每项带 ×）。
 */
function ModelPicker({
    value,
    onChange,
    candidates,
}: {
    value?: string[];
    onChange?: (next: string[]) => void;
    candidates: string[];
}) {
    const [query, setQuery] = useState("");
    const selected = value ?? [];

    const filtered = useMemo(() => {
        const keyword = query.trim().toLowerCase();
        return keyword ? candidates.filter((item) => item.toLowerCase().includes(keyword)) : candidates;
    }, [candidates, query]);

    const toggle = (model: string) =>
        onChange?.(selected.includes(model) ? selected.filter((item) => item !== model) : [...selected, model]);

    const addTyped = () => {
        const name = query.trim();
        if (!name) return;
        if (!selected.includes(name)) onChange?.([...selected, name]);
        setQuery("");
    };

    const allVisiblePicked = filtered.length > 0 && filtered.every((item) => selected.includes(item));

    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space size={6} wrap>
                <Input
                    size="small"
                    style={{ width: 240 }}
                    allowClear
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onPressEnter={addTyped}
                    placeholder="搜索候选，回车可手填"
                />
                <Button
                    size="small"
                    disabled={!filtered.length}
                    onClick={() =>
                        onChange?.(allVisiblePicked
                            ? selected.filter((item) => !filtered.includes(item))
                            : Array.from(new Set([...selected, ...filtered])))
                    }
                >
                    {allVisiblePicked ? "取消当前筛选项" : `全选当前 ${filtered.length} 个`}
                </Button>
                <Button size="small" disabled={!selected.length} onClick={() => onChange?.([])}>清空已选</Button>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>已选 {selected.length} 个</Typography.Text>
            </Space>

            <div
                style={{
                    maxHeight: 210,
                    overflow: "auto",
                    border: "1px solid var(--ant-color-border, #303030)",
                    borderRadius: 6,
                    padding: "6px 10px",
                }}
            >
                {filtered.length ? filtered.map((model) => (
                    <div key={model} style={{ padding: "1px 0" }}>
                        <Checkbox checked={selected.includes(model)} onChange={() => toggle(model)}>
                            <span style={{ fontSize: 12 }}>{model}</span>
                        </Checkbox>
                    </div>
                )) : (
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        {query.trim() ? `没有匹配的候选，按回车把「${query.trim()}」加进来` : "还没有候选，先点「拉模型」"}
                    </Typography.Text>
                )}
            </div>

            <div>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>已暴露（点 × 移除）</Typography.Text>
                <div style={{ marginTop: 4 }}>
                    <Space size={4} wrap>
                        {selected.length ? selected.map((model) => (
                            <Tag key={model} closable onClose={() => toggle(model)} style={{ marginInlineEnd: 0, fontSize: 11 }}>
                                {model}
                            </Tag>
                        )) : <Typography.Text type="secondary" style={{ fontSize: 11 }}>还没选任何模型</Typography.Text>}
                    </Space>
                </div>
            </div>
        </Space>
    );
}

/**
 * 已选模型的思考等级覆盖。
 *
 * 渠道默认一个等级够用不了：同一个上游里混着 thinking 模型和普通模型，
 * 这里按模型单独设，留空 = 跟随渠道默认。
 */
function ModelReasoningPanel({
    models,
    value,
    onChange,
}: {
    models: string[];
    value?: Record<string, string>;
    onChange?: (next: Record<string, string>) => void;
}) {
    const current = value ?? {};
    if (!models.length) return null;
    return (
        <Space direction="vertical" size={4} style={{ width: "100%" }}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>按模型覆盖思考等级（留空 = 跟随渠道默认）</Typography.Text>
            <div style={{ maxHeight: 180, overflow: "auto" }}>
                {models.map((model) => (
                    <div key={model} style={{ display: "flex", alignItems: "center", gap: 8, padding: "2px 0" }}>
                        <Typography.Text style={{ fontSize: 12, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={model}>
                            {model}
                        </Typography.Text>
                        <Select
                            size="small"
                            style={{ width: 150 }}
                            value={current[model] ?? ""}
                            onChange={(next: string) => {
                                const merged = { ...current };
                                if (next) merged[model] = next;
                                else delete merged[model];
                                onChange?.(merged);
                            }}
                            options={EFFORT_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
                        />
                    </div>
                ))}
            </div>
        </Space>
    );
}

/**
 * 文字模型：把 OpenAI 兼容上游接进引擎，统一从 `/v1/chat/completions` 出。
 * 引擎只做转发与记账，不存对话内容（任务里只留 prompt 摘要与 usage）。
 */
export function TextModelsPage() {
    const { message } = AntApp.useApp();
    const [channels, setChannels] = useState<TextChannel[]>([]);
    const [sort, setSort] = useState<SortState>(null);
    const [loading, setLoading] = useState(false);
    const [editing, setEditing] = useState<TextChannel | null>(null);
    const [modalOpen, setModalOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [busyId, setBusyId] = useState("");
    const [form] = Form.useForm<FormValues>();
    const watchedModels = Form.useWatch("models", form) as string[] | undefined;
    // 「暴露的模型」按数量排：行里存的是数组，比较时换成 models.length。
    const rows = useMemo(
        () => sortRows(channels, sort, (row, key) => (key === "models" ? (row.models ?? []).length : (row as unknown as Record<string, unknown>)[key])),
        [channels, sort],
    );
    // 候选 = 上游拉到的 ∪ 当前已选（手填的也要能看见）
    const candidateOptions = editing
        ? Array.from(new Set([...(editing.availableModels ?? []), ...(editing.models ?? []), ...(watchedModels ?? [])])).sort()
        : Array.from(new Set(watchedModels ?? []));

    const refresh = useCallback(() => {
        setLoading(true);
        api.textChannels()
            .then((value) => setChannels(value.data))
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(() => { refresh(); }, [refresh]);

    const openCreate = () => {
        setEditing(null);
        form.setFieldsValue({ name: "", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", models: [], reasoningEffort: "", reasoningOffStyle: "none", modelReasoning: {}, headersText: "" });
        setModalOpen(true);
    };

    const openEdit = (channel: TextChannel) => {
        setEditing(channel);
        form.setFieldsValue({
            name: channel.name,
            baseUrl: channel.baseUrl,
            apiKey: "",
            models: channel.models,
            reasoningEffort: channel.reasoningEffort ?? "",
            reasoningOffStyle: channel.reasoningOffStyle ?? "none",
            modelReasoning: channel.modelReasoning ?? {},
            headersText: headersToText(channel.headers),
        });
        setModalOpen(true);
    };

    const submit = () => {
        form.validateFields()
            .then((values) => {
                setSaving(true);
                const payload = {
                    name: values.name.trim(),
                    baseUrl: values.baseUrl.trim(),
                    models: values.models ?? [],
                    // 思考等级：空串要显式发 null，才能把「曾经设过」清掉；不传等于保持原值
                    reasoningEffort: values.reasoningEffort ? values.reasoningEffort : null,
                    // 关闭写法：默认写法（none）不必存，清掉就回默认
                    reasoningOffStyle: values.reasoningOffStyle && values.reasoningOffStyle !== "none" ? values.reasoningOffStyle : null,
                    modelReasoning: values.modelReasoning && Object.keys(values.modelReasoning).length ? values.modelReasoning : null,
                    headers: Object.keys(parseHeaders(values.headersText)).length ? parseHeaders(values.headersText) : null,
                    ...(values.apiKey ? { apiKey: values.apiKey } : {}),
                };
                const task = editing
                    ? api.updateTextChannel(editing.id, payload)
                    : api.createTextChannel(payload);
                return task.then((value) => {
                    const modelsError = (value as { modelsError?: string | null }).modelsError;
                    if (modelsError) message.warning(`渠道已保存，但拉模型失败：${modelsError}`);
                    else message.success(editing ? "渠道已更新" : "渠道已接入");
                    setModalOpen(false);
                    refresh();
                });
            })
            .catch((error: Error) => {
                if (error instanceof Error && error.message) message.error(error.message);
            })
            .finally(() => setSaving(false));
    };

    const pullModels = (channel: TextChannel) => {
        setBusyId(channel.id);
        api.refreshTextChannelModels(channel.id)
            .then((value) => {
                message.success(`上游有 ${value.models.length} 个模型，挑要暴露的`);
                // 直接打开编辑面板：100 个模型全暴露给画布没法用，必须让用户挑
                openEdit({ ...value.channel });
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setBusyId(""));
    };

    const test = (channel: TextChannel) => {
        setBusyId(channel.id);
        api.testTextChannel(channel.id, {})
            .then((result) => {
                Modal.success({
                    title: `通了（${result.ms}ms，模型 ${result.model}）`,
                    content: <Typography.Paragraph style={{ whiteSpace: "pre-wrap", marginBottom: 0 }}>{result.reply || "（上游返回空内容）"}</Typography.Paragraph>,
                });
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setBusyId(""));
    };

    const toggle = (channel: TextChannel, enabled: boolean) => {
        api.updateTextChannel(channel.id, { enabled })
            .then(() => { message.success(enabled ? "已启用" : "已停用"); refresh(); })
            .catch((error: Error) => message.error(error.message));
    };

    const remove = (channel: TextChannel) => {
        api.deleteTextChannel(channel.id)
            .then(() => { message.success("已移除"); refresh(); })
            .catch((error: Error) => message.error(error.message));
    };

    const columns: ColumnsType<TextChannel> = [
        {
            title: "名称",
            dataIndex: "name",
            width: 150,
            ...sortableColumn("name", sort),
            render: (value: string, row) => (
                <Space direction="vertical" size={0}>
                    <Typography.Text strong>{value}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>{row.apiKeyMasked ?? "无 key"}</Typography.Text>
                </Space>
            ),
        },
        {
            title: "上游地址",
            dataIndex: "baseUrl",
            width: 240,
            ...sortableColumn("baseUrl", sort),
            render: (value: string) => <Typography.Text code style={{ fontSize: 12 }}>{value}</Typography.Text>,
        },
        {
            title: "暴露的模型",
            dataIndex: "models",
            ...sortableColumn("models", sort),
            render: (models: string[], row) => (
                <Space direction="vertical" size={2}>
                    {models.length
                        ? <Space size={[4, 4]} wrap>{models.map((model) => (
                            <Tag key={model} style={{ marginInlineEnd: 0 }}>{model}</Tag>
                        ))}</Space>
                        : <Typography.Text type="secondary" style={{ fontSize: 12 }}>还没挑模型：点「拉模型」后勾选</Typography.Text>}
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        候选 {row.availableModels?.length ?? 0} 个{models.length > 12 ? `（已暴露 ${models.length} 个，可能太吵，建议只留常用的）` : ""}
                    </Typography.Text>
                </Space>
            ),
        },
        {
            title: "启用",
            dataIndex: "enabled",
            width: 70,
            ...sortableColumn("enabled", sort),
            render: (value: boolean, row) => <Switch size="small" checked={value} onChange={(next) => toggle(row, next)} />,
        },
        {
            title: "操作",
            width: 210,
            render: (_: unknown, row) => (
                <Space size={4} wrap>
                    <Button size="small" loading={busyId === row.id} onClick={() => pullModels(row)}>拉模型</Button>
                    <Tooltip title="用第一个模型发一句测试请求">
                        <Button size="small" loading={busyId === row.id} onClick={() => test(row)}>测试</Button>
                    </Tooltip>
                    <Button size="small" type="link" onClick={() => openEdit(row)}>编辑</Button>
                    <Popconfirm title="移除这个渠道？" onConfirm={() => remove(row)}>
                        <Button size="small" type="link" danger>移除</Button>
                    </Popconfirm>
                </Space>
            ),
        },
    ];

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>文字模型</Typography.Title>
                    <Typography.Text type="secondary">
                        把 OpenAI 兼容的上游挂成 capability:"text" 的模型，统一从 POST /v1/chat/completions 出。
                    </Typography.Text>
                </div>
                <Button type="primary" onClick={openCreate}>接入渠道</Button>
            </div>

            <Collapse
                size="small"
                items={[{
                    key: "doc",
                    label: "接入说明：baseUrl、模型命名与转发规则",
                    children: (
                        <Space direction="vertical" size={6} style={{ width: "100%" }}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                填一个 OpenAI 兼容的 baseUrl（带不带 <Typography.Text code>/v1</Typography.Text> 都行）和 key，
                                引擎会把它挂成 <Typography.Text code>capability:"text"</Typography.Text> 的模型，统一从
                                <Typography.Text code>POST /v1/chat/completions</Typography.Text> 出（支持 <Typography.Text code>stream</Typography.Text> 直通）。
                                同名模型出现在多个渠道时，用 <Typography.Text code>渠道名::模型名</Typography.Text> 指定。
                            </Typography.Text>
                            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                                只做转发，不缓存对话内容；请求会在「任务」页留一条 kind=chat 的记录（含 usage）。
                            </Typography.Text>
                        </Space>
                    ),
                }]}
            />

            {channels.length ? (
                <Card size="small" title={`已接入 ${channels.length} 个渠道`}>
                    <PrefTable tableKey="textmodelspage-1"
                        size="small"
                        rowKey="id"
                        loading={loading}
                        columns={columns}
                        dataSource={rows}
                        onChange={(_page, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                        pagination={false}
                        scroll={{ x: "max-content" }}
                    />
                </Card>
            ) : (
                <Card size="small">
                    <Empty description={loading ? "加载中…" : "还没有文字模型渠道：点右上角「接入渠道」，例如 http://127.0.0.1:8000/v1"}>
                        <Button type="primary" onClick={openCreate}>接入渠道</Button>
                    </Empty>
                </Card>
            )}

            <Alert
                type="info"
                showIcon
                message="怎么用"
                description={(
                    <Typography.Paragraph style={{ marginBottom: 0, fontSize: 12 }} copyable={{ text: `curl ${window.location.origin}/v1/chat/completions -H 'content-type: application/json' -d '{"model":"<模型名>","messages":[{"role":"user","content":"你好"}]}'` }}>
                        接好后直接：<Typography.Text code>POST /v1/chat/completions</Typography.Text>，model 填上面「模型」列里的名字（点这里复制 curl）。
                        「调试」页打开 mock 时，这里也会回假回复，不会打到上游。
                    </Typography.Paragraph>
                )}
            />

            <Modal
                title={editing ? "编辑渠道" : "接入文字模型渠道"}
                open={modalOpen}
                onCancel={() => setModalOpen(false)}
                onOk={submit}
                confirmLoading={saving}
                okText="保存"
                destroyOnClose
            >
                <Form form={form} layout="vertical">
                    <div className="form-section__title">连接</div>
                    <Form.Item name="name" label="渠道名" rules={[{ required: true, message: "给个名字，模型归属会显示它" }]}>
                        <Input placeholder="例如 chatgpt2api / 公司网关" />
                    </Form.Item>
                    <Form.Item
                        name="baseUrl"
                        label="上游 baseUrl"
                        rules={[{ required: true, message: "填 http(s):// 开头的地址" }]}
                        extra="OpenAI 兼容根地址，带不带 /v1 都行"
                    >
                        <Input placeholder="http://127.0.0.1:8000/v1" />
                    </Form.Item>
                    <Form.Item
                        name="apiKey"
                        label="API Key"
                        extra={editing?.apiKeyMasked ? `已保存 ${editing.apiKeyMasked}，留空表示不修改` : "上游不需要 key 就留空"}
                    >
                        <Input.Password placeholder={editing?.apiKeyMasked ? "留空=保持原值" : "sk-..."} autoComplete="new-password" />
                    </Form.Item>
                    <Form.Item
                        name="headersText"
                        label="自定义请求头"
                        extra="一行一个 `名字=值`，例如 `x-opencode-session=my-session`；OpenCode Go 不带会被上游拒（400 MissingSessionID）。内置 authorization / content-type 优先，写了也不覆盖"
                    >
                        <Input.TextArea rows={2} placeholder={"x-opencode-session=my-session"} />
                    </Form.Item>
                    <div className="form-section__title">模型<span style={{ fontWeight: 400, fontSize: 11, color: "var(--text-tertiary)" }}>对外暴露哪些，决定客户端的模型列表</span></div>
                    <Form.Item
                        name="models"
                        label="对外暴露的模型"
                        extra={candidateOptions.length
                            ? `候选 ${candidateOptions.length} 个，只勾常用的（画布/客户端的模型列表就按这个出）`
                            : "还没候选：先点「拉模型」，也可以直接回车手填"}
                    >
                        <ModelPicker candidates={candidateOptions} />
                    </Form.Item>
                    <div className="form-section__title">思考等级<span style={{ fontWeight: 400, fontSize: 11, color: "var(--text-tertiary)" }}>可选，不填就不干预上游</span></div>
                    <Form.Item
                        name="reasoningEffort"
                        label="默认思考等级"
                        extra="客户端没带思考等级时由引擎补一个 reasoning_effort；选「off · 关闭思考」就不让它思考；客户端自己带了就听客户端的"
                    >
                        <Select allowClear placeholder="不干预" options={EFFORT_OPTIONS.map((option) => ({ value: option.value, label: option.label }))} />
                    </Form.Item>
                    <Form.Item
                        name="reasoningOffStyle"
                        label="关闭思考的写法"
                        extra="上游各家字段不一样：OpenAI 风格网关用 none，DeepSeek/Anthropic 用 thinking:{type:disabled}，Qwen/vLLM 用 enable_thinking:false。选错上游会回 400 或直接忽略。"
                    >
                        <Select options={OFF_STYLE_OPTIONS} />
                    </Form.Item>
                    <Form.Item noStyle shouldUpdate={(prev, next) => prev.models !== next.models}>
                        {({ getFieldValue, setFieldValue }) => (
                            <ModelReasoningPanel
                                models={(getFieldValue("models") as string[] | undefined) ?? []}
                                value={getFieldValue("modelReasoning") as Record<string, string> | undefined}
                                onChange={(next) => setFieldValue("modelReasoning", next)}
                            />
                        )}
                    </Form.Item>
                </Form>
            </Modal>
        </div>
    );
}
