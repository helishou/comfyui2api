import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, App as AntApp, Button, Card, Input, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { DeleteOutlined, PlusOutlined, ThunderboltOutlined } from "@ant-design/icons";

import { api, type EngineModel, type InputScenario, type OmniCandidate, type OmniConfig, type WorkflowSummary } from "../api";

const SCENARIOS: Array<{ value: InputScenario; label: string }> = [
    { value: "text", label: "无参考素材" },
    { value: "single", label: "1 个参考素材" },
    { value: "multi", label: "多个参考素材" },
];

type Draft = {
    id?: string;
    name: string;
    enabled: boolean;
    model: string;
    indexPrompt: string;
    candidates: OmniCandidate[];
    defaults: Partial<Record<InputScenario, string>>;
};

function emptyDraft(): Draft {
    return { name: "", enabled: true, model: "", indexPrompt: "", candidates: [], defaults: {} };
}

function draftFromModel(model: EngineModel): Draft {
    const omni = model.omni;
    return {
        id: model.id,
        name: model.name,
        enabled: Boolean(omni?.enabled),
        model: omni?.model ?? "",
        indexPrompt: omni?.indexPrompt ?? "",
        candidates: omni?.candidates ?? [],
        defaults: omni?.defaultByScenario ?? model.routing ?? {},
    };
}

