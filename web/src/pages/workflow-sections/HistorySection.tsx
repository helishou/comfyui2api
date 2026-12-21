import { Button, Space, Tag, Typography } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import type { RunSummary } from "../../api";
import { Link } from "react-router-dom";
import { runDetailPath } from "../../lib/task-views";
import { runStatusColor, runStatusLabel } from "../../lib/run-history";
import { OutputPreview } from "../../components/RunMediaPreview";
import { PrefTable } from "../../components/PrefTable";
import { formatLocalTime } from "../../lib/local-time";

export function HistorySection({ history, historyLoading, loadHistory }: { history: RunSummary[]; historyLoading: boolean; loadHistory: () => void }) {
    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space>
                <Button size="small" icon={<ReloadOutlined />} onClick={loadHistory} loading={historyLoading}>
                    刷新
                </Button>
                <Typography.Text type="secondary">这个工作流的最近 50 次执行</Typography.Text>
            </Space>
            <PrefTable<RunSummary> tableKey="workflowpage-history"
                size="small"
                rowKey="id"
                loading={historyLoading}
                dataSource={history}
                pagination={{ pageSize: 10, hideOnSinglePage: true }}
                columns={[
                    { title: "任务", width: 80, render: (_, row) => <Link to={runDetailPath(row.id)}>详情</Link> },
                    { title: "时间", dataIndex: "createdAt", width: 170, render: (value: string) => <Typography.Text type="secondary">{formatLocalTime(value)}</Typography.Text> },
                    { title: "状态", dataIndex: "status", width: 100, render: (value: string) => <Tag color={runStatusColor(value)}>{runStatusLabel(value)}</Tag> },
                    { title: "提示词", dataIndex: "prompt", ellipsis: true, render: (value: string | null) => value ?? "—" },
                    { title: "错误", dataIndex: "error", ellipsis: true, render: (value: string | null) => (value ? <Typography.Text type="danger">{value}</Typography.Text> : "—") },
                    {
                        title: "产物",
                        width: 140,
                        render: (_, row) => {
                            return <Space size={6} wrap>
                                {row.previewOutputs.map((output, index) => <OutputPreview key={output.url} output={output} index={index} />)}
                                {row.outputCount > row.previewOutputs.length && <Link to={runDetailPath(row.id)}>+{row.outputCount - row.previewOutputs.length}</Link>}
                                {!row.outputCount && "—"}
                            </Space>;
                        },
                    },
                ]}
            />
        </Space>
    );
}
