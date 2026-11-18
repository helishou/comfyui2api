import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Card, Input, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { DeleteOutlined, PlusOutlined, ThunderboltOutlined } from "@ant-design/icons";

import { api, type EngineModel, type InputScenario, type ModelCapability, type OmniCandidate, type OmniConfig, type WorkflowSummary } from "../api";
import { OperationProgress, type OperationEvent } from "../components/OperationProgress";

const SCENARIOS: Array<{ value: InputScenario; label: string }> = [
    { value: "text", label: "无参考素材" },
    { value: "single", label: "1 个参考素材" },
    { value: "multi", label: "多个参考素材" },
];

type Draft = {
    id?: string;
    name: string;
    capability?: ModelCapability;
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
        capability: model.capability ?? model.capability_resolved,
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
    const [analysis, setAnalysis] = useState<{ model: string; ms: number; error?: string; count?: number; scope?: { capability: string | null; requested: number; matched: number } } | null>(null);
    const [candidateQuery, setCandidateQuery] = useState("");
    const [routePrompt, setRoutePrompt] = useState("");
    const [routeScenario, setRouteScenario] = useState<InputScenario>("text");
    const [routing, setRouting] = useState(false);
    const [routeResult, setRouteResult] = useState<{ workflow: string | null; matchedTriggers: string[]; reason: string; llm: { model: string; ms: number; error?: string } } | null>(null);
    const [saving, setSaving] = useState(false);
    // 内置提示词模板的可编辑覆盖（空=用引擎内置默认）
    const [tplAnalyze, setTplAnalyze] = useState("");
    const [tplIndex, setTplIndex] = useState("");
    const [tplRoute, setTplRoute] = useState("");
    const [savingTpl, setSavingTpl] = useState(false);
    const [operation, setOperation] = useState<{
        open: boolean;
        title: string;
        subtitle: string;
        status: "running" | "success" | "error";
        events: OperationEvent[];
        percent?: number;
        elapsedMs: number;
    } | null>(null);
    const operationTimer = useRef<number | null>(null);

    const startOperation = (title: string, subtitle: string, events: OperationEvent[]) => {
        const start = Date.now();
        setOperation({ open: true, title, subtitle, status: "running", events, percent: undefined, elapsedMs: 0 });
        if (operationTimer.current) window.clearInterval(operationTimer.current);
        operationTimer.current = window.setInterval(() => {
            setOperation((current) => current ? { ...current, elapsedMs: Date.now() - start } : current);
        }, 200);
    };
    const finishOperation = (status: "success" | "error", event: OperationEvent) => {
        if (operationTimer.current) window.clearInterval(operationTimer.current);
        operationTimer.current = null;
        setOperation((current) => current ? {
            ...current,
            status,
            percent: status === "success" ? 100 : current.percent,
            events: [...current.events, event],
        } : current);
    };
    useEffect(() => () => { if (operationTimer.current) window.clearInterval(operationTimer.current); }, []);

    const load = useCallback(() => {
        Promise.all([api.models(), api.workflows(), api.llmState()])
            .then(([modelResult, workflowResult, llmResult]) => {
                setModels(modelResult.data.filter((item) => item.origin === "omni" || item.omni));
                setWorkflows(workflowResult.data);
                setLlmModels(llmResult.models);
                setTplAnalyze(llmResult.settings.omniAnalyzePrompt ?? "");
                setTplIndex(llmResult.settings.omniIndexPrompt ?? "");
                setTplRoute(llmResult.settings.omniRoutePrompt ?? "");
            })
            .catch((error: Error) => message.error(error.message));
    }, [message]);

    useEffect(load, [load]);

    const workflowNames = useMemo(() => workflows.map((item) => item.name), [workflows]);
    const titleOf = useCallback((name: string) => workflows.find((item) => item.name === name)?.title || name, [workflows]);
    const candidateWorkflowNames = useMemo(() => {
        const capability = draft.capability;
        if (!capability) return workflowNames;
        return workflows.filter((item) => item.capability === capability).map((item) => item.name);
    }, [draft.capability, workflows, workflowNames]);
    const applyCapability = (capability: ModelCapability | undefined) => {
        setDraft((current) => {
            const names = capability
                ? workflows.filter((item) => item.capability === capability).map((item) => item.name)
                : workflowNames;
            const allowed = new Set(names);
            const kept = current.candidates.filter((item) => allowed.has(item.workflow));
            const merged = names.map((name) => kept.find((item) => item.workflow === name) ?? { workflow: name, triggers: [], enabled: true });
            return {
                ...current,
                capability,
                candidates: merged,
                defaults: Object.fromEntries(Object.entries(current.defaults).map(([key, value]) => [key, value && allowed.has(value) ? value : names[0]])),
            };
        });
        setAnalysis(null);
        setRouteResult(null);
        setCandidateQuery("");
    };

    const pick = (model: EngineModel | null) => {
        if (!model) {
            setDraft({
                ...emptyDraft(),
                candidates: workflowNames.map((name) => ({ workflow: name, triggers: [], enabled: true })),
                defaults: { text: workflowNames[0], single: workflowNames[0], multi: workflowNames[0] },
            });
        } else {
            setDraft(draftFromModel(model));
        }
        setAnalysis(null);
        setRouteResult(null);
        setCandidateQuery("");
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
        startOperation(
            "LLM 全量分析",
            `${candidateWorkflowNames.length} 个工作流 · ${draft.model || "全局默认模型"}`,
            [{ label: "开始分析", message: "读取工作流标题、描述与字段，准备分批交给 LLM", at: Date.now() }],
        );
        try {
            const result = await api.analyzeOmni({
                workflows: candidateWorkflowNames,
                ...(draft.capability ? { capability: draft.capability } : {}),
                ...(hint.trim() ? { hint: hint.trim() } : {}),
                ...(draft.model ? { model: draft.model } : {}),
            });
            const byWorkflow = new Map(result.recommendations.map((item) => [item.workflow, item]));
            setDraft((current) => ({
                ...current,
                indexPrompt: result.indexPrompt || current.indexPrompt,
                candidates: (current.candidates.length ? current.candidates : workflowNames.map((name): OmniCandidate => ({ workflow: name, triggers: [], enabled: true }))).map((item) => {
                    const recommended = byWorkflow.get(item.workflow);
                    if (!recommended) return item;
                    return {
                        ...item,
                        triggers: item.triggers.length ? item.triggers : recommended.triggers,
                        enabled: item.enabled,
                        reason: recommended.reason ?? item.reason,
                    };
                }),
            }));
            setAnalysis({ ...result.llm, count: result.recommendations.length, scope: result.scope });
            finishOperation(result.llm.error ? "error" : "success", {
                label: result.llm.error ? "分析完成（有降级）" : "分析完成",
                message: `已覆盖 ${result.recommendations.length} 个工作流 · LLM ${result.llm.ms}ms${result.llm.error ? ` · ${result.llm.error}` : ""}`,
                at: Date.now(),
                tone: result.llm.error ? "error" : "success",
            });
            if (result.llm.error) message.warning(`部分批次分析失败，已用标题与字段兜底补全 ${result.recommendations.length} 个工作流：${result.llm.error}`);
            else message.success(`已分析 ${result.recommendations.length} 个工作流（${result.llm.ms}ms）`);
        } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            finishOperation("error", { label: "分析失败", message: text, at: Date.now(), tone: "error" });
            message.error(text);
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
                await api.saveModel(draft.id, { name, capability: draft.capability, workflows: enabled, routing: draft.defaults, omni });
            } else {
                await api.createModel({ name, capability: draft.capability, workflows: enabled, routing: draft.defaults, origin: "omni", omni });
            }
            message.success("已保存");
            load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSaving(false);
        }
    };

    const savePrompts = async () => {
        setSavingTpl(true);
        try {
            // 空文本传 null = 清空覆盖、恢复引擎内置默认模板。
            await api.saveLlmSettings({
                omniAnalyzePrompt: tplAnalyze.trim() || null,
                omniIndexPrompt: tplIndex.trim() || null,
                omniRoutePrompt: tplRoute.trim() || null,
            });
            message.success("提示词模板已保存；留空的项恢复内置默认");
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setSavingTpl(false);
        }
    };

    const filteredCandidates = useMemo(() => {
        const query = candidateQuery.trim().toLowerCase();
        if (!query) return draft.candidates;
        return draft.candidates.filter((item) =>
            item.workflow.toLowerCase().includes(query)
            || titleOf(item.workflow).toLowerCase().includes(query)
            || item.triggers.some((trigger) => trigger.toLowerCase().includes(query)),
        );
    }, [candidateQuery, draft.candidates, titleOf]);
    const enabledCandidateCount = draft.candidates.filter((item) => item.enabled).length;
    const setAllCandidates = (enabled: boolean) => setDraft((current) => ({
        ...current,
        candidates: current.candidates.map((item) => ({ ...item, enabled })),
    }));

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
                                <Typography.Text style={{ width: 70 }}>模型用途</Typography.Text>
                                <Select
                                    style={{ width: 300 }}
                                    value={draft.capability ?? "all"}
                                    onChange={(value) => applyCapability(value === "all" ? undefined : value as ModelCapability)}
                                    options={[
                                        { value: "all", label: "不限制（全部工作流）" },
                                        { value: "image", label: "只索引出图工作流" },
                                        { value: "video", label: "只索引出视频工作流" },
                                        { value: "audio", label: "只索引出音频工作流" },
                                    ]}
                                />
                                <Typography.Text type="secondary" style={{ fontSize: 12 }}>当前可索引 {candidateWorkflowNames.length} / {workflowNames.length} 个工作流</Typography.Text>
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
                                    message={analysis.error
                                        ? `部分批次失败，已兜底补全 ${analysis.count ?? 0} 个工作流：${analysis.error}`
                                        : `已分析 ${analysis.count ?? 0} 个工作流（${analysis.ms}ms，模型 ${analysis.model}）${analysis.scope && analysis.scope.capability ? ` · 从 ${analysis.scope.requested} 个里按用途筛出 ${analysis.scope.matched} 个` : ""}`}
                                />
                            ) : null}
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>分析会分批读取现有工作流的标题、描述与字段名，逐个生成触发词并汇总索引提示词；无论模型是否超时，每个工作流都会保留在候选列表里，你仍可逐项修改。</Typography.Text>
                        </Space>
                    </Card>

                    <Card
                        size="small"
                        title={`候选工作流（已勾选 ${enabledCandidateCount} / ${draft.candidates.length}）`}
                        extra={
                            <Space size={4} wrap>
                                <Input.Search
                                    size="small"
                                    allowClear
                                    style={{ width: 200 }}
                                    placeholder="搜索名称/触发词"
                                    value={candidateQuery}
                                    onChange={(event) => setCandidateQuery(event.target.value)}
                                />
                                <Button size="small" onClick={() => setAllCandidates(true)}>全选</Button>
                                <Button size="small" onClick={() => setAllCandidates(false)}>清空</Button>
                            </Space>
                        }
                    >
                        <Table
                            size="small"
                            rowKey="workflow"
                            dataSource={filteredCandidates}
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

                    <Card size="small" title="内置提示词模板" extra={<Button size="small" type="primary" loading={savingTpl} onClick={savePrompts}>保存模板</Button>}>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                            留空即使用引擎内置默认模板。占位符：解析用 {'{{WORKFLOWS}}'}/{'{{HINT}}'}；索引用 {'{{INDEX}}'}/{'{{HINT}}'}；路由用 {'{{CANDIDATES}}'}/{'{{INDEX}}'}/{'{{SCENARIO}}'}。
                        </Typography.Text>
                        <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 8 }}>
                            <div>
                                <Typography.Text type="secondary">解析模板（一次性通览全部工作流，分配全局唯一的专属触发词）</Typography.Text>
                                <Input.TextArea rows={6} value={tplAnalyze} onChange={(e) => setTplAnalyze(e.target.value)} placeholder="留空=内置默认" />
                            </div>
                            <div>
                                <Typography.Text type="secondary">索引模板（把触发词汇总成路由表）</Typography.Text>
                                <Input.TextArea rows={4} value={tplIndex} onChange={(e) => setTplIndex(e.target.value)} placeholder="留空=内置默认" />
                            </div>
                            <div>
                                <Typography.Text type="secondary">路由模板（运行时按提示词选工作流）</Typography.Text>
                                <Input.TextArea rows={5} value={tplRoute} onChange={(e) => setTplRoute(e.target.value)} placeholder="留空=内置默认" />
                            </div>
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
            {operation ? (
                <OperationProgress
                    open={operation.open}
                    title={operation.title}
                    subtitle={operation.subtitle}
                    status={operation.status}
                    percent={operation.percent}
                    events={operation.events}
                    elapsedMs={operation.elapsedMs}
                    onClose={() => setOperation(null)}
                />
            ) : null}
        </div>
    );
}
