import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { App as AntApp, Alert, Button, Card, Checkbox, Descriptions, Input, InputNumber, Progress, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { ArrowLeftOutlined, PlayCircleOutlined, SaveOutlined, StopOutlined } from "@ant-design/icons";

import { api, mediaUrl, type FlatNode, type RunningHubProfile, type TaskSummary, type WorkflowDetail, type WorkflowFieldCfg } from "../api";
import { GraphView } from "../components/GraphView";

const FIELD_TYPES: WorkflowFieldCfg["type"][] = ["text", "number", "boolean", "image", "video", "audio", "dropdown"];

function guessType(node: FlatNode, input: FlatNode["inputs"][number]): WorkflowFieldCfg["type"] {
    if (input.type === "number") return "number";
    if (input.type === "boolean") return "boolean";
    if (/^LoadImage$/i.test(node.classType)) return "image";
    if (/^LoadVideo$/i.test(node.classType)) return "video";
    if (/^LoadAudio$/i.test(node.classType)) return "audio";
    return "text";
}

export function WorkflowPage() {
    const { name = "" } = useParams();
    const { message } = AntApp.useApp();
    const [detail, setDetail] = useState<WorkflowDetail | null>(null);
    const [nodes, setNodes] = useState<FlatNode[]>([]);
    const [config, setConfig] = useState<WorkflowDetail["config"] | null>(null);
    const [dirty, setDirty] = useState(false);
    const [saving, setSaving] = useState(false);
    const [pick, setPick] = useState<{ node: string; input: string }>({ node: "", input: "" });
    const [values, setValues] = useState<Record<string, string>>({});
    const [task, setTask] = useState<TaskSummary | null>(null);
    const [running, setRunning] = useState(false);
    const [profiles, setProfiles] = useState<RunningHubProfile[]>([]);

    const load = useCallback(() => {
        Promise.all([api.workflow(name), api.nodes(name)])
            .then(([loadedDetail, loadedNodes]) => {
                setDetail(loadedDetail);
                setNodes(loadedNodes.nodes);
                setConfig(JSON.parse(JSON.stringify(loadedDetail.config)) as WorkflowDetail["config"]);
                setDirty(false);
            })
            .catch((error: Error) => message.error(error.message));
    }, [name, message]);

    useEffect(load, [load]);
    useEffect(() => {
        api.runningHubProfiles()
            .then((value) => setProfiles(value.data))
            .catch(() => setProfiles([]));
    }, []);

    const update = (change: Partial<WorkflowDetail["config"]>) => {
        setConfig((current) => (current ? { ...current, ...change } : current));
        setDirty(true);
    };
    const updateField = (index: number, change: Partial<WorkflowFieldCfg>) => {
        if (!config) return;
        const fields = config.fields.map((field, at) => (at === index ? { ...field, ...change } : field));
        update({ fields });
    };

    const nodeOptions = useMemo(() => nodes.map((node) => ({ value: node.id, label: `${node.id} · ${node.classType}${node.title ? ` (${node.title})` : ""}` })), [nodes]);
    const inputOptions = useMemo(() => {
        const node = nodes.find((item) => item.id === pick.node);
        return (node?.inputs ?? []).filter((input) => input.type !== "link").map((input) => ({ value: input.name, label: `${input.name} · ${input.type}` }));
    }, [nodes, pick.node]);

    const addField = () => {
        if (!config) return;
        const node = nodes.find((item) => item.id === pick.node);
        const input = node?.inputs.find((entry) => entry.name === pick.input);
        if (!node || !input) return;
        const existing = config.fields.filter((field) => field.node === node.id).length;
        update({
            fields: [
                ...config.fields,
                {
                    id: `${node.classType}_${input.name}${existing ? `_${existing + 1}` : ""}`,
                    name: input.name,
                    node: node.id,
                    input: input.name,
                    type: guessType(node, input),
                    default: typeof input.value === "string" || typeof input.value === "number" || typeof input.value === "boolean" ? input.value : undefined,
                },
            ],
        });
        setPick({ node: "", input: "" });
    };

    const save = () => {
        if (!config) return;
        setSaving(true);
        api.saveConfig(name, config)
            .then(() => {
                message.success("配置已保存");
                setDirty(false);
                load();
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setSaving(false));
    };

    const run = () => {
        if (!config) return;
        const fields: Record<string, unknown> = {};
        for (const field of config.fields) {
            const raw = values[field.id];
            if (raw === undefined || raw === "") continue;
            fields[field.id] = field.type === "number" ? Number(raw) : field.type === "boolean" ? raw === "true" : raw;
        }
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

    if (!detail || !config) return <Alert type="info" message="读取中…" />;

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap>
                <Link to="/">
                    <Button icon={<ArrowLeftOutlined />}>返回库</Button>
                </Link>
                <Typography.Title level={5} style={{ margin: 0 }}>
                    {detail.config.title || name}
                </Typography.Title>
                <Typography.Text type="secondary" copyable={{ text: name }}>
                    {name}
                </Typography.Text>
                {detail.builtin ? <Tag color="blue">内置</Tag> : null}
                {dirty ? <Tag color="orange">未保存</Tag> : null}
            </Space>

            <Card size="small" title="基本配置">
                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                    <Space wrap size={12}>
                        <Space size={4}>
                            <Typography.Text type="secondary">标题</Typography.Text>
                            <Input
                                id="cfg-title"
                                style={{ width: 240 }}
                                value={config.title ?? ""}
                                onChange={(event) => update({ title: event.target.value })}
                                onBlur={() => api.rename(name, config.title ?? "").catch((error: Error) => message.error(error.message))}
                            />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">运行位置</Typography.Text>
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
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">描述</Typography.Text>
                            <Input id="cfg-description" size="middle" style={{ width: 320 }} value={config.description ?? ""} onChange={(event) => update({ description: event.target.value })} />
                        </Space>
                    </Space>
                    <Space wrap size={12}>
                        <Space size={4}>
                            <Typography.Text type="secondary">输出节点</Typography.Text>
                            <Select
                                mode="multiple"
                                style={{ minWidth: 280 }}
                                placeholder="不选=全部输出节点"
                                value={config.outputNodes ?? []}
                                onChange={(outputNodes) => update({ outputNodes })}
                                options={nodes.map((node) => ({ value: node.id, label: `${node.id} · ${node.classType}` }))}
                            />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">预览节点</Typography.Text>
                            <Select
                                allowClear
                                style={{ width: 200 }}
                                placeholder="不设=自动"
                                value={config.previewNodeId ?? undefined}
                                onChange={(previewNodeId) => update({ previewNodeId })}
                                options={nodeOptions}
                            />
                        </Space>
                    </Space>
                    <Space wrap size={12}>
                        <Typography.Text type="secondary">时长目标</Typography.Text>
                        <Select
                            allowClear
                            style={{ width: 220 }}
                            placeholder="节点"
                            value={config.durationTarget?.nodeId}
                            onChange={(nodeId) => {
                                const node = nodes.find((item) => item.id === nodeId);
                                const input = node?.inputs.find((entry) => entry.type === "number")?.name ?? "";
                                update({ durationTarget: nodeId ? { nodeId, input, unit: config.durationTarget?.unit ?? "seconds" } : null });
                            }}
                            options={nodeOptions}
                        />
                        <Select
                            allowClear
                            style={{ width: 160 }}
                            placeholder="输入名"
                            value={config.durationTarget?.input}
                            onChange={(input) => update({ durationTarget: config.durationTarget ? { ...config.durationTarget, input } : null })}
                            options={(nodes.find((item) => item.id === config.durationTarget?.nodeId)?.inputs ?? []).filter((entry) => entry.type === "number").map((entry) => ({ value: entry.name, label: entry.name }))}
                        />
                        <Select
                            style={{ width: 110 }}
                            value={config.durationTarget?.unit ?? "seconds"}
                            onChange={(unit) => update({ durationTarget: config.durationTarget ? { ...config.durationTarget, unit } : null })}
                            options={[
                                { value: "seconds", label: "seconds" },
                                { value: "frames", label: "frames" },
                            ]}
                        />
                        <Space size={4}>
                            <Typography.Text type="secondary">RunningHub 档案</Typography.Text>
                            <Select
                                id="cfg-rh-profile"
                                allowClear
                                style={{ width: 220 }}
                                placeholder="云端跑时用哪个档案"
                                value={config.runningHubProfileId ?? undefined}
                                onChange={(runningHubProfileId) => update({ runningHubProfileId })}
                                options={profiles.map((profile) => ({ value: profile.id, label: profile.name || profile.id }))}
                            />
                        </Space>
                        <Button disabled={!dirty} type="primary" icon={<SaveOutlined />} loading={saving} onClick={save}>
                            保存配置
                        </Button>
                    </Space>
                </Space>
            </Card>

            <Card
                size="small"
                title={`字段（${config.fields.length}）`}
                extra={
                    <Space>
                        <Select style={{ width: 240 }} placeholder="节点" value={pick.node || undefined} onChange={(node) => setPick({ node, input: "" })} options={nodeOptions} showSearch optionFilterProp="label" />
                        <Select style={{ width: 180 }} placeholder="输入" value={pick.input || undefined} onChange={(input) => setPick((current) => ({ ...current, input }))} options={inputOptions} disabled={!pick.node} />
                        <Button onClick={addField} disabled={!pick.node || !pick.input}>
                            添加字段
                        </Button>
                    </Space>
                }
            >
                <Table<WorkflowFieldCfg>
                    size="small"
                    rowKey={(field, index) => `${field.id}-${index}`}
                    dataSource={config.fields}
                    pagination={false}
                    columns={[
                        { title: "字段 id", width: 150, render: (_, field, index) => <Input size="small" value={field.id} onChange={(event) => updateField(index, { id: event.target.value })} /> },
                        { title: "显示名", width: 140, render: (_, field, index) => <Input size="small" value={field.name ?? ""} onChange={(event) => updateField(index, { name: event.target.value })} /> },
                        {
                            title: "类型",
                            width: 120,
                            render: (_, field, index) => <Select size="small" style={{ width: "100%" }} value={field.type} onChange={(type) => updateField(index, { type })} options={FIELD_TYPES.map((value) => ({ value, label: value }))} />,
                        },
                        {
                            title: "节点.输入",
                            width: 220,
                            render: (_, field, index) => (
                                <Space.Compact className="field-row-link">
                                    <Select size="small" style={{ width: 96 }} value={field.node} onChange={(node) => updateField(index, { node })} options={nodeOptions} showSearch optionFilterProp="label" />
                                    <Select
                                        size="small"
                                        style={{ width: 110 }}
                                        value={field.input}
                                        onChange={(input) => updateField(index, { input })}
                                        options={(nodes.find((item) => item.id === field.node)?.inputs ?? []).filter((entry) => entry.type !== "link").map((entry) => ({ value: entry.name, label: entry.name }))}
                                    />
                                </Space.Compact>
                            ),
                        },
                        {
                            title: "默认值",
                            render: (_, field, index) =>
                                field.type === "boolean" ? (
                                    <Switch size="small" checked={field.default === true} onChange={(checked) => updateField(index, { default: checked })} />
                                ) : (
                                    <Input
                                        size="small"
                                        value={field.default === undefined || field.default === null ? "" : String(field.default)}
                                        onChange={(event) => updateField(index, { default: field.type === "number" ? Number(event.target.value) : event.target.value })}
                                    />
                                ),
                        },
                        {
                            title: "选项",
                            width: 160,
                            render: (_, field, index) => (
                                <Input size="small" placeholder="逗号分隔" disabled={field.type !== "dropdown"} value={(field.options ?? []).join(",")} onChange={(event) => updateField(index, { options: event.target.value.split(",").map((value) => value.trim()).filter(Boolean) })} />
                            ),
                        },
                        {
                            title: "提示词",
                            width: 70,
                            render: (_, field, index) => <Checkbox checked={field.isPrompt === true} onChange={(event) => updateField(index, { isPrompt: event.target.checked })} />,
                        },
                        {
                            title: "必填",
                            width: 60,
                            render: (_, field, index) => <Checkbox checked={field.required === true} onChange={(event) => updateField(index, { required: event.target.checked })} />,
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
            </Card>

            <Card size="small" title="跑一次">
                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                    {config.fields.length === 0 ? <Alert type="warning" message="这个工作流还没配字段，先在上面加。" /> : null}
                    <Space wrap>
                        {config.fields.map((field) => (
                            <Space key={field.id} size={4}>
                                <Typography.Text type="secondary">{field.name || field.id}</Typography.Text>
                                {field.type === "boolean" ? (
                                    <Switch size="small" checked={values[field.id] === "true"} onChange={(checked) => setValues((current) => ({ ...current, [field.id]: String(checked) }))} />
                                ) : field.type === "number" ? (
                                    <InputNumber size="small" style={{ width: 120 }} value={values[field.id] === undefined ? undefined : Number(values[field.id])} onChange={(value) => setValues((current) => ({ ...current, [field.id]: value === null || value === undefined ? "" : String(value) }))} />
                                ) : (
                                    <Input size="small" style={{ width: 200 }} placeholder={field.default === undefined ? "" : String(field.default)} value={values[field.id] ?? ""} onChange={(event) => setValues((current) => ({ ...current, [field.id]: event.target.value }))} />
                                )}
                            </Space>
                        ))}
                        <Button type="primary" icon={<PlayCircleOutlined />} loading={running} onClick={run}>
                            执行
                        </Button>
                    </Space>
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
                            <Space wrap className="media-preview">
                                {(task.media ?? []).map((media) => (
                                    <a key={media.url} href={mediaUrl(media.url)} target="_blank" rel="noreferrer">
                                        {/\.(png|jpe?g|webp|gif)/i.test(media.filename ?? media.url) ? <img src={mediaUrl(media.url)} alt={media.filename ?? ""} /> : /\.(mp4|webm)/i.test(media.filename ?? media.url) ? <video src={mediaUrl(media.url)} controls /> : media.filename ?? "下载"}
                                    </a>
                                ))}
                            </Space>
                        </Space>
                    ) : null}
                </Space>
            </Card>

            <Card size="small" title="节点图">
                <GraphView workflow={detail.workflow} fieldNodes={config.fields.map((field) => field.node)} outputNodes={config.outputNodes ?? []} />
            </Card>

            <Card size="small" title={`图结构（${nodes.length} 个节点）`}>
                <Descriptions column={1} size="small" bordered>
                    {nodes.map((node) => (
                        <Descriptions.Item
                            key={node.id}
                            label={
                                <Space size={4}>
                                    <Tag>{node.id}</Tag>
                                    <Typography.Text>{node.classType}</Typography.Text>
                                    {node.outputLike ? <Tag color="green">输出</Tag> : null}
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
            </Card>
        </Space>
    );
}
