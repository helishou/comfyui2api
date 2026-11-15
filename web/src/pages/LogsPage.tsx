import { useCallback, useEffect, useState } from "react";
import { App as AntApp, Button, Drawer, Input, Popconfirm, Select, Space, Table, Tag, Typography } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import { api, mediaUrl, type GenerationLog } from "../api";

const STATUS = ["succeeded", "failed", "cancelled", "running"];

export function LogsPage() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<GenerationLog[]>([]);
    const [loading, setLoading] = useState(false);
    const [filter, setFilter] = useState<{ status?: string; model?: string; platform?: string }>({});
    const [selected, setSelected] = useState<string[]>([]);
    const [opened, setOpened] = useState<GenerationLog | null>(null);

    const load = useCallback(() => {
        setLoading(true);
        api.logs({ ...filter, limit: 100 })
            .then((value) => {
                setRows(value.data);
                setSelected([]);
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [filter, message]);

    useEffect(load, [load]);

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap>
                <Typography.Title level={5} style={{ margin: 0 }}>
                    生成日志（最近 100 条）
                </Typography.Title>
                <Select allowClear style={{ width: 130 }} placeholder="状态" value={filter.status} onChange={(status) => setFilter((current) => ({ ...current, status }))} options={STATUS.map((value) => ({ value, label: value }))} />
                <Input style={{ width: 200 }} placeholder="平台，如 workflow" value={filter.platform ?? ""} onChange={(event) => setFilter((current) => ({ ...current, platform: event.target.value }))} />
                <Input style={{ width: 220 }} placeholder="模型/工作流名" value={filter.model ?? ""} onChange={(event) => setFilter((current) => ({ ...current, model: event.target.value }))} />
                <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
                    刷新
                </Button>
                <Popconfirm
                    title={`删除选中的 ${selected.length} 条日志？`}
                    disabled={!selected.length}
                    onConfirm={() =>
                        api
                            .removeLogs(selected)
                            .then((value) => {
                                message.success(`已删除 ${value.removed} 条`);
                                load();
                            })
                            .catch((error: Error) => message.error(error.message))
                    }
                >
                    <Button danger disabled={!selected.length}>
                        删除选中
                    </Button>
                </Popconfirm>
            </Space>

            <Table<GenerationLog>
                size="small"
                rowKey="id"
                loading={loading}
                dataSource={rows}
                pagination={{ pageSize: 20, hideOnSinglePage: true }}
                rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys.map(String)) }}
                columns={[
                    { title: "时间", dataIndex: "createdAt", width: 170, render: (value: string) => <Typography.Text type="secondary">{value?.replace("T", " ").slice(0, 19)}</Typography.Text> },
                    {
                        title: "状态",
                        dataIndex: "status",
                        width: 100,
                        render: (status: string) => <Tag color={status === "succeeded" ? "green" : status === "failed" ? "red" : "blue"}>{status}</Tag>,
                    },
                    { title: "平台", dataIndex: "platform", width: 110 },
                    { title: "工作流/模型", dataIndex: "model", render: (value: string | null, row) => value ?? row.workflow ?? "—" },
                    { title: "提示词", dataIndex: "prompt", ellipsis: true, render: (value: string | null) => value ?? "—" },
                    {
                        title: "产物",
                        width: 160,
                        render: (_, row) =>
                            (row.outputs ?? []).length ? (
                                <Space size={4} wrap>
                                    {(row.outputs ?? []).slice(0, 3).map((output, index) => (
                                        <a key={`${row.id}-${index}`} href={mediaUrl(output.url)} target="_blank" rel="noreferrer">
                                            #{index + 1}
                                        </a>
                                    ))}
                                </Space>
                            ) : (
                                "—"
                            ),
                    },
                    {
                        title: "",
                        width: 80,
                        render: (_, row) => (
                            <Button size="small" type="link" onClick={() => setOpened(row)}>
                                详情
                            </Button>
                        ),
                    },
                ]}
            />

            <Drawer width={560} open={Boolean(opened)} title={opened ? `日志 ${opened.id.slice(0, 8)}` : ""} onClose={() => setOpened(null)}>
                {opened ? (
                    <Space direction="vertical" size={10} style={{ width: "100%" }}>
                        <Typography.Text type="secondary">{opened.createdAt}</Typography.Text>
                        <Space wrap>
                            <Tag color={opened.status === "succeeded" ? "green" : "red"}>{opened.status}</Tag>
                            <Tag>{opened.platform}</Tag>
                            {opened.model ? <Tag>{opened.model}</Tag> : null}
                        </Space>
                        {opened.prompt ? <Typography.Paragraph copyable>{opened.prompt}</Typography.Paragraph> : null}
                        {opened.error ? <Typography.Text type="danger">{opened.error}</Typography.Text> : null}
                        <pre className="engine-json">{JSON.stringify({ outputs: opened.outputs, params: opened.params }, null, 2)}</pre>
                    </Space>
                ) : null}
            </Drawer>
        </Space>
    );
}
