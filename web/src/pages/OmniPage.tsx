import "./omni-routing.css";
import { textModelOptions } from "../lib/text-model-options";
import { confidenceLabels, emptyMedia, mediaKeys, mediaLabels, mediaScenario, mediaText, previewEvidence, validMedia } from "../lib/route-evidence";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Card, Input, InputNumber, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { DeleteOutlined, PlusOutlined, SafetyCertificateOutlined, ThunderboltOutlined } from "@ant-design/icons";

import { api, type InputMedia, type OmniPreview, type EngineModel, type InputScenario, type ModelCapability, type OmniCandidate, type OmniConfig, type OmniIndexDiagnosis, type OmniTestCase, type WorkflowSummary } from "../api";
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
    /** 留空 = 跟随全局解析设置 */
    reasoningEffort: string;
    indexPrompt: string;
    /** 模型专属路由规则：参与实时路由、优先级最高，不会被一键分析覆盖 */
    routeRule: string;
    candidates: OmniCandidate[];
    defaults: Partial<Record<InputScenario, string>>;
    testCases: OmniTestCase[];
};

function emptyDraft(): Draft {
    return { name: "", enabled: true, model: "", reasoningEffort: "", indexPrompt: "", routeRule: "", candidates: [], defaults: {}, testCases: [] };
}

/**
 * 候选列表 = 引擎当前工作流（现场派生）+ 用户保存的覆盖（触发词/勾选/理由）。
 * 新加的工作流无需手动切换「模型用途」即自动入列，用户改过的项原样保留。
 */
function draftFromModel(model: EngineModel, workflows: WorkflowSummary[]): Draft {
    const omni = model.omni;
    const capability = model.capability ?? model.capability_resolved;
    const names = capability
        ? workflows.filter((item) => item.capability === capability).map((item) => item.name)
        : workflows.map((item) => item.name);
    const saved = new Map((omni?.candidates ?? []).map((item) => [item.workflow, item]));
    return {
        id: model.id,
        name: model.name,
        capability,
        enabled: Boolean(omni?.enabled),
        model: omni?.model ?? "",
        reasoningEffort: omni?.reasoningEffort ?? "",
        indexPrompt: omni?.indexPrompt ?? "",
        routeRule: omni?.routeRule ?? "",
        candidates: names.map((name) => saved.get(name) ?? { workflow: name, triggers: [], enabled: true }),
        defaults: omni?.defaultByScenario ?? model.routing ?? {},
        testCases: (omni?.testCases ?? []).map((item, index) => ({ ...item, id: item.id || `case-${index + 1}` })),
    };
}

