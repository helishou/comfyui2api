import { useCallback, useEffect, useMemo, useState } from "react";
import { PrefTable } from "../components/PrefTable";
import { Alert, App as AntApp, Button, Card, Empty, InputNumber, Space, Switch, Table, Tag, Tooltip, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { api, type DebugLogEntry, type DebugState } from "../api";
import { formatLocalTime } from "../lib/local-time";
import { sortableColumn, sortRows, sortStateFrom, type SortState } from "../lib/table-sort";

const KIND_LABEL: Record<DebugLogEntry["kind"], string> = {
    image: "图片",
    video: "视频",
    audio: "音频",
    text: "文字",
    other: "开关",
};

const KIND_COLOR: Record<DebugLogEntry["kind"], string> = {
    image: "blue",
    video: "purple",
    audio: "cyan",
    text: "green",
    other: "default",
};

/**
 * 调试模式：打开后 /v1 生成类请求一律回 mock（假图/假视频/假音频），不占用显卡。
 * 每次命中都写一行到 `<dataDir>/debug-mock.log`，页面按时间倒序读回来。
 */
export function DebugPage() {
    const { message } = AntApp.useApp();
    const [state, setState] = useState<DebugState | null>(null);
    const [logPath, setLogPath] = useState("");
    const [rawRows, setRawRows] = useState<DebugLogEntry[]>([]);
    const [sort, setSort] = useState<SortState>(null);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);

    const rows = useMemo(
        () => sortRows(rawRows, sort, (row, key) => (row as unknown as Record<string, unknown>)[key]),
        [rawRows, sort],
    );

    const refresh = useCallback(() => {
        setLoading(true);
        Promise.all([api.debugState(), api.debugLogs(200)])
            .then(([st, log]) => {
                setState(st);
                setLogPath(st.logPath);
                setRawRows(log.data);
                setTotal(log.total);
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setLoading(false));
    }, [message]);

    useEffect(() => { refresh(); }, [refresh]);

    const toggle = (enabled: boolean) => {
        setSaving(true);
        api.setDebug({ enabled })
            .then((next) => { setState(next); message.success(enabled ? "调试模式已打开：请求返回 mock" : "调试模式已关闭"); refresh(); })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setSaving(false));
    };

    const changeDelay = (value: number | null) => {
        const delayMs = Math.max(0, Math.min(Math.round(value ?? 0), 30_000));
        setSaving(true);
        api.setDebug({ delayMs })
            .then((next) => { setState(next); message.success(delayMs ? `已加 ${delayMs}ms 延迟` : "已取消延迟"); })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setSaving(false));
    };

    const columns: ColumnsType<DebugLogEntry> = [
        {
            title: "时间",
            dataIndex: "at",
            width: 150,
            ...sortableColumn("at", sort),
            render: (value: string) => <Typography.Text style={{ fontSize: 12 }}>{formatLocalTime(value)}</Typography.Text>,
        },
        {
            title: "类型",
            dataIndex: "kind",
            width: 74,
            ...sortableColumn("kind", sort),
            render: (kind: DebugLogEntry["kind"]) => <Tag color={KIND_COLOR[kind]}>{KIND_LABEL[kind] ?? kind}</Tag>,
        },
        {
            title: "请求",
            dataIndex: "path",
            width: 200,
            render: (value: string) => <Typography.Text style={{ fontSize: 12 }} code>{value}</Typography.Text>,
        },
        {
            title: "模型 / 说明",
            dataIndex: "model",
            ellipsis: true,
            render: (_: unknown, row) => (
                <Typography.Text style={{ fontSize: 12 }}>{row.model ?? row.note ?? "—"}</Typography.Text>
            ),
        },
        {
            title: "产物",
            dataIndex: "bytes",
            width: 92,
            render: (bytes: number, row) => (bytes ? `${(bytes / 1024).toFixed(1)} KB` : row.taskId ? "—" : ""),
        },
        {
            title: "任务",
            dataIndex: "taskId",
            width: 190,
            render: (value: string | null) => (value ? <Typography.Text copyable={{ text: value }} style={{ fontSize: 11 }}>{value.slice(0, 18)}…</Typography.Text> : "—"),
        },
        {
            title: "提示词",
            dataIndex: "prompt",
            ellipsis: true,
            render: (value: string | null) => (value ? <Tooltip title={value}><Typography.Text type="secondary" style={{ fontSize: 12 }}>{value}</Typography.Text></Tooltip> : <Typography.Text type="secondary">—</Typography.Text>),
        },
    ];

    return (
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
            <Card
                size="small"
                title="调试模式"
                extra={(
                    <Switch
                        checked={Boolean(state?.enabled)}
                        loading={saving}
                        onChange={toggle}
                        checkedChildren="开"
                        unCheckedChildren="关"
                    />
                )}
            >
                <Space direction="vertical" size={10} style={{ width: "100%" }}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        打开后，<Typography.Text code>/v1/images/generations</Typography.Text>、
                        <Typography.Text code>/v1/images/edits</Typography.Text>、
                        <Typography.Text code>/v1/videos</Typography.Text>、
                        <Typography.Text code>/v1/audio/speech</Typography.Text>
                        一律返回本地合成的假产物，不再提交 ComfyUI；任务表会写一条 <Typography.Text code>mock: true</Typography.Text> 的完成任务。
                    </Typography.Text>
                    <Space size={12} wrap>
                        <Space size={6}>
                            <Typography.Text style={{ fontSize: 12 }}>人为延迟</Typography.Text>
                            <InputNumber
                                size="small"
                                min={0}
                                max={30_000}
                                step={500}
                                value={state?.delayMs ?? 0}
                                onChange={changeDelay}
                                addonAfter="ms"
                                style={{ width: 130 }}
                            />
                        </Space>
                        <Button size="small" onClick={() => api.debugPreview("image").then((v) => { window.open(v.file.url, "_blank"); refresh(); }).catch((e: Error) => message.error(e.message))}>
                            造一张假图
                        </Button>
                        <Button size="small" onClick={refresh} loading={loading}>刷新</Button>
                        <Button
                            size="small"
                            danger
                            onClick={() => api.clearDebugLogs().then(() => { message.success("调试日志已清空"); refresh(); }).catch((e: Error) => message.error(e.message))}
                        >
                            清空日志
                        </Button>
                        {state?.enabled ? <Tag color="red">当前所有生成请求都在走 mock</Tag> : null}
                    </Space>
                    {logPath ? (
                        <Typography.Text type="secondary" style={{ fontSize: 11 }} copyable={{ text: logPath }}>
                            日志文件：{logPath}（共 {total} 行）
                        </Typography.Text>
                    ) : null}
                </Space>
            </Card>

            {state?.enabled ? (
                <Alert
                    type="warning"
                    showIcon
                    message="调试模式开着"
                    description="画布/前端接这里会拿到假产物；联调完记得关掉，否则真实出图请求不会进入 ComfyUI。"
                />
            ) : null}

            <Card size="small" title={`命中记录（最近 ${rows.length} 条）`}>
                {rows.length ? (
                    <PrefTable tableKey="debugpage-1"
                        size="small"
                        rowKey={(row) => `${row.at}-${row.path}-${row.taskId ?? ""}-${row.bytes}`}
                        columns={columns}
                        dataSource={rows}
                        onChange={(_page, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                        loading={loading}
                        pagination={{ pageSize: 20, size: "small", showSizeChanger: false }}
                        scroll={{ x: "max-content" }}
                    />
                ) : (
                    <Empty description={loading ? "加载中…" : "还没有命中：打开开关后发一次生成请求"} />
                )}
            </Card>
        </Space>
    );
}
