import { useCallback, useMemo, useState } from "react";
import { Alert, App as AntApp, Button, Card, Checkbox, Space, Table, Tag, Typography } from "antd";
import { ReloadOutlined, SyncOutlined } from "@ant-design/icons";
import { Link } from "react-router-dom";

import { api, type SyncCheckRow } from "../api";

import { syncStatusMeta } from "../lib/workflow-sync-status";
import "./workflow-sync.css";

/** 一键对比全部工作流与 ComfyUI 原流的差异，勾选后批量同步；可忽略某流以后默认不对比。 */
export function WorkflowSyncPanel() {
    const { message } = AntApp.useApp();
    const [rows, setRows] = useState<SyncCheckRow[]>([]);
    const [counts, setCounts] = useState<Record<string, number>>({});
    const [checking, setChecking] = useState(false);
    const [selected, setSelected] = useState<string[]>([]);
    const [syncing, setSyncing] = useState(false);

    const check = useCallback(async () => {
        setChecking(true);
        try {
            const res = await api.syncCheck();
            setRows(res.data);
            setCounts(res.counts ?? {});
            // 默认勾选所有「已改动」的流
            setSelected(res.data.filter((r) => r.state === "changed").map((r) => r.name));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setChecking(false);
        }
    }, [message]);

    const applySync = async () => {
        if (!selected.length) { message.warning("先勾选要同步的工作流"); return; }
        setSyncing(true);
        try {
            const res = await api.syncApply(selected);
            const failed = res.results.filter((r) => !r.ok);
            if (failed.length) message.warning(`${res.synced} 个成功，${failed.length} 个失败：${failed[0].error}`);
            else message.success(`已同步 ${res.synced} 个工作流`);
            await check();
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSyncing(false);
        }
    };

    const toggleIgnore = async (name: string, ignore: boolean) => {
        try {
            await api.setIgnoreSync(name, ignore);
            message.success(ignore ? "已忽略，以后对比跳过该流" : "已取消忽略");
            await check();
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        }
    };

    const changeable = useMemo(() => rows.filter((r) => r.state === "changed"), [rows]);

    const columns = [
        {
            title: "选择",
            key: "sel",
            width: 60,
            render: (_: unknown, row: SyncCheckRow) => (
                <Checkbox
                    aria-label={`选择工作流：${row.title || row.name}`}
                    checked={selected.includes(row.name)}
                    disabled={row.state !== "changed"}
                    onChange={(e) => setSelected((cur) => e.target.checked ? [...cur, row.name] : cur.filter((n) => n !== row.name))}
                />
            ),
        },
        { title: "工作流", dataIndex: "title", key: "title", render: (v: string, row: SyncCheckRow) => <Link to={`/w/${encodeURIComponent(row.name)}`}>{v || row.name}</Link> },
        {
            title: "状态", dataIndex: "state", key: "state",
            render: (s: SyncCheckRow["state"], row: SyncCheckRow) => (
                <Space size={4}>
                    <Tag color={syncStatusMeta[s].color}>{syncStatusMeta[s].label}</Tag>
                    {row.error ? <Typography.Text type="danger" style={{ fontSize: 11 }}>{row.error}</Typography.Text> : null}
                </Space>
            ),
        },
        {
            title: "操作", key: "op", width: 160,
            render: (_: unknown, row: SyncCheckRow) => {
                return row.source ? (
                    <Button size="small" onClick={() => toggleIgnore(row.name, row.state !== "ignored")}>
                        {row.state === "ignored" ? "取消忽略" : "忽略此流"}
                    </Button>
                ) : null;
            },
        },
    ];

    return (
        <Card
            className="workflow-sync"
            title="ComfyUI 同步对比"
            extra={<Space wrap>
                <Button icon={<ReloadOutlined />} loading={checking} onClick={check}>一键对比全部</Button>
                <Button type="primary" icon={<SyncOutlined />} loading={syncing} disabled={!selected.length} onClick={applySync}>
                    同步选中（{selected.length}）
                </Button>
            </Space>}
        >
            <Alert
                type="info" showIcon style={{ marginBottom: 12 }}
                message="检查已关联的 ComfyUI 原文件自上次导入或同步后是否改动。同步会用原文件更新库中的节点图。"
            />
            {counts.no_source > 0 ? (
                <Alert type="info" showIcon style={{ marginBottom: 12 }}
                    message={`${counts.no_source} 个工作流没有可用的原文件关联记录`}
                    description="这些工作流仍可使用，无需重新导入。现有记录不能判断它们最初从哪里导入；需要恢复同步时，请先核对原来的 ComfyUI 实例和文件，再从备份恢复对应的关联记录。"
                />
            ) : null}
            {Object.keys(counts).length ? (
                <Space wrap style={{ marginBottom: 12 }}>
                    {Object.entries(syncStatusMeta).map(([key, meta]) => (
                        <Tag key={key} color={meta.color}>{meta.label}：{counts[key] ?? 0}</Tag>
                    ))}
                </Space>
            ) : null}
            <Table
                rowKey="name" size="small" dataSource={rows} columns={columns as never}
                pagination={false} scroll={{ y: 500 }}
                locale={{ emptyText: rows.length ? "无" : "点「一键对比全部」开始检测" }}
            />
            {changeable.length ? (
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    共 {changeable.length} 个流检测到 ComfyUI 原图已改动。
                </Typography.Text>
            ) : null}
        </Card>
    );
}