export function OmniPage({ embedded = false, linkedModelId, onPickModel }: {
    embedded?: boolean; linkedModelId?: string; onPickModel?: (id?: string) => void;
} = {}) {
    const { message } = AntApp.useApp();
    const [models, setModels] = useState<EngineModel[]>([]);
    const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
    const [llmDefault, setLlmDefault] = useState("");
    const [llmModels, setLlmModels] = useState<Array<{ qualifiedId: string; id: string; channel: string }>>([]);
    const [draft, setDraft] = useState<Draft>(emptyDraft());
    const [hint, setHint] = useState("");
    const [analyzing, setAnalyzing] = useState(false);
    const [analysis, setAnalysis] = useState<{ model: string; ms: number; error?: string; count?: number; scope?: { capability: string | null; requested: number; matched: number } } | null>(null);
    const [candidateQuery, setCandidateQuery] = useState("");
    const [routePrompt, setRoutePrompt] = useState("");
    const [media, setMedia] = useState<InputMedia>({ ...emptyMedia });
    const routeScenario = mediaScenario(media);
    const previewSerial = useRef(0);
    const [routing, setRouting] = useState(false);
    const [routeResult, setRouteResult] = useState<OmniPreview | null>(null);
    useEffect(() => {
        previewSerial.current++;
        setRouteResult(null);
        setRouting(false);
    }, [routePrompt, media, draft.id, draft.candidates, draft.routeRule, draft.model, draft.reasoningEffort]);
    // 解析用例的跑批结果（按用例 id 对应；切换解析模型/候选后清空，避免看着旧结果）
    type CaseResult = { workflow: string | null; matchedTriggers: string[]; reason: string; ms: number; model: string; error?: string; ok: boolean; expected: string };
    const [caseResults, setCaseResults] = useState<Record<string, CaseResult>>({});
    const [runningCases, setRunningCases] = useState(false);
    const caseSummary = useMemo(() => {
        const judged = draft.testCases.filter((item) => item.expected.trim() && caseResults[item.id]);
        const passed = judged.filter((item) => caseResults[item.id].ok).length;
        return { judged: judged.length, passed, recorded: Object.keys(caseResults).length };
    }, [draft.testCases, caseResults]);
    const [saving, setSaving] = useState(false);
    // 内置提示词模板的可编辑覆盖（空=用引擎内置默认）
    const [tplAnalyze, setTplAnalyze] = useState("");
    const [tplIndex, setTplIndex] = useState("");
    const [tplRoute, setTplRoute] = useState("");
    const [tplDefault, setTplDefault] = useState({ analyze: "", index: "", route: "" });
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
        Promise.all([api.models(), api.workflows(), api.llmState(), api.telaWorkflows().catch(() => ({ data: [] as { id: string; title: string }[] }))])
            .then(([modelResult, workflowResult, llmResult, telaResult]) => {
                setModels(modelResult.data.filter((item) => item.origin === "omni" || item.omni));
                const telaEntries: WorkflowSummary[] = telaResult.data.map(row => ({ name: row.id, title: row.title, capability: "video", config: null }));
                setWorkflows([...workflowResult.data, ...telaEntries]);
                setLlmModels(llmResult.models);
                setLlmDefault(llmResult.settings.defaultModel);
                const defaults = llmResult.defaults ?? { analyze: "", index: "", route: "" };
                setTplDefault(defaults);
                // 没设覆盖时显示引擎内置默认原文，让用户看得见、也能基于它改。
                setTplAnalyze(llmResult.settings.omniAnalyzePrompt || defaults.analyze);
                setTplIndex(llmResult.settings.omniIndexPrompt || defaults.index);
                setTplRoute(llmResult.settings.omniRoutePrompt || defaults.route);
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
        onPickModel?.(model?.id);
        setCaseResults({});
        if (!model) {
            setDraft({
                ...emptyDraft(),
                candidates: workflowNames.map((name) => ({ workflow: name, triggers: [], enabled: true })),
                defaults: { text: workflowNames[0], single: workflowNames[0], multi: workflowNames[0] },
            });
        } else {
            setDraft(draftFromModel(model, workflows));
        }
        setAnalysis(null);
        setRouteResult(null);
        setCandidateQuery("");
    };

    useEffect(() => {
        if (!linkedModelId || draft.id === linkedModelId) return;
        const model = models.find(item => item.id === linkedModelId);
        if (!model) return;
        setDraft(draftFromModel(model, workflows));
        setCaseResults({});
        setAnalysis(null);
        setRouteResult(null);
        setCandidateQuery("");
    }, [linkedModelId, models, workflows]);

    const patch = (value: Partial<Draft>) => {
        if ("model" in value || "reasoningEffort" in value || "candidates" in value || "capability" in value) setCaseResults({});
        setDraft((current) => ({ ...current, ...value }));
    };

    const patchCandidate = (workflow: string, value: Partial<OmniCandidate>) => {
        setDraft((current) => ({
            ...current,
            candidates: current.candidates.map((item) => (item.workflow === workflow ? { ...item, ...value } : item)),
        }));
    };

    // 索引体检：只读检查，用来回答「为什么总走默认工作流 / 新加的工作流为什么选不到」。
    const [diagnosing, setDiagnosing] = useState(false);
    const [diagnosis, setDiagnosis] = useState<OmniIndexDiagnosis | null>(null);

    const runDiagnose = async () => {
        setDiagnosing(true);
        try {
            setDiagnosis(await api.diagnoseOmni({
                candidates: draft.candidates,
                defaultByScenario: draft.defaults,
                indexPrompt: draft.indexPrompt,
                routeRule: draft.routeRule,
            }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
        } finally {
            setDiagnosing(false);
        }
    };

    const fillSuggestedTriggers = () => {
        const suggested = diagnosis?.suggestedTriggers ?? {};
        const names = Object.keys(suggested);
        if (!names.length) return;
        setDraft((current) => ({
            ...current,
            candidates: current.candidates.map((item) => {
                const words = suggested[item.workflow];
                if (!words?.length) return item;
                const seen = new Set((item.triggers ?? []).map((trigger) => trigger.toLowerCase()));
                return { ...item, triggers: [...(item.triggers ?? []), ...words.filter((word) => !seen.has(word.toLowerCase()))].slice(0, 8) };
            }),
        }));
        setCaseResults({});
        setDiagnosis((current) => (current ? { ...current, suggestedTriggers: {} } : current));
        message.success(`已为 ${names.length} 个工作流补上触发词，保存全能模型后生效`);
    };

    const fixDefaultCandidates = () => {
        const names = [...new Set((diagnosis?.issues ?? [])
            .filter((item) => item.code === "default_not_enabled" && item.workflow)
            .map((item) => item.workflow as string))];
        if (!names.length) return;
        setDraft((current) => {
            const existing = new Set(current.candidates.map((item) => item.workflow));
            const added: OmniCandidate[] = names
                .filter((name) => !existing.has(name))
                .map((name) => ({ workflow: name, triggers: [], enabled: true }));
            return {
                ...current,
                candidates: [
                    ...current.candidates.map((item) => (names.includes(item.workflow) ? { ...item, enabled: true } : item)),
                    ...added,
                ],
            };
        });
        setCaseResults({});
        message.success(`已把 ${names.length} 个场景默认工作流加入候选并勾选；再运行一次体检可以补它们的触发词`);
    };

    const diagnoseColumns = [
        {
            title: "级别",
            dataIndex: "level",
            width: 72,
            render: (value: string) => (
                <Tag color={value === "error" ? "red" : value === "warn" ? "gold" : "blue"}>
                    {value === "error" ? "错误" : value === "warn" ? "提醒" : "提示"}
                </Tag>
            ),
        },
        {
            title: "工作流",
            dataIndex: "workflow",
            width: 200,
            render: (value?: string) => (value
                ? <Typography.Text ellipsis={{ tooltip: value }} style={{ maxWidth: 190 }}>{titleOf(value)}</Typography.Text>
                : "—"),
        },
        {
            title: "问题与建议",
            dataIndex: "message",
            render: (value: string, row: { suggestedTriggers?: string[] }) => (
                <Space direction="vertical" size={2} style={{ width: "100%" }}>
                    <Typography.Text>{value}</Typography.Text>
                    {row.suggestedTriggers?.length ? (
                        <Space size={4} wrap>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>建议触发词：</Typography.Text>
                            {row.suggestedTriggers.map((trigger) => <Tag key={trigger}>{trigger}</Tag>)}
                        </Space>
                    ) : null}
                </Space>
            ),
        },
    ];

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
                ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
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
        const serial = ++previewSerial.current;
        setRouteResult(null);
        setRouting(true);
        try {
            const result = await api.routeOmni({
                prompt: routePrompt.trim(),
                scenario: routeScenario,
                inputMedia: media,
                candidates: draft.candidates,
                defaultByScenario: draft.defaults,
                ...(draft.model ? { model: draft.model } : {}),
                ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
                ...(draft.routeRule.trim() ? { routeRule: draft.routeRule.trim() } : {}),
            });
            if (serial === previewSerial.current) setRouteResult(result);
        } catch (error) {
            if (serial === previewSerial.current) message.error(error instanceof Error ? error.message : String(error));
        } finally {
            if (serial === previewSerial.current) setRouting(false);
        }
    };

    const addCase = (fromTrial: boolean) => {
        if (fromTrial && !routePrompt.trim()) {
            message.warning("先在「试跑索引」写一句提示词");
            return;
        }
        const next: OmniTestCase = {
            id: `case-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            prompt: fromTrial ? routePrompt.trim() : "",
            scenario: fromTrial ? routeScenario : "text",
            ...(fromTrial ? { inputMedia: { ...media } } : {}),
            expected: "",
        };
        patch({ testCases: [...draft.testCases, next] });
    };

    const updateCase = (id: string, value: Partial<OmniTestCase>) => {
        setCaseResults((current) => {
            if (!current[id]) return current;
            const next = { ...current };
            delete next[id];
            return next;
        });
        setDraft((current) => ({
            ...current,
            testCases: current.testCases.map((item) => (item.id === id ? { ...item, ...value } : item)),
        }));
    };

    const deleteCase = (id: string) => {
        setCaseResults((current) => {
            if (!current[id]) return current;
            const next = { ...current };
            delete next[id];
            return next;
        });
        patch({ testCases: draft.testCases.filter((item) => item.id !== id) });
    };

    const runCases = async () => {
        const cases = draft.testCases.filter((item) => item.prompt.trim());
        if (!cases.length) {
            message.warning("先添加至少一条解析用例（写一句用户提示词）");
            return;
        }
        if (!draft.candidates.some((item) => item.enabled)) {
            message.warning("至少勾选一个候选工作流");
            return;
        }
        const judged = cases.filter((item) => item.expected.trim());
        setRunningCases(true);
        setCaseResults({});
        startOperation("解析用例回归", `${cases.length} 条用例 · ${draft.model || "全局默认模型"}${draft.reasoningEffort ? ` · 思考 ${draft.reasoningEffort}` : ""}`, [
            { label: "开始", message: `用当前解析模型逐条路由${judged.length ? `，其中 ${judged.length} 条有期望工作流` : "（全部只记录实际结果）"}`, at: Date.now() },
        ]);
        const results: Record<string, CaseResult> = {};
        try {
            for (const [index, item] of cases.entries()) {
                const result = await api.routeOmni({
                    prompt: item.prompt.trim(),
                    scenario: item.scenario,
                    ...(item.inputMedia ? { inputMedia: item.inputMedia } : {}),
                    ...(draft.routeRule.trim() ? { routeRule: draft.routeRule.trim() } : {}),
                    candidates: draft.candidates,
                    defaultByScenario: draft.defaults,
                    ...(draft.model ? { model: draft.model } : {}),
                    ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
                });
                const proof = previewEvidence(result);
                const expected = item.expected.trim();
                results[item.id] = {
                    ...result.llm,
                    workflow: proof.success ? result.workflow : null,
                    matchedTriggers: result.matchedTriggers ?? [],
                    error: result.llm.error || (!proof.success ? proof.label : undefined),
                    reason: result.reason,
                    expected,
                    ok: proof.success && (!expected || result.workflow === expected),
                };
                setCaseResults({ ...results });
                setOperation((current) => current ? {
                    ...current,
                    percent: Math.round(((index + 1) / cases.length) * 100),
                    events: [...current.events, {
                        label: `用例 ${index + 1}`,
                        message: `${item.prompt.trim().slice(0, 30)} → ${proof.success && result.workflow ? titleOf(result.workflow) : proof.label}${expected ? (results[item.id].ok ? " ✅" : ` ❌ 期望 ${titleOf(expected)}`) : ""}${result.llm.error ? ` · ${result.llm.error}` : ""}`,
                        at: Date.now(),
                        tone: results[item.id].ok ? "success" : "error",
                    }],
                } : current);
            }
            const passed = judged.length ? judged.filter((item) => results[item.id]?.ok).length : 0;
            const allOk = judged.length > 0 && passed === judged.length;
            finishOperation(allOk ? "success" : "error", {
                label: "用例跑完",
                message: judged.length
                    ? `通过 ${passed}/${judged.length}${cases.length > judged.length ? `，另 ${cases.length - judged.length} 条仅记录` : ""}`
                    : `已记录 ${cases.length} 条实际结果（未设期望）`,
                at: Date.now(),
                tone: allOk ? "success" : "error",
            });
            if (!judged.length) message.info("用例跑完了：都没设期望工作流，只记录了实际路由结果");
            else if (allOk) message.success(`解析用例：通过 ${passed}/${judged.length}`);
            else message.warning(`解析用例：通过 ${passed}/${judged.length}`);
        } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            finishOperation("error", { label: "用例中断", message: text, at: Date.now(), tone: "error" });
            message.error(text);
        } finally {
            setRunningCases(false);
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
            ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
            indexPrompt: draft.indexPrompt,
            ...(draft.routeRule.trim() ? { routeRule: draft.routeRule.trim() } : {}),
            candidates: draft.candidates,
            defaultByScenario: draft.defaults,
            testCases: draft.testCases,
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
            // 与内置默认完全相同的项传 null = 不写覆盖，将来引擎升级默认仍能自动跟进。
            const override = (value: string, fallback: string) =>
                value.trim() === fallback.trim() ? null : (value.trim() || null);
            await api.saveLlmSettings({
                omniAnalyzePrompt: override(tplAnalyze, tplDefault.analyze),
                omniIndexPrompt: override(tplIndex, tplDefault.index),
                omniRoutePrompt: override(tplRoute, tplDefault.route),
            });
            message.success("提示词模板已保存；与内置默认相同的项不写入覆盖");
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
    const enabledWorkflowNames = useMemo(
        () => draft.candidates.filter((item) => item.enabled).map((item) => item.workflow),
        [draft.candidates],
    );
    const enabledCandidateCount = enabledWorkflowNames.length;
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
            {!embedded ? (
                <div className="page-header">
                    <div>
                        <Typography.Title level={4} style={{ margin: 0 }}>全能模型</Typography.Title>
                        <Typography.Text type="secondary">按实际输入筛掉不兼容的工作流，再由大模型根据提示词选择。</Typography.Text>
                    </div>
                    <Space>
                        <Button icon={<PlusOutlined />} onClick={() => pick(null)}>新建全能模型</Button>
                    </Space>
                </div>
            ) : (
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <Button icon={<PlusOutlined />} onClick={() => pick(null)}>新建全能模型</Button>
                </div>
            )}

            <div className="omni-routing-layout">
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
                    <Card size="small" title="基本配置" extra={<Space size={8}>
                        <Button type="link" size="small" onClick={() => document.getElementById("omni-diagnose")?.scrollIntoView({ behavior: "smooth", block: "center" })}>索引体检 ↓</Button>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>启用索引</Typography.Text>
                        <Switch size="small" checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
                    </Space>}>
                        <div className="form-stack">
                            <div className="form-row">
                                <span className="form-row__label">模型名</span>
                                <div className="form-row__control">
                                    <Input style={{ width: 320 }} value={draft.name} onChange={(event) => patch({ name: event.target.value })} placeholder="例如：全能绘图" />
                                </div>
                            </div>
                            <div className="form-row">
                                <span className="form-row__label">模型用途</span>
                                <div className="form-row__control">
                                    <Select
                                        style={{ width: 320 }}
                                        value={draft.capability ?? "all"}
                                        onChange={(value) => applyCapability(value === "all" ? undefined : value as ModelCapability)}
                                        options={[
                                            { value: "all", label: "不限制（全部工作流）" },
                                            { value: "image", label: "只索引出图工作流" },
                                            { value: "video", label: "只索引出视频工作流" },
                                            { value: "audio", label: "只索引出音频工作流" },
                                        ]}
                                    />
                                </div>
                                <span className="form-row__hint">当前可索引 {candidateWorkflowNames.length} / {workflowNames.length} 个工作流</span>
                            </div>
                            <div className="form-row">
                                <span className="form-row__label">解析模型</span>
                                <div className="form-row__control">
                                    <Select
                                        aria-label="解析模型"
                                        showSearch
                                        optionFilterProp="label"
                                        style={{ width: 320 }}
                                        value={draft.model || ""}
                                        onChange={(value) => patch({ model: value || "" })}
                                        options={textModelOptions(llmModels, llmDefault, draft.model)}
                                    />
                                    <Button type="link" size="small" onClick={() => document.getElementById("omni-cases")?.scrollIntoView({ behavior: "smooth", block: "center" })}>编辑 / 跑解析用例 ↓</Button>
                                </div>
                            </div>
                            <div className="form-row">
                                <span className="form-row__label">思考等级</span>
                                <div className="form-row__control">
                                    <Select
                                        allowClear
                                        style={{ width: 220 }}
                                        placeholder="跟随全局解析设置"
                                        value={draft.reasoningEffort || undefined}
                                        onChange={(value) => patch({ reasoningEffort: value ?? "" })}
                                        options={[
                                            { value: "off", label: "关闭思考（off）" },
                                            { value: "minimal", label: "minimal" },
                                            { value: "low", label: "low" },
                                            { value: "medium", label: "medium" },
                                            { value: "high", label: "high" },
                                        ]}
                                    />
                                </div>
                                <span className="form-row__hint">只作用于这个全能模型的索引分析与路由；留空跟随全局解析设置</span>
                            </div>
                            <div className="form-row">
                                <span className="form-row__label">索引提示词</span>
                                <div className="form-row__control" style={{ display: "block" }}>
                                    <Input.TextArea rows={4} value={draft.indexPrompt} onChange={(event) => patch({ indexPrompt: event.target.value })} placeholder="一句话说明按什么条件选哪个工作流；可点下面的「一键 LLM 分析」自动生成" />
                                </div>
                                <span className="form-row__hint">自动生成的索引表会写在这里；它只用于人工核对，不参与实时路由（路由看下面的「路由规则」）。</span>
                            </div>
                            <div className="form-row">
                                <span className="form-row__label">路由规则</span>
                                <div className="form-row__control" style={{ display: "block" }}>
                                    <Input.TextArea rows={3} value={draft.routeRule} onChange={(event) => patch({ routeRule: event.target.value })} placeholder="候选少、靠内容类型二选一时写在这里，例如：有明显武打动作（对打、兵器交锋、高速追车）→ 武戏；以对话、情绪、特写为主 → 文戏" />
                                </div>
                                <span className="form-row__hint">
                                    每次自动选路都由大模型判断。规则和候选标签为模型提供线索，不会直接命中工作流。没有合适结果时不会提交生成。
                                </span>
                            </div>
                        </div>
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

                    <Card
                        id="omni-diagnose"
                        size="small"
                        title="索引体检"
                        extra={
                            <Space size={4} wrap>
                                {(diagnosis?.issues ?? []).some((item) => item.code === "default_not_enabled") ? (
                                    <Button size="small" onClick={fixDefaultCandidates}>把场景默认加入候选</Button>
                                ) : null}
                                {Object.keys(diagnosis?.suggestedTriggers ?? {}).length ? (
                                    <Button size="small" type="primary" onClick={fillSuggestedTriggers}>
                                        补齐触发词（{Object.keys(diagnosis?.suggestedTriggers ?? {}).length} 个）
                                    </Button>
                                ) : null}
                                <Button size="small" icon={<SafetyCertificateOutlined />} loading={diagnosing} onClick={runDiagnose}>运行体检</Button>
                            </Space>
                        }
                    >
                        {diagnosis ? (
                            <Space direction="vertical" size={8} style={{ width: "100%" }}>
                                <Space wrap size={8}>
                                    <Tag color={diagnosis.score >= 90 ? "green" : diagnosis.score >= 70 ? "gold" : "red"}>健康分 {diagnosis.score}</Tag>
                                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                        候选 {diagnosis.stats.candidates} · 已勾选 {diagnosis.stats.enabled} · 有触发词 {diagnosis.stats.withTriggers} · 无触发词 {diagnosis.stats.untrigged} · 唯一触发词 {diagnosis.stats.uniqueTriggers} · 重复 {diagnosis.stats.duplicateTriggers}
                                    </Typography.Text>
                                </Space>
                                {diagnosis.issues.length ? (
                                    <Table
                                        size="small"
                                        rowKey={(row) => `${row.code}-${row.workflow ?? ""}-${row.message}`}
                                        dataSource={diagnosis.issues}
                                        columns={diagnoseColumns as any}
                                        pagination={false}
                                        scroll={{ x: 720, y: 260 }}
                                    />
                                ) : (
                                    <Alert type="success" showIcon message="没发现问题：候选都有触发词，默认工作流也都在已勾选的候选里。" />
                                )}
                            </Space>
                        ) : (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                只读检查候选文件、标签和场景配置。缺少标签不等于不能被选中；实际选择由大模型完成。
                            </Typography.Text>
                        )}
                    </Card>

                    <Card size="small" title="场景默认工作流（保留旧配置，不用于自动兜底）">
                        <Space wrap>
                            {SCENARIOS.map((scenario) => (
                                <Space key={scenario.value} size={4}>
                                    <Typography.Text type="secondary" style={{ width: 90 }}>{scenario.label}</Typography.Text>
                                    <Select
                                        allowClear
                                        style={{ width: 260 }}
                                        value={draft.defaults[scenario.value] || undefined}
                                        onChange={(value) => patch({ defaults: { ...draft.defaults, [scenario.value]: value ?? undefined } })}
                                        options={enabledWorkflowNames.map((name) => ({ value: name, label: titleOf(name) }))}
                                    />
                                </Space>
                            ))}
                        </Space>
                    </Card>

                    <Card size="small" title="试跑索引" extra={<Button size="small" aria-label="试跑工作流选择" loading={routing} onClick={runRoutePreview}>试跑</Button>}>
                        <Space direction="vertical" size={8} style={{ width: "100%" }}>
                            <Space wrap>
                                <Input style={{ width: "min(360px, 100%)" }} value={routePrompt} onChange={(event) => setRoutePrompt(event.target.value)} placeholder="写一句用户会怎么说话" />
                                </Space>
                                <Space wrap aria-label="试跑输入素材">{mediaKeys.map(key =>
                                    <label key={key}>{mediaLabels[key]} {key === "firstFrame" || key === "lastFrame"
                                        ? <Switch size="small" aria-label={mediaLabels[key]} checked={media[key] === 1} onChange={on => setMedia(m => ({ ...m, [key]: Number(on) }))} />
                                        : <InputNumber size="small" aria-label={mediaLabels[key] + "数量"} precision={0} min={0} style={{ width: 62 }}
                                            value={media[key]} onChange={v => setMedia(m => ({ ...m, [key]: Math.max(0, Math.floor(Number(v) || 0)) }))} />}</label>)}
                            </Space>
                            {routeResult ? (
                                <Alert
                                    type={previewEvidence(routeResult).success ? "success" : "warning"}
                                    showIcon
                                    message={previewEvidence(routeResult).label + (routeResult.workflow ? `：${titleOf(routeResult.workflow)}` : "")}
                                    description={<Space direction="vertical" size={2}>
                                        {validMedia(routeResult.inputMedia) && <Typography.Text>选路输入：{mediaText(routeResult.inputMedia)}</Typography.Text>}
                                        {!!routeResult.excluded?.length && <details><summary>不兼容的候选（{routeResult.excluded.length}）</summary>{routeResult.excluded.map(c => <div key={c.workflow}>{titleOf(c.workflow)}：{c.reason}</div>)}</details>}
                                        {routeResult.confidence ? <Typography.Text>置信度：{confidenceLabels[routeResult.confidence]}{routeResult.match === "default" ? "（历史默认记录）" : ""}</Typography.Text> : null}
                                        {routeResult.matchedTriggers?.length ? <Typography.Text>相关标签：{routeResult.matchedTriggers.join("、")}</Typography.Text> : null}
                                        {routeResult.reason ? <Typography.Text type="secondary">{routeResult.reason}</Typography.Text> : null}
                                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>{routeResult.llm.ms}ms · {routeResult.llm.model}{routeResult.llm.error ? ` · ${routeResult.llm.error}` : ""}</Typography.Text>
                                    </Space>}
                                />
                            ) : null}
                        </Space>
                    </Card>

                    <Card id="omni-cases" size="small" title={`解析用例（${draft.testCases.length} 条）`} extra={<Space size={4} wrap>
                        <Button size="small" icon={<PlusOutlined />} onClick={() => addCase(false)}>添加用例</Button>
                        <Button size="small" onClick={() => addCase(true)}>从试跑加入</Button>
                        <Button size="small" type="primary" loading={runningCases} onClick={runCases}>跑全部用例</Button>
                    </Space>}>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                            切换「解析模型」或「思考等级」后直接点「跑全部用例」：用当前草稿里的模型、思考等级和候选清单逐条路由，不需要先保存。设了期望工作流的用例才判通过，没设的只记录实际结果。
                        </Typography.Text>
                        {caseSummary.recorded ? (
                            <Alert style={{ marginTop: 8 }} showIcon
                                type={caseSummary.judged ? (caseSummary.passed === caseSummary.judged ? "success" : "warning") : "info"}
                                message={caseSummary.judged
                                    ? `通过 ${caseSummary.passed}/${caseSummary.judged}${caseSummary.recorded > caseSummary.judged ? `，另 ${caseSummary.recorded - caseSummary.judged} 条仅记录` : ""}`
                                    : `已记录 ${caseSummary.recorded} 条实际结果（未设期望）`}
                            />
                        ) : null}
                        <div style={{ marginTop: 8 }}>
                            {draft.testCases.length ? (
                                <Table
                                    size="small"
                                    rowKey="id"
                                    dataSource={draft.testCases}
                                    pagination={false}
                                    scroll={{ x: 980 }}
                                    columns={[
                                        { title: "#", width: 44, render: (_: unknown, __: OmniTestCase, i: number) => i + 1 },
                                        { title: "用户提示词", width: 210, render: (_: unknown, c: OmniTestCase) => <Input.TextArea autoSize={{ minRows: 1, maxRows: 4 }} value={c.prompt} onChange={(e) => updateCase(c.id, { prompt: e.target.value })} placeholder="写一句用户会怎么说话" /> },
                                        { title: "场景", width: 120, render: (_: unknown, c: OmniTestCase) => <Select size="small" style={{ width: 110 }} value={c.scenario} onChange={(value) => updateCase(c.id, { scenario: value, inputMedia: undefined })} options={SCENARIOS} /> },
                                        { title: "期望工作流", width: 190, render: (_: unknown, c: OmniTestCase) => <Select size="small" allowClear style={{ width: 180 }} placeholder="留空=只记录" value={c.expected || undefined} onChange={(value) => updateCase(c.id, { expected: value ?? "" })} options={enabledWorkflowNames.map((name) => ({ value: name, label: titleOf(name) }))} /> },
                                        { title: "实际结果", width: 230, render: (_: unknown, c: OmniTestCase) => {
                                            const result = caseResults[c.id];
                                            if (!result) return <Typography.Text type="secondary">—</Typography.Text>;
                                            return <Space direction="vertical" size={0}>
                                                {c.expected.trim() ? <Tag color={result.ok ? "green" : "red"}>{result.ok ? "通过" : "失败"}</Tag> : <Tag>仅记录</Tag>}
                                                <Typography.Text style={{ fontSize: 11 }}>{result.workflow ? titleOf(result.workflow) : "未命中"} · {result.ms}ms · {result.model}{result.error ? ` · ${result.error}` : ""}</Typography.Text>
                                            </Space>;
                                        } },
                                        { title: "操作", width: 60, render: (_: unknown, c: OmniTestCase) => <Button type="link" size="small" danger icon={<DeleteOutlined />} onClick={() => deleteCase(c.id)} /> },
                                    ] as any}
                                />
                            ) : <Typography.Text type="secondary">还没有用例，点右上角「添加用例」，或从「试跑索引」把当前提示词加进来。</Typography.Text>}
                        </div>
                    </Card>

                    <Card size="small" title="内置提示词模板" extra={<Space size={4}>
                            <Button size="small" onClick={() => { setTplAnalyze(tplDefault.analyze); setTplIndex(tplDefault.index); setTplRoute(tplDefault.route); }}>恢复内置默认</Button>
                            <Button size="small" type="primary" loading={savingTpl} onClick={savePrompts}>保存模板</Button>
                        </Space>}>
                        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                            下面是引擎内置默认模板，可直接基于它修改；保存后成为覆盖，想恢复默认点「恢复内置默认」或清空该项后保存。占位符：解析用 {'{{WORKFLOWS}}'}/{'{{HINT}}'}；索引用 {'{{INDEX}}'}/{'{{HINT}}'}；路由用 {'{{CANDIDATES}}'}/{'{{INDEX}}'}/{'{{SCENARIO}}'}。
                        </Typography.Text>
                        <Space direction="vertical" size={6} style={{ width: "100%", marginTop: 8 }}>
                            <div>
                                <Typography.Text type="secondary">解析模板（一次性通览全部工作流，分配全局唯一的专属触发词）</Typography.Text>
                                <Input.TextArea autoSize={{ minRows: 6, maxRows: 20 }} value={tplAnalyze} onChange={(e) => setTplAnalyze(e.target.value)} placeholder="留空=内置默认" />
                            </div>
                            <div>
                                <Typography.Text type="secondary">索引模板（把触发词汇总成路由表）</Typography.Text>
                                <Input.TextArea autoSize={{ minRows: 4, maxRows: 10 }} value={tplIndex} onChange={(e) => setTplIndex(e.target.value)} placeholder="留空=内置默认" />
                            </div>
                            <div>
                                <Typography.Text type="secondary">路由模板（运行时按提示词选工作流）</Typography.Text>
                                <Input.TextArea autoSize={{ minRows: 5, maxRows: 16 }} value={tplRoute} onChange={(e) => setTplRoute(e.target.value)} placeholder="留空=内置默认" />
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
