import { Button, Space, Tag, Typography } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import { mediaUrl } from "../../api";
import { PrefTable } from "../../components/PrefTable";
import { formatLocalTime } from "../../lib/local-time";

export function HistorySection({ history, historyLoading, loadHistory }: { history: any[]; historyLoading: boolean; loadHistory: () => void }) {
    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space>
                <Button size="small" icon={<ReloadOutlined />} onClick={loadHistory} loading={historyLoading}>
                    刷新
                </Button>
                <Typography.Text type="secondary">这个工作流的运行记录（来自生成日志）</Typography.Text>
            </Space>
            <PrefTable<any> tableKey="workflowpage-history"
                size="small"
                rowKey="id"
                loading={historyLoading}
                dataSource={history}
                pagination={{ pageSize: 10, hideOnSinglePage: true }}
                columns={[
                    { title: "时间", dataIndex: "createdAt", width: 170, render: (value: string) => <Typography.Text type="secondary">{formatLocalTime(value)}</Typography.Text> },
                    { title: "状态", dataIndex: "status", width: 100, render: (value: string) => <Tag color={value === "success" ? "green" : value === "failed" ? "red" : "blue"}>{value}</Tag> },
                    { title: "提示词", dataIndex: "prompt", ellipsis: true, render: (value: string | null) => value ?? "—" },
                    { title: "错误", dataIndex: "error", ellipsis: true, render: (value: string | null) => (value ? <Typography.Text type="danger">{value}</Typography.Text> : "—") },
                    {
                        title: "产物",
                        width: 140,
                        render: (_, row) => {
                            const outputs = (row.outputs ?? []).filter((output: any) => output.url);
                            if (!outputs.length) return "—";
                            return (
                                <Space size={6} wrap>
                                    {outputs.slice(0, 4).map((output: any, index: number) => {
                                        const url = mediaUrl(output.url);
                                        const video = /\.(mp4|webm|mov|m4v|mkv)$/i.test(output.url);
                                        return (
                                            <a key={`${row.id}-${index}`} href={url} target="_blank" rel="noreferrer" title={output.url}>
                                                {video ? <video src={url} className="cover-thumb" muted playsInline preload="metadata" /> : <img src={url} className="cover-thumb" loading="lazy" alt="" />}
                                            </a>
                                        );
                                    })}
                                    {outputs.length > 4 ? <Typography.Text type="secondary">+{outputs.length - 4}</Typography.Text> : null}
                                </Space>
                            );
                        },
                    },
                ]}
            />
        </Space>
    );
}
