import { useCallback, useEffect, useMemo, useState } from "react";
import { PrefTable } from "../components/PrefTable";
import { App as AntApp, Button, Input, Popconfirm, Space, Switch, Table, Tag, Typography } from "antd";
import { ApiOutlined, PlusOutlined, ReloadOutlined } from "@ant-design/icons";

import { LocalEngineControls } from "./LocalEngineControls";
import { api, type ComfyInstance } from "../api";
import { sortableColumn, sortRows, sortStateFrom, type SortState } from "../lib/table-sort";

export function InstancesPage({ onOpenTokenSettings }: { onOpenTokenSettings: () => void }) {
    const { message } = AntApp.useApp();
    const [rawRows, setRawRows] = useState<ComfyInstance[]>([]);
    const [sort, setSort] = useState<SortState>(null);
    const [comfyUrl, setComfyUrl] = useState("");
    const [loading, setLoading] = useState(false);
    const [probe, setProbe] = useState(true);
    const [draft, setDraft] = useState({ url: "", root: "" });

    // 「状态」列没有 dataIndex：未探测沉底，在线排后、离线排前（升序）。
    const rows = useMemo(
        () => sortRows(rawRows, sort, (row, key) => {
            if (key === "status") return row.ready === undefined ? null : row.ready ? 1 : 0;
            return (row as unknown as Record<string, unknown>)[key];
        }),
        [rawRows, sort],
    );

    const load = useCallback(
        (withProbe = probe) => {
            setLoading(true);
            api.instances(withProbe)
                .then((value) => {
                    setRawRows(value.data);
                    setComfyUrl(value.comfyUrl);
                })
                .catch((error: Error) => message.error(error.message))
                .finally(() => setLoading(false));
        },
        [message, probe],
    );

    useEffect(() => load(), [load]);

    const add = () => {
        if (!draft.url.trim()) return;
        api.addInstance(draft.url.trim(), draft.root.trim())
            .then(() => {
                message.success("已添加");
                setDraft({ url: "", root: "" });
                load();
            })
            .catch((error: Error) => message.error(error.message));
    };

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <LocalEngineControls onOpenTokenSettings={onOpenTokenSettings} />
            <Space wrap>
                <Typography.Title level={5} style={{ margin: 0 }}>
                    ComfyUI 实例
                </Typography.Title>
                <Typography.Text type="secondary">
                    当前默认：<Typography.Text code>{comfyUrl}</Typography.Text>
                </Typography.Text>
                <Button icon={<ReloadOutlined />} onClick={() => load()} loading={loading}>
                    刷新
                </Button>
                <Space size={4}>
                    <Switch size="small" checked={probe} onChange={setProbe} />
                    <Typography.Text type="secondary">顺带探活（/system_stats）</Typography.Text>
                </Space>
            </Space>

            <Space wrap>
                <Input style={{ width: 260 }} placeholder="http://127.0.0.1:8188" value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
                <Input style={{ width: 300 }} placeholder="本机根目录（可选，如 E:/ComfyUI；填了走直连落盘）" value={draft.root} onChange={(event) => setDraft({ ...draft, root: event.target.value })} />
                <Button type="primary" icon={<PlusOutlined />} onClick={add}>
                    添加实例
                </Button>
            </Space>

            <PrefTable<ComfyInstance> tableKey="instancespage-1"
                size="small"
                rowKey="url"
                loading={loading}
                dataSource={rows}
                onChange={(_page, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                pagination={false}
                scroll={{ x: "max-content" }}
                columns={[
                    { title: "地址", dataIndex: "url", ...sortableColumn("url", sort), render: (url: string) => <Typography.Text code>{url}</Typography.Text> },
                    {
                        title: "本机根目录",
                        dataIndex: "root",
                        width: 280,
                        ...sortableColumn("root", sort),
                        render: (root: string | null, row) => (
                            <Input
                                size="small"
                                defaultValue={root ?? ""}
                                placeholder="留空=走 HTTP 上传"
                                onBlur={(event) => {
                                    const value = event.target.value.trim();
                                    if (value === (root ?? "")) return;
                                    api
                                        .setInstanceRoot(row.url, value)
                                        .then(() => message.success("已保存"))
                                        .catch((error: Error) => message.error(error.message));
                                }}
                            />
                        ),
                    },
                    {
                        title: "状态",
                        width: 200,
                        ...sortableColumn("status", sort),
                        render: (_, row) =>
                            row.ready === undefined ? (
                                <Typography.Text type="secondary">未探测</Typography.Text>
                            ) : row.ready ? (
                                <Space size={4}>
                                    <Tag color="green">在线</Tag>
                                    <Typography.Text type="secondary">{row.device ?? ""}</Typography.Text>
                                </Space>
                            ) : (
                                <Space size={4}>
                                    <Tag color="red">离线</Tag>
                                    <Typography.Text type="secondary" ellipsis style={{ maxWidth: 120 }}>
                                        {row.error}
                                    </Typography.Text>
                                </Space>
                            ),
                    },
                    {
                        title: "",
                        width: 90,
                        render: (_, row) => (
                            <Popconfirm
                                title={`移除 ${row.url}？`}
                                onConfirm={() =>
                                    api
                                        .removeInstance(row.url)
                                        .then(() => {
                                            message.success("已移除");
                                            load();
                                        })
                                        .catch((error: Error) => message.error(error.message))
                                }
                            >
                                <Button size="small" type="link" danger icon={<ApiOutlined />}>
                                    移除
                                </Button>
                            </Popconfirm>
                        ),
                    },
                ]}
            />
            <Typography.Text type="secondary">
                实例列表存在数据目录的 comfyui-instances.json；默认执行地址仍取设置里的 comfyui.url（serve --comfy 或环境变量）。
            </Typography.Text>
        </Space>
    );
}