export function OmniPage() {
    const { message } = AntApp.useApp();
    const [models, setModels] = useState<EngineModel[]>([]);
    const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
    const [llmModels, setLlmModels] = useState<Array<{ qualifiedId: string; id: string; channel: string }>>([]);
    const [draft, setDraft] = useState<Draft>(emptyDraft());
    const [hint, setHint] = useState("");
    const [analyzing, setAnalyzing] = useState(false);
    const [analysis, setAnalysis] = useState<{ model: string; ms: number; error?: string } | null>(null);
    const [routePrompt, setRoutePrompt] = useState("");
    const [routeScenario, setRouteScenario] = useState<InputScenario>("text");
    const [routing, setRouting] = useState(false);
    const [routeResult, setRouteResult] = useState<{ workflow: string | null; matchedTriggers: string[]; reason: string; llm: { model: string; ms: number; error?: string } } | null>(null);
    const [saving, setSaving] = useState(false);

    const load = useCallback(() => {
        Promise.all([api.models(), api.workflows(), api.llmState()])
            .then(([modelResult, workflowResult, llmResult]) => {
                setModels(modelResult.data.filter((item) => item.origin === "omni" || item.omni));
                setWorkflows(workflowResult.data);
                setLlmModels(llmResult.models);
            })
            .catch((error: Error) => message.error(error.message));
    }, [message]);

    useEffect(load, [load]);

    const workflowNames = useMemo(() => workflows.map((item) => item.name), [workflows]);
    const titleOf = useCallback((name: string) => workflows.find((item) => item.name === name)?.title || name, [workflows]);

    const pick = (model: EngineModel | null) => {
        if (!model) {
            setDraft({
                ...emptyDraft(),
                candidates: workflowNames.map((name) => ({ workflow: name, triggers: [], enabled: false })),
                defaults: { text: workflowNames[0], single: workflowNames[0], multi: workflowNames[0] },
            });
        } else {
            setDraft(draftFromModel(model));
        }
        setAnalysis(null);
        setRouteResult(null);
    };

    const patch = (value: Partial<Draft>) => setDraft((current) => ({ ...current, ...value }));

    const patchCandidate = (workflow: string, value: Partial<OmniCandidate>) => {
        setDraft((current) => ({
            ...current,
            candidates: current.candidates.map((item) => (item.workflow === workflow ? { ...item, ...value } : item)),
        }));
    };

    const runAnalyze = async () => {
        setAnalyzing(true);
        setAnalysis(null);
        try {
            const result = await api.analyzeOmni({
                workflows: workflowNames,
                ...(hint.trim() ? { hint: hint.trim() } : {}),
                ...(draft.model ? { model: draft.model } : {}),
            });
            const byWorkflow = new Map(result.recommendations.map((item) => [item.workflow, item]));
            setDraft((current) => ({
                ...current,
                indexPrompt: result.indexPrompt || current.indexPrompt,
                candidates: (current.candidates.length ? current.candidates : workflowNames.map((name): OmniCandidate => ({ workflow: name, triggers: [], enabled: false }))).map((item) => {
                    const recommended = byWorkflow.get(item.workflow);
                    if (!recommended) return item;
                    return {
                        ...item,
                        triggers: item.triggers.length ? item.triggers : recommended.triggers,
                        enabled: item.enabled || recommended.enabled,
                        reason: recommended.reason ?? item.reason,
                    };
                }),
            }));
            setAnalysis(result.llm);
            if (result.llm.error) message.warning(`LLM 分析降级：${result.llm.error}`);
            else message.success(`分析完成（${result.llm.ms}ms）`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setAnalyzing(false);
        }
    };

    const runRoutePreview = async () => {
        if (!routePrompt.trim()) {
            message.warning("先写一句要索引的用户提示词");
            return;
        }
        setRouting(true);
        try {
            setRouteResult(await api.routeOmni({
                prompt: routePrompt.trim(),
                scenario: routeScenario,
                candidates: draft.candidates,
                indexPrompt: draft.indexPrompt,
                ...(draft.model ? { model: draft.model } : {}),
            }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setRouting(false);
        }
    };

    const save = async () => {
        const name = draft.name.trim();
        if (!name) {
            message.warning("先填全能模型名");
            return;
        }
        const enabled = draft.candidates.filter((item) => item.enabled).map((item) => item.workflow);
        if (!enabled.length) {
            message.warning("至少勾选一个工作流");
            return;
        }
        const omni: OmniConfig = {
            enabled: draft.enabled,
            ...(draft.model ? { model: draft.model } : {}),
            indexPrompt: draft.indexPrompt,
            candidates: draft.candidates,
            defaultByScenario: draft.defaults,
        };
        setSaving(true);
        try {
            if (draft.id) {
                await api.saveModel(draft.id, { name, workflows: enabled, routing: draft.defaults, omni });
            } else {
                await api.createModel({ name, workflows: enabled, routing: draft.defaults, origin: "omni", omni });
            }
            message.success("已保存");
            load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSaving(false);
        }
    };

    const columns = [
        {
            title: "索引",
            dataIndex: "enabled",
            width: 70,
            render: (_: unknown, row: OmniCandidate) => (
                <Switch size="small" checked={row.enabled} onChange={(value) => patchCandidate(row.workflow, { enabled: value })} />
            ),
        },
        { title: "工作流", dataIndex: "workflow", width: 260, render: (value: string) => <span title={value}>{titleOf(value)}</span> },
        {
            title: "触发词（逗号分隔）",
            dataIndex: "triggers",
            render: (value: string[], row: OmniCandidate) => (
                <Input
                    size="small"
                    value={value.join(", ")}
                    placeholder="例如：人像, 风景, 动漫"
                    onChange={(event) => patchCandidate(row.workflow, { triggers: event.target.value.split(/[,，]/).map((item) => item.trim()).filter(Boolean) })}
                />
            ),
        },
        { title: "LLM 推荐理由", dataIndex: "reason", ellipsis: true, render: (value?: string) => value ? <Typography.Text type="secondary" style={{ fontSize: 11 }}>{value}</Typography.Text> : "—" },
    ];

    return (
        <div className="engine-page">
            <div className="page-header">
                <div>
                    <Typography.Title level={4} style={{ margin: 0 }}>全能模型</Typography.Title>
                    <Typography.Text type="secondary">按入参数量选默认工作流，再用 LLM 前置解析 + 触发词索引到具体工作流。</Typography.Text>
                </div>
                <Space>
                    <Button icon={<PlusOutlined />} onClick={() => pick(null)}>新建全能模型</Button>
                </Space>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "minmax(200px, 260px) minmax(0, 1fr)", gap: 12, alignItems: "start" }}>
                <Card size="small" title={`模型列表（${models.length}）`}>
                    <Space direction="vertical" style={{ width: "100%" }} size={4}>
                        {models.length ? models.map((model) => (
                            <Button
                                key={model.id}
                                type={model.id === draft.id ? "primary" : "text"}
                                style={{ textAlign: "left", height: "auto", padding: "8px 10px" }}
                                onClick={() => pick(model)}
                            >
                                {model.name}
                                {!model.omni?.enabled ? <Tag style={{ marginLeft: 6 }}>已停用</Tag> : null}
                            </Button>
                        )) : <Typography.Text type="secondary">还没有全能模型，点右上角新建。</Typography.Text>}
                    </Space>
                </Card>

                <Space direction="vertical" size={12} style={{ width: "100%" }}>
                    <Card size="small" title="基本配置" extra={<Space>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>启用索引</Typography.Text>
                        <Switch size="small" checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
                    </Space>}>
                        <Space direction="vertical" size={10} style={{ width: "100%" }}>
                            <Space wrap>
                                <Typography.Text style={{ width: 70 }}>模型名</Typography.Text>
                                <Input style={{ width: 300 }} value={draft.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例如：全能绘图" />
                            </Space>
                            <Space wrap>
                                <Typography.Text style={{ width: 70 }}>解析模型</Typography.Text>
                                <Select
                                    allowClear
                                    style={{ width: 300 }}
                                    placeholder="跟随全局默认"
                                    value={draft.model || undefined}
                                    onChange={(value) => patch({ model: value ?? "" })}
                                    options={llmModels.map((item) => ({ value: item.qualifiedId, label: `${item.id}（${item.channel}）` }))}
                                />
                            </Space>
                            <Space direction="vertical" size={4} style={{ width: "100%" }}>
                                <Typography.Text>索引提示词（可修改）</Typography.Text>
                                <Input.TextArea rows={4} value={draft.indexPrompt} onChange={(event) => patch({ indexPrompt: event.target.value })} placeholder="一句话说明按什么条件选哪个工作流；可点下面的「一键 LLM 分析」自动生成" />
                            </Space>
                        </Space>
                    </Card>

                    <Card size="small" title="一键 LLM 分析" extra={<Button size="small" type="primary" loading={analyzing} icon={<ThunderboltOutlined />} onClick={runAnalyze}>分析并生成推荐</Button>}>
                        <Space direction="vertical" size={8} style={{ width: "100%" }}>
                            <Input value={hint} onChange={(event) => setHint(event.target.value)} placeholder="补充说明，例如：先考虑画幅，再考虑风格（可留空）" />
                            {analysis ? (
                                <Alert
                                    type={analysis.error ? "warning" : "success"}
                                    showIcon
                                    message={analysis.error ? `分析降级：${analysis.error}` : `分析完成（${analysis.ms}ms，模型 ${analysis.model}）`}
                                />
                            ) : null}
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>分析会读取现有工作流的标题、描述与字段名，推荐勾选并生成触发词 + 索引提示词；你仍可逐项修改。</Typography.Text>
                        </Space>
                    </Card>

                    <Card size="small" title={`候选工作流（${draft.candidates.length}）`}>
                        <Table
                            size="small"
                            rowKey="workflow"
                            dataSource={draft.candidates}
                            columns={columns as any}
                            pagination={false}
                            scroll={{ x: 820, y: 320 }}
                        />
                    </Card>

                    <Card size="small" title="入参数量默认工作流">
                        <Space wrap>
                            {SCENARIOS.map((scenario) => (
                                <Space key={scenario.value} size={4}>
                                    <Typography.Text type="secondary" style={{ width: 90 }}>{scenario.label}</Typography.Text>
                                    <Select
                                        allowClear
                                        style={{ width: 260 }}
                                        value={draft.defaults[scenario.value] || undefined}
                                        onChange={(value) => patch({ defaults: { ...draft.defaults, [scenario.value]: value ?? undefined } })}
                                        options={workflowNames.map((name) => ({ value: name, label: titleOf(name) }))}
                                    />
                                </Space>
                            ))}
                        </Space>
                    </Card>

                    <Card size="small" title="试跑索引" extra={<Button size="small" loading={routing} onClick={runRoutePreview}>试跑</Button>}>
                        <Space direction="vertical" size={8} style={{ width: "100%" }}>
                            <Space wrap>
                                <Input style={{ width: 360 }} value={routePrompt} onChange={(event) => setRoutePrompt(event.target.value)} placeholder="写一句用户会怎么说话" />
                                <Select style={{ width: 160 }} value={routeScenario} onChange={setRouteScenario} options={SCENARIOS} />
                            </Space>
                            {routeResult ? (
                                <Alert
                                    type={routeResult.llm.error ? "warning" : routeResult.workflow ? "success" : "info"}
                                    showIcon
                                    message={routeResult.workflow ? `索引到：${titleOf(routeResult.workflow)}` : "未能索引，将使用默认工作流"}
                                    description={<Space direction="vertical" size={2}>
                                        {routeResult.matchedTriggers.length ? <Typography.Text>命中触发词：{routeResult.matchedTriggers.join("、")}</Typography.Text> : null}
                                        {routeResult.reason ? <Typography.Text type="secondary">{routeResult.reason}</Typography.Text> : null}
                                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>{routeResult.llm.ms}ms · {routeResult.llm.model}{routeResult.llm.error ? ` · ${routeResult.llm.error}` : ""}</Typography.Text>
                                    </Space>}
                                />
                            ) : null}
                        </Space>
                    </Card>

                    <Space>
                        <Button type="primary" loading={saving} onClick={save}>保存全能模型</Button>
                        {draft.id ? <Button danger icon={<DeleteOutlined />} onClick={() => {
                            api.deleteModel(draft.id!).then(() => { message.success("已删除"); pick(null); load(); }).catch((error: Error) => message.error(error.message));
                        }}>删除</Button> : null}
                    </Space>
                </Space>
            </div>
        </div>
    );
}
