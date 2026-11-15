import { useCallback, useEffect, useMemo, useState } from "react";
import { App as AntApp, Button, Drawer, Form, Input, Modal, Popconfirm, Segmented, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { CopyOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons";

import { api, type EngineModel, type InputScenario, type ModelCapability } from "../api";

const CAPS: Array<{ value: "all" | ModelCapability; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图像" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "workflow", label: "图" },
];
const CAP_COLOR: Record<ModelCapability, string> = { image: "blue", video: "purple", audio: "gold", workflow: "default" };
const SCENARIOS: InputScenario[] = ["text", "single", "multi"];
const SCENARIO_LABEL: Record<InputScenario, string> = { text: "纯文本", single: "单图", multi: "多图" };

/**
 * 模型视图：模型是独立记录 —— 多个模型可以共用同一工作流，一个模型也可以按输入场景
 * （纯文本 / 单图 / 多图）分派到不同工作流。能力与输入槽从"主工作流"（text 路由）派生，只做展示。
 */
export function ModelsPage() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<EngineModel[]>([]);
    const [workflows, setWorkflows] = useState<Array<{ name: string; title?: string }>>([]);
    const [loading, setLoading] = useState(false);
    const [cap, setCap] = useState<"all" | ModelCapability>("all");
    const [opened, setOpened] = useState<EngineModel | null>(null);
    const [creating, setCreating] = useState(false);
    const [form] = Form.useForm();

    const load = useCallback(() => {
        setLoading(true);
        Promise.all([api.models(), api.workflows()])
            .then(([models, library]) => {
                setRows(models.data);
                setWorkflows(library.data.map((item) => ({ name: item.name, title: item.title })));
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(load, [load]);

    const workflowOptions = useMemo(() => workflows.map((item) => ({ value: item.name, label: item.title || item.name })), [workflows]);
    const patch = (id: string, change: Parameters<typeof api.saveModel>[1]) =>
        api.saveModel(id, change)
            .then((model) => {
                message.success("已保存");
                load();
                setOpened((current) => (current && current.id === id ? { ...current, ...model } : current));
            })
            .catch((error: Error) => message.error(error.message));

    const create = () => {
        form.validateFields()
            .then((values: { name: string; workflows: string[]; description?: string; exposed?: boolean }) =>
                api.createModel({
                    name: values.name,
                    workflows: values.workflows,
                    routing: { text: values.workflows[0], single: values.workflows[0], multi: values.workflows[0] },
                    exposed: values.exposed !== false,
                    description: values.description,
                }),
            )
            .then(() => {
                message.success("已创建");
                setCreating(false);
                form.resetFields();
                load();
            })
            .catch((error: Error) => message.error(error.message));
    };

    const visible = cap === "all" ? rows : rows.filter((row) => row.capability_resolved === cap);

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap>
                <Typography.Title level={5} style={{ margin: 0 }}>
                    模型（{rows.length}）
                </Typography.Title>
                <Segmented value={cap} onChange={(value) => setCap(value as typeof cap)} options={CAPS} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    刷新
                </Button>
                <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
                    新建模型
                </Button>
                <Typography.Text type="secondary">多个模型可共用同一工作流；一个模型可按场景分派到不同工作流。</Typography.Text>
            </Space>

            <Table<EngineModel>
                size="small"
                rowKey="id"
                loading={loading}
                dataSource={visible}
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                columns={[
                    {
                        title: "模型",
                        render: (_, row) => (
                            <Space size={6} wrap>
                                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setOpened(row)}>
                                    {row.name}
                                </Button>
                                {row.alias ? <Tag color="cyan">别名 {row.alias}</Tag> : null}
                                {row.origin === "workflow-seed" ? <Tag>默认</Tag> : <Tag color="geekblue">自建</Tag>}
                            </Space>
                        ),
                    },
                    { title: "能力", width: 90, render: (_, row) => <Tag color={CAP_COLOR[row.capability_resolved ?? row.capability ?? "workflow"]}>{row.capability_resolved ?? row.capability ?? "—"}</Tag> },
                    {
                        title: "绑定工作流",
                        render: (_, row) => (
                            <Space size={4} wrap>
                                {(row.workflows ?? []).map((name) => (
                                    <Tag key={name} color={(row.missing ?? []).includes(name) ? "red" : undefined}>
                                        {name}
                                    </Tag>
                                ))}
                            </Space>
                        ),
                    },
                    {
                        title: "场景路由",
                        width: 250,
                        render: (_, row) => (
                            <Space direction="vertical" size={0}>
                                {SCENARIOS.map((scenario) => (
                                    <Typography.Text key={scenario} type="secondary" style={{ fontSize: 12 }}>
                                        {SCENARIO_LABEL[scenario]} → {row.routing_resolved?.[scenario] ?? "—"}
                                    </Typography.Text>
                                ))}
                            </Space>
                        ),
                    },
                    {
                        title: "输入槽",
                        width: 150,
                        render: (_, row) => (
                            <Space size={4} wrap>
                                {row.inputs?.images ? <Tag color="blue">图 ×{row.inputs.images}</Tag> : null}
                                {row.inputs?.videos ? <Tag color="purple">视频 ×{row.inputs.videos}</Tag> : null}
                                {row.inputs?.audios ? <Tag color="gold">音频 ×{row.inputs.audios}</Tag> : null}
                                {!row.inputs?.images && !row.inputs?.videos && !row.inputs?.audios ? <Typography.Text type="secondary">纯文本</Typography.Text> : null}
                            </Space>
                        ),
                    },
                    { title: "暴露", width: 70, render: (_, row) => <Switch size="small" checked={row.exposed} onChange={(exposed) => patch(row.id, { exposed })} /> },
                    {
                        title: "",
                        width: 150,
                        render: (_, row) => (
                            <Space size={2}>
                                <Button size="small" type="link" onClick={() => setOpened(row)}>
                                    编辑
                                </Button>
                                <Button
                                    size="small"
                                    type="link"
                                    icon={<CopyOutlined />}
                                    onClick={() =>
                                        api
                                            .duplicateModel(row.id)
                                            .then(() => {
                                                message.success("已复制");
                                                load();
                                            })
                                            .catch((error: Error) => message.error(error.message))
                                    }
                                >
                                    复制
                                </Button>
                                <Popconfirm
                                    title={`删除模型 ${row.name}？`}
                                    onConfirm={() =>
                                        api
                                            .deleteModel(row.id)
                                            .then(() => {
                                                message.success("已删除");
                                                load();
                                            })
                                            .catch((error: Error) => message.error(error.message))
                                    }
                                >
                                    <Button size="small" type="link" danger>
                                        删除
                                    </Button>
                                </Popconfirm>
                            </Space>
                        ),
                    },
                ]}
            />

            <Modal open={creating} title="新建模型" onCancel={() => setCreating(false)} onOk={create} okText="创建" destroyOnHidden>
                <Form form={form} layout="vertical" initialValues={{ exposed: true }}>
                    <Form.Item name="name" label="模型名（调用时用的 id）" rules={[{ required: true, message: "填个名字" }]}>
                        <Input placeholder="例如 h3-fast" />
                    </Form.Item>
                    <Form.Item name="workflows" label="绑定工作流（可多选）" rules={[{ required: true, message: "至少选一个工作流" }]}>
                        <Select mode="multiple" options={workflowOptions} showSearch optionFilterProp="label" placeholder="选工作流" />
                    </Form.Item>
                    <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
                        场景路由默认全部指向第一个工作流；建完后在「编辑」里可以按纯文本/单图/多图分别指定，并给场景加参数覆盖。
                    </Typography.Paragraph>
                    <Form.Item name="description" label="描述">
                        <Input.TextArea rows={2} />
                    </Form.Item>
                    <Form.Item name="exposed" label="对外暴露（出现在 /v1/models）" valuePropName="checked">
                        <Switch />
                    </Form.Item>
                </Form>
            </Modal>

            <Drawer width={680} open={Boolean(opened)} title={opened ? `模型：${opened.name}` : ""} onClose={() => setOpened(null)}>
                {opened ? (
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        <Space wrap>
                            <Tag color={CAP_COLOR[opened.capability_resolved]}>{opened.capability_resolved}</Tag>
                            <Typography.Text type="secondary" copyable={{ text: opened.id }}>
                                {opened.id}
                            </Typography.Text>
                            {opened.origin === "workflow-seed" ? <Tag>由工作流自动生成</Tag> : <Tag color="geekblue">自建</Tag>}
                        </Space>
                        <Space size={4} wrap>
                            <Typography.Text type="secondary">改名</Typography.Text>
                            <Input
                                style={{ width: 220 }}
                                defaultValue={opened.name}
                                onBlur={(event) => {
                                    const name = event.target.value.trim();
                                    if (name && name !== opened.name) patch(opened.id, { name });
                                }}
                            />
                            <Typography.Text type="secondary">别名</Typography.Text>
                            <Input
                                style={{ width: 180 }}
                                defaultValue={opened.alias ?? ""}
                                placeholder="调用时也可用"
                                onBlur={(event) => patch(opened.id, { alias: event.target.value.trim() })}
                            />
                        </Space>
                        <Space size={4} wrap>
                            <Typography.Text type="secondary">能力覆盖</Typography.Text>
                            <Select
                                size="small"
                                style={{ width: 130 }}
                                value={opened.capability_resolved}
                                onChange={(capability) => patch(opened.id, { capability })}
                                options={CAPS.filter((item) => item.value !== "all").map((item) => ({ value: item.value, label: item.label }))}
                            />
                            <Typography.Text type="secondary">（默认按输出节点判定）</Typography.Text>
                        </Space>

                        <Typography.Text strong>场景路由</Typography.Text>
                        {SCENARIOS.map((scenario) => (
                            <Space key={scenario} size={6} style={{ width: "100%" }}>
                                <Tag style={{ width: 64, textAlign: "center" }}>{SCENARIO_LABEL[scenario]}</Tag>
                                <Select
                                    style={{ width: 340 }}
                                    value={opened.routing_resolved?.[scenario] ?? undefined}
                                    onChange={(workflow) => patch(opened.id, { routing: { ...opened.routing, [scenario]: workflow } })}
                                    options={workflowOptions}
                                    showSearch
                                    optionFilterProp="label"
                                    allowClear
                                />
                            </Space>
                        ))}

                        <Typography.Text strong>参数覆盖（按场景，JSON）</Typography.Text>
                        {SCENARIOS.map((scenario) => (
                            <Space key={`p-${scenario}`} size={6} style={{ width: "100%", alignItems: "flex-start" }}>
                                <Tag style={{ width: 64, textAlign: "center" }}>{SCENARIO_LABEL[scenario]}</Tag>
                                <Input.TextArea
                                    style={{ width: 480, fontFamily: "monospace" }}
                                    rows={2}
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
                            </Space>
                        ))}

                        <Typography.Text strong>输出节点（主工作流）</Typography.Text>
                        <Space wrap>
                            {(opened.output_nodes ?? []).length ? (
                                opened.output_nodes.map((node) => (
                                    <Tag key={node.id}>
                                        {node.id} · {node.classType}
                                    </Tag>
                                ))
                            ) : (
                                <Typography.Text type="secondary">主工作流缺失或没有输出节点</Typography.Text>
                            )}
                        </Space>
                    </Space>
                ) : null}
            </Drawer>
        </Space>
    );
}
