import { useMemo, useState } from "react";
import { App as AntApp, Button, Input, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { CloudDownloadOutlined, SaveOutlined } from "@ant-design/icons";

import { api, type RunningHubField, type RunningHubProfile } from "../api";

const SOURCES: Array<NonNullable<RunningHubField["source"]>> = ["constant", "prompt", "image", "video", "audio"];

type Candidate = { nodeId: string; fieldName: string; fieldType: string; value?: unknown };

/** 从云端图里摊平出可映射的输入（跳过连线输入）。 */
function candidatesOf(graph: unknown): Candidate[] {
    const nodes = (graph ?? {}) as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
    const out: Candidate[] = [];
    for (const [nodeId, node] of Object.entries(nodes)) {
        if (!node || typeof node !== "object" || !node.class_type) continue;
        for (const [fieldName, value] of Object.entries(node.inputs ?? {})) {
            if (Array.isArray(value) && value.length === 2 && typeof value[1] === "number") continue;
            out.push({ nodeId, fieldName, fieldType: typeof value, value });
        }
    }
    return out;
}

/**
 * 档案字段映射的逐条编辑：一行 = 云端某个节点的某个输入。
 * 与画布那套语义一致——读回平台的字段先以「未启用」落进档案，勾选才生效；
 * 取消勾选只改 enabled，不删记录（删了会连名称/来源/序号一起丢）。
 */
export function RunningHubFields({ profile, onSaved }: { profile: RunningHubProfile; onSaved: () => void }) {
    const { message } = AntApp.useApp();
    const [fields, setFields] = useState<RunningHubField[]>(() => profile.fields ?? []);
    const [busy, setBusy] = useState(false);
    const [dirty, setDirty] = useState(false);

    const graph = profile.workflowJson;
    const candidates = useMemo(() => candidatesOf(graph), [graph]);
    const rows = useMemo(() => {
        const known = new Set(fields.map((field) => `${field.nodeId}::${field.fieldName}`));
        const extra = candidates
            .filter((candidate) => !known.has(`${candidate.nodeId}::${candidate.fieldName}`))
            .map((candidate) => ({ id: `${candidate.nodeId}::${candidate.fieldName}`, nodeId: candidate.nodeId, fieldName: candidate.fieldName, fieldType: candidate.fieldType, enabled: false, fieldValue: candidate.value }) as RunningHubField);
        return [...fields, ...extra];
    }, [fields, candidates]);

    const [enabledKeys, setEnabledKeys] = useState<Set<string>>(() => new Set((profile.fields ?? []).filter((field) => field.enabled !== false).map((field) => `${field.nodeId}::${field.fieldName}`)));
    const enabledCount = rows.filter((row) => enabledKeys.has(`${row.nodeId}::${row.fieldName}`)).length;

    const patchField = (key: string, change: Partial<RunningHubField>) => {
        if (change.enabled !== undefined) {
            setEnabledKeys((current) => {
                const next = new Set(current);
                if (change.enabled) next.add(key);
                else next.delete(key);
                return next;
            });
        }
        setFields((current) => {
            const exists = current.some((field) => `${field.nodeId}::${field.fieldName}` === key);
            if (exists) return current.map((field) => (`${field.nodeId}::${field.fieldName}` === key ? { ...field, ...change } : field));
            const seed = rows.find((row) => `${row.nodeId}::${row.fieldName}` === key);
            return seed ? [...current, { ...seed, ...change }] : current;
        });
        setDirty(true);
    };

    const refresh = () => {
        setBusy(true);
        api.refreshRunningHubGraph(profile.id)
            .then((detail) => {
                setFields(detail.fields ?? []);
                setEnabledKeys(new Set((detail.fields ?? []).filter((field) => field.enabled !== false).map((field) => `${field.nodeId}::${field.fieldName}`)));
                setDirty(false);
                message.success("已从平台读回节点图");
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setBusy(false));
    };

    const save = () => {
        setBusy(true);
        api.saveRunningHubProfile({ ...profile, fields })
            .then(() => {
                message.success("映射已保存");
                setEnabledKeys(new Set(fields.filter((field) => field.enabled !== false).map((field) => `${field.nodeId}::${field.fieldName}`)));
                setDirty(false);
                onSaved();
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setBusy(false));
    };

    return (
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
            <Space wrap>
                <Button size="small" icon={<CloudDownloadOutlined />} loading={busy} onClick={refresh}>
                    读平台节点
                </Button>
                <Button size="small" type="primary" icon={<SaveOutlined />} loading={busy} disabled={!dirty} onClick={save}>
                    保存映射
                </Button>
                <Typography.Text type="secondary">
                    已启用 {enabledCount} / {rows.length} 个输入
                </Typography.Text>
            </Space>
            <Table<RunningHubField>
                size="small"
                rowKey={(row) => `${row.nodeId}::${row.fieldName}`}
                dataSource={rows}
                pagination={{ pageSize: 12, hideOnSinglePage: true }}
                columns={[
                    {
                        title: "节点",
                        width: 180,
                        render: (_, row) => (
                            <Space size={4}>
                                <Tag>{row.nodeId}</Tag>
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                    {(graph as Record<string, { class_type?: string }> | undefined)?.[row.nodeId]?.class_type ?? ""}
                                </Typography.Text>
                            </Space>
                        ),
                    },
                    { title: "输入", dataIndex: "fieldName", width: 160, render: (value: string) => <Typography.Text code>{value}</Typography.Text> },
                    { title: "类型", dataIndex: "fieldType", width: 90, render: (value: string | undefined) => value ?? "—" },
                    {
                        title: "显示名",
                        width: 160,
                        render: (_, row) => <Input size="small" value={row.label ?? ""} placeholder="运行时的字段名" onChange={(event) => patchField(`${row.nodeId}::${row.fieldName}`, { label: event.target.value })} />,
                    },
                    {
                        title: "来源",
                        width: 130,
                        render: (_, row) => (
                            <Select
                                size="small"
                                style={{ width: "100%" }}
                                value={row.source ?? "constant"}
                                onChange={(source) => patchField(`${row.nodeId}::${row.fieldName}`, { source })}
                                options={SOURCES.map((value) => ({ value, label: value }))}
                            />
                        ),
                    },
                    {
                        title: "默认值",
                        render: (_, row) =>
                            typeof row.fieldValue === "string" || typeof row.fieldValue === "number" ? (
                                <Input size="small" value={String(row.fieldValue)} onChange={(event) => patchField(`${row.nodeId}::${row.fieldName}`, { fieldValue: event.target.value })} />
                            ) : (
                                <Typography.Text type="secondary">—</Typography.Text>
                            ),
                    },
                    {
                        title: "必填",
                        width: 60,
                        render: (_, row) => <Switch size="small" checked={row.required === true} onChange={(required) => patchField(`${row.nodeId}::${row.fieldName}`, { required })} />,
                    },
                    {
                        title: "启用",
                        width: 60,
                        render: (_, row) => <Switch size="small" checked={row.enabled !== false} onChange={(enabled) => patchField(`${row.nodeId}::${row.fieldName}`, { enabled })} />,
                    },
                ]}
            />
        </Space>
    );
}
