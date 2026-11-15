import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Drawer, Input, Segmented, Select, Space, Switch, Table, Tag, Tooltip, Typography } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import { api, type EngineModel, type ModelCapability } from "../api";

const CAPS: Array<{ value: "all" | ModelCapability; label: string }> = [
    { value: "all", label: "全部" },
    { value: "image", label: "图像" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "workflow", label: "图" },
];

const CAP_COLOR: Record<ModelCapability, string> = { image: "blue", video: "purple", audio: "gold", workflow: "default" };

/**
 * 模型视图：工作流/云端档案 → 可调用模型（输入槽 + 能力 + 参数）。
 * 能力是从图里派生的，这里只改"人的判断"：是否暴露、别名、标签、描述。
 */
export function ModelsPage() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<EngineModel[]>([]);
    const [loading, setLoading] = useState(false);
    const [cap, setCap] = useState<"all" | ModelCapability>("all");
    const [opened, setOpened] = useState<EngineModel | null>(null);

    const load = useCallback(() => {
        setLoading(true);
        api.models()
            .then((value) => setRows(value.data))
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(load, [load]);

    const patch = (id: string, change: Parameters<typeof api.saveModel>[1]) =>
        api.saveModel(id, change)
            .then((model) => {
                setRows((current) => current.map((row) => (row.id === id ? model : row)));
                setOpened((current) => (current && current.id === id ? model : current));
                message.success("已保存");
            })
            .catch((error: Error) => message.error(error.message));

    const visible = cap === "all" ? rows : rows.filter((row) => row.capability === cap);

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
                <Typography.Text type="secondary">能力从输出节点派生；暴露开关决定它是否出现在 /v1/models 里。</Typography.Text>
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
                                    {row.title}
                                </Button>
                                {row.builtin ? <Tag>内置</Tag> : null}
                                {row.alias ? <Tag color="cyan">别名 {row.alias}</Tag> : null}
                            </Space>
                        ),
                    },
                    {
                        title: "能力",
                        width: 100,
                        render: (_, row) => <Tag color={CAP_COLOR[row.capability]}>{row.capability}</Tag>,
                    },
                    {
                        title: "输入槽",
                        width: 200,
                        render: (_, row) => (
                            <Space size={4} wrap>
                                {row.inputs.images ? <Tag color="blue">图 ×{row.inputs.images}</Tag> : null}
                                {row.inputs.videos ? <Tag color="purple">视频 ×{row.inputs.videos}</Tag> : null}
                                {row.inputs.audios ? <Tag color="gold">音频 ×{row.inputs.audios}</Tag> : null}
                                {!row.inputs.images && !row.inputs.videos && !row.inputs.audios ? <Typography.Text type="secondary">纯文本</Typography.Text> : null}
                            </Space>
                        ),
                    },
                    {
                        title: "时长",
                        width: 110,
                        render: (_, row) => (row.duration ? `${row.duration.node_id}.${row.duration.input}（${row.duration.unit}）` : <Typography.Text type="secondary">—</Typography.Text>),
                    },
                    { title: "字段", dataIndex: "field_count", width: 70, render: (value: number) => `${value} 个` },
                    {
                        title: "来源",
                        dataIndex: "source",
                        width: 120,
                        render: (value: string, row) => (
                            <Space size={4}>
                                <Tag color={value === "runninghub" ? "volcano" : "green"}>{value === "runninghub" ? "RunningHub" : "本地工作流"}</Tag>
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                    {row.run_target}
                                </Typography.Text>
                            </Space>
                        ),
                    },
                    {
                        title: "对外暴露",
                        width: 100,
                        render: (_, row) => <Switch size="small" checked={row.exposed} onChange={(exposed) => patch(row.id, { exposed })} />,
                    },
                    {
                        title: "",
                        width: 70,
                        render: (_, row) => (
                            <Button size="small" type="link" onClick={() => setOpened(row)}>
                                详情
                            </Button>
                        ),
                    },
                ]}
            />

            <Drawer
                width={600}
                open={Boolean(opened)}
                title={opened ? `模型：${opened.title}` : ""}
                onClose={() => setOpened(null)}
            >
                {opened ? (
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        <Space wrap>
                            <Tag color={CAP_COLOR[opened.capability]}>{opened.capability}</Tag>
                            <Typography.Text type="secondary" copyable={{ text: opened.id }}>
                                {opened.id}
                            </Typography.Text>
                            {opened.builtin ? <Tag>内置</Tag> : null}
                        </Space>
                        <Space wrap size={4}>
                            <Typography.Text type="secondary">能力覆盖</Typography.Text>
                            <Select
                                size="small"
                                style={{ width: 130 }}
                                value={opened.capability}
                                onChange={(capability) => patch(opened.id, { capability })}
                                options={CAPS.filter((item) => item.value !== "all").map((item) => ({ value: item.value, label: item.label }))}
                            />
                            <Typography.Text type="secondary">（默认按输出节点自动判定）</Typography.Text>
                        </Space>
                        <Space wrap size={4}>
                            <Typography.Text type="secondary">别名</Typography.Text>
                            <Input
                                size="small"
                                style={{ width: 260 }}
                                placeholder="调用时可用这个 id，例如 h3-fast"
                                defaultValue={opened.alias ?? ""}
                                onBlur={(event) => patch(opened.id, { alias: event.target.value.trim() })}
                            />
                        </Space>
                        <Space wrap size={4} style={{ width: "100%" }}>
                            <Typography.Text type="secondary">描述</Typography.Text>
                            <Input.TextArea rows={2} defaultValue={opened.description ?? ""} onBlur={(event) => patch(opened.id, { description: event.target.value })} />
                        </Space>
                        <Space wrap size={4}>
                            <Typography.Text type="secondary">标签</Typography.Text>
                            <Select
                                mode="tags"
                                size="small"
                                style={{ minWidth: 320 }}
                                placeholder="回车添加，例如 图生视频 / 快"
                                defaultValue={opened.tags}
                                onChange={(tags) => patch(opened.id, { tags })}
                            />
                        </Space>
                        <Typography.Text strong>输入槽</Typography.Text>
                        <Space wrap>
                            {opened.inputs.image_field_ids.length ? (
                                opened.inputs.image_field_ids.map((fieldId) => <Tag key={fieldId} color="blue">{fieldId}</Tag>)
                            ) : (
                                <Typography.Text type="secondary">没有图片输入槽</Typography.Text>
                            )}
                        </Space>
                        <Typography.Text strong>输出节点（{opened.output_nodes.length}）</Typography.Text>
                        <Space wrap>
                            {opened.output_nodes.map((node) => (
                                <Tooltip key={node.id} title={node.class_type}>
                                    <Tag>
                                        {node.id} · {node.class_type}
                                    </Tag>
                                </Tooltip>
                            ))}
                        </Space>
                        <Typography.Text strong>时长注入</Typography.Text>
                        <Typography.Text type="secondary">
                            {opened.duration ? `${opened.duration.node_id}.${opened.duration.input}（${opened.duration.unit}）` : "未配置"}
                        </Typography.Text>
                    </Space>
                ) : null}
            </Drawer>
        </Space>
    );
}
