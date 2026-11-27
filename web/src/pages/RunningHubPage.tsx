import { useCallback, useEffect, useMemo, useState } from "react";
import { PrefTable } from "../components/PrefTable";
import { App as AntApp, Alert, Button, Card, Input, InputNumber, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { CloudUploadOutlined, ReloadOutlined, SyncOutlined } from "@ant-design/icons";

import { api, type RunningHubConfigView, type RunningHubProfile, type RunningHubSession, type WorkflowSummary } from "../api";
import { RunningHubFields } from "../components/RunningHubFields";
import { sortableColumn, sortRows, sortStateFrom, type SortState } from "../lib/table-sort";

const MASK = "********";

export function RunningHubPage() {
    const { message } = AntApp.useApp();
    const [config, setConfig] = useState<RunningHubConfigView | null>(null);
    const [session, setSession] = useState<RunningHubSession | null>(null);
    const [profiles, setProfiles] = useState<RunningHubProfile[]>([]);
    const [sort, setSort] = useState<SortState>(null);
    const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
    const [target, setTarget] = useState<string>("");
    const [site, setSite] = useState<string>("default");
    const [saving, setSaving] = useState(false);
    const [token, setToken] = useState("");
    const [busy, setBusy] = useState(false);

    const load = useCallback(() => {
        api.runninghub()
            .then((value) => {
                setConfig(value.config);
                setSession(value.session);
            })
            .catch((error: Error) => message.error(error.message));
        api.runningHubProfiles()
            .then((value) => setProfiles(value.data))
            .catch((error: Error) => message.error(error.message));
        api.workflows()
            .then((value) => setWorkflows(value.data))
            .catch((error: Error) => message.error(error.message));
    }, [message]);

    useEffect(load, [load]);

    // 「字段」列按 fields.length 排，其余列直接取字段值。
    const rows = useMemo(
        () => sortRows(profiles, sort, (row, key) => (key === "fields" ? (row.fields ?? []).length : (row as unknown as Record<string, unknown>)[key])),
        [profiles, sort],
    );

    const patch = (change: Partial<RunningHubConfigView>) => setConfig((current) => (current ? { ...current, ...change } : current));

    const save = () => {
        if (!config) return;
        setSaving(true);
        api.saveRunningHub(config)
            .then((value) => {
                setConfig(value.config);
                message.success("已保存（密钥是掩码回显，没改就不会动）");
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setSaving(false));
    };

    const publish = () => {
        if (!target) return;
        setBusy(true);
        api.publishRunningHub(target, site === "default" ? undefined : site)
            .then((result) => {
                message.success(`已发布：${String((result as { workflowId?: string }).workflowId ?? "")}`);
                load();
            })
            .catch((error: Error) => message.error(error.message))
            .finally(() => setBusy(false));
    };

    if (!config) return <Alert type="info" message="读取中…" />;

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap>
                <Typography.Title level={5} style={{ margin: 0 }}>
                    RunningHub
                </Typography.Title>
                <Tag color={session?.connected ? "green" : "default"}>{session?.connected ? `网页会话已连接${session.source ? `（${session.source}）` : ""}` : "网页会话未连接"}</Tag>
                <Typography.Text type="secondary">上传本地工作流需要会话；跑了任务才需要 API Key。</Typography.Text>
            </Space>

            <Card size="small" title="API 配置">
                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                    <Space wrap size={12}>
                        <Space size={4}>
                            <Typography.Text type="secondary">站点地址</Typography.Text>
                            <Input style={{ width: 260 }} value={config.baseUrl} onChange={(event) => patch({ baseUrl: event.target.value })} />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">调用类型</Typography.Text>
                            <Select
                                style={{ width: 140 }}
                                value={config.mode}
                                onChange={(mode) => patch({ mode })}
                                options={[
                                    { value: "workflow", label: "工作流" },
                                    { value: "app", label: "AI 应用" },
                                ]}
                            />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">实例</Typography.Text>
                            <Select
                                style={{ width: 120 }}
                                value={config.instanceType}
                                onChange={(instanceType) => patch({ instanceType })}
                                options={[
                                    { value: "default", label: "标准" },
                                    { value: "plus", label: "Plus" },
                                    { value: "ultra", label: "Ultra" },
                                ]}
                            />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">并发</Typography.Text>
                            <InputNumber style={{ width: 90 }} min={1} max={8} value={config.concurrency} onChange={(value) => patch({ concurrency: Number(value ?? 1) })} />
                        </Space>
                    </Space>
                    <Space wrap size={12}>
                        <Space size={4}>
                            <Typography.Text type="secondary">API Key</Typography.Text>
                            <Input.Password style={{ width: 300 }} placeholder={MASK} value={config.apiKey} onChange={(event) => patch({ apiKey: event.target.value })} />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">国内站 Key</Typography.Text>
                            <Input.Password style={{ width: 220 }} placeholder={MASK} value={config.siteApiKeys.cn} onChange={(event) => patch({ siteApiKeys: { ...config.siteApiKeys, cn: event.target.value } })} />
                        </Space>
                        <Space size={4}>
                            <Typography.Text type="secondary">国际站 Key</Typography.Text>
                            <Input.Password style={{ width: 220 }} placeholder={MASK} value={config.siteApiKeys.ai} onChange={(event) => patch({ siteApiKeys: { ...config.siteApiKeys, ai: event.target.value } })} />
                        </Space>
                    </Space>
                    <Space wrap size={12}>
                        {config.mode === "app" ? (
                            <Space size={4}>
                                <Typography.Text type="secondary">应用 ID</Typography.Text>
                                <Input style={{ width: 240 }} value={config.appId} onChange={(event) => patch({ appId: event.target.value })} />
                            </Space>
                        ) : (
                            <Space size={4}>
                                <Typography.Text type="secondary">工作流 ID</Typography.Text>
                                <Input style={{ width: 240 }} value={config.workflowId} onChange={(event) => patch({ workflowId: event.target.value })} />
                            </Space>
                        )}
                        <Space size={4}>
                            <Switch size="small" checked={config.useWallet} onChange={(useWallet) => patch({ useWallet })} />
                            <Typography.Text type="secondary">用钱包额度</Typography.Text>
                        </Space>
                        <Button type="primary" loading={saving} onClick={save}>
                            保存配置
                        </Button>
                    </Space>
                </Space>
            </Card>

            <Card size="small" title="网页会话（上传工作流用）">
                <Space wrap>
                    <Input.Password style={{ width: 320 }} placeholder="粘贴 Rh-Accesstoken" value={token} onChange={(event) => setToken(event.target.value)} />
                    <Button
                        onClick={() =>
                            api
                                .runningHubSession({ token }, site === "default" ? undefined : site)
                                .then((value) => {
                                    setSession(value);
                                    message.success(value.connected ? "已连接" : "仍然未连接");
                                })
                                .catch((error: Error) => message.error(error.message))
                        }
                        disabled={!token.trim()}
                    >
                        使用令牌
                    </Button>
                    <Button
                        onClick={() =>
                            api
                                .runningHubSession("import", site === "default" ? undefined : site)
                                .then((value) => {
                                    setSession(value);
                                    message.success(value.connected ? "已从浏览器导入" : "浏览器里没找到登录态");
                                })
                                .catch((error: Error) => message.error(error.message))
                        }
                    >
                        从本机浏览器导入
                    </Button>
                    <Popconfirm
                        title="断开当前站点会话？"
                        onConfirm={() =>
                            api
                                .runningHubSession("disconnect", site === "default" ? undefined : site)
                                .then((value) => {
                                    setSession(value);
                                    message.success("已断开");
                                })
                                .catch((error: Error) => message.error(error.message))
                        }
                    >
                        <Button danger disabled={!session?.connected}>
                            断开
                        </Button>
                    </Popconfirm>
                    <Select
                        style={{ width: 130 }}
                        value={site}
                        onChange={setSite}
                        options={[
                            { value: "default", label: "默认站点" },
                            { value: "cn", label: "国内站" },
                            { value: "ai", label: "国际站" },
                        ]}
                    />
                </Space>
            </Card>

            <Card
                size="small"
                title={`云端工作流档案（${profiles.length}）`}
                extra={
                    <Space>
                        <Select
                            style={{ width: 240 }}
                            placeholder="选一个本地工作流发布上去"
                            value={target || undefined}
                            onChange={setTarget}
                            showSearch
                            optionFilterProp="label"
                            options={workflows.map((workflow) => ({ value: workflow.name, label: workflow.config?.title || workflow.name }))}
                        />
                        <Button type="primary" icon={<CloudUploadOutlined />} loading={busy} disabled={!target} onClick={publish}>
                            发布到 RunningHub
                        </Button>
                        <Button icon={<ReloadOutlined />} onClick={load}>
                            刷新
                        </Button>
                    </Space>
                }
            >
                <PrefTable<RunningHubProfile> tableKey="runninghubpage-1"
                    size="small"
                    rowKey="id"
                    dataSource={rows}
                    onChange={(_page, _filters, sorter) => setSort(sortStateFrom(sorter, null))}
                    scroll={{ x: "max-content" }}
                    pagination={false}
                    expandable={{
                        expandedRowRender: (row) => <RunningHubFields profile={row} onSaved={load} />,
                        rowExpandable: () => true,
                    }}
                    columns={[
                        { title: "名称", dataIndex: "name", ...sortableColumn("name", sort), render: (name: string | undefined, row) => name || row.id },
                        { title: "云端 ID", dataIndex: "workflowId", width: 220, ...sortableColumn("workflowId", sort), render: (value: string | undefined) => <Typography.Text code>{value ?? "—"}</Typography.Text> },
                        { title: "站点", dataIndex: "site", width: 90, ...sortableColumn("site", sort), render: (value: string | undefined) => value ?? "default" },
                        { title: "字段", width: 90, ...sortableColumn("fields", sort), render: (_, row) => `${(row.fields ?? []).length} 个` },
                        {
                            title: "操作",
                            width: 220,
                            render: (_, row) => (
                                <Space size={4}>
                                    <Button
                                        size="small"
                                        type="link"
                                        onClick={() =>
                                            api
                                                .applyRunningHubFields(row.id, target)
                                                .then(() => {
                                                    message.success("已按本地字段对齐");
                                                    load();
                                                })
                                                .catch((error: Error) => message.error(error.message))
                                        }
                                        disabled={!target}
                                    >
                                        对齐本地字段
                                    </Button>
                                    <Popconfirm
                                        title={`删除档案 ${row.name || row.id}？`}
                                        onConfirm={() =>
                                            api
                                                .removeRunningHubProfile(row.id)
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
                <Space style={{ marginTop: 8 }}>
                    <Button
                        icon={<SyncOutlined />}
                        disabled={!config.workflowId}
                        onClick={() =>
                            api
                                .inspectRunningHub(config.workflowId, site === "default" ? undefined : site)
                                .then((result) => message.info(`云端返回：${JSON.stringify(result).slice(0, 180)}`))
                                .catch((error: Error) => message.error(error.message))
                        }
                    >
                        检视云端工作流
                    </Button>
                    <Typography.Text type="secondary">对齐本地字段 = 把引擎里这个工作流的字段 id 映射到云端档案的 node.input。</Typography.Text>
                </Space>
            </Card>
        </Space>
    );
}
