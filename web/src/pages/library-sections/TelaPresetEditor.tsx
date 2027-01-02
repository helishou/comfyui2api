import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Input, InputNumber, Modal, Select, Space, Switch, Tag, Tabs, Tooltip, Typography } from "antd";
import { DeleteOutlined, PlusOutlined, SettingOutlined, ExperimentOutlined, VideoCameraOutlined, PictureOutlined } from "@ant-design/icons";
import { api, type TelaPreset, type TelaPresetDefaults, type WorkflowLlmConfig } from "../../api";

import { telaSamplerChoices } from "../../lib/tela-standard-params";

import "./tela-preset-editor.css";

type LoraRow = { file: string; strength: number };
type Draft = {
    title: string;
    negativePrompt: string;
    checkpoint?: string;
    size: string;
    durationMode: "seconds" | "frames";
    seconds?: number;
    frames?: number;
    fps?: number;
    samplingMode: "steps" | "knots";
    seed?: number;
    steps?: number;
    knots: string;
    cfg?: number;
    audio?: "generate" | "none";
    sampler?: string;
    refImageSize?: "match" | "max";
    previewMode: string;
    previewFps: string;
    loras: LoraRow[];
    llm?: WorkflowLlmConfig;
};
type ComfyFile = { name: string; path: string };
type Catalog = {
    data: string[];
    loras: string[];
    samplers: string[];
    enabled: boolean;
    error?: string;
    stale?: boolean;
    observedAt?: string;
    shared?: boolean;
    sharedRoot?: string;
    sources?: {
        tela: { data: string[]; loras: string[] };
        comfyui: { models: ComfyFile[]; loras: ComfyFile[]; root?: string; error?: string };
    };
};
type Choice = { value: string; label: ReactNode; keyword: string; disabled?: boolean };

const bareName = (value: string) => value.split(/[\\/]/).pop() ?? value;
const matchChoice = (input: string, option?: Choice) =>
    !!option && (option.value.toLowerCase().includes(input.toLowerCase()) || option.keyword.toLowerCase().includes(input.toLowerCase()));

function buildChoices(
    values: string[], tela: string[], comfy: ComfyFile[], extra: string[] = [],
    { shared = true }: { shared?: boolean } = {},
): Choice[] {
    const telaSet = new Set(tela.map(bareName));
    const comfyByName = new Map(comfy.map(row => [row.name, row.path]));
    const seen = new Set<string>();
    const result: Choice[] = [];
    const add = (value: string, label: ReactNode, keyword: string, disabled = false) => {
        const key = value.normalize("NFC").toLowerCase();
        if (!value || seen.has(key)) return;
        seen.add(key);
        result.push({ value, label, keyword, disabled });
    };
    for (const id of tela) {
        add(id, <Space size={4}><span>{id}</span><Tag color="purple" style={{ marginInlineEnd: 0 }}>Tela</Tag></Space>, id);
    }
    for (const id of values) {
        if (telaSet.has(bareName(id))) continue;
        const path = comfyByName.get(bareName(id));
        if (!shared) {
            add(id, <Tooltip title={`Tela 只加载自身 diffusion_models 目录里的模型，${path ? `此文件仅存在于 ComfyUI（${path}），` : ""}选它提交会报 404 model not found。`}>
                <Space size={4}><span>{id}</span><Tag color="red" style={{ marginInlineEnd: 0 }}>仅 ComfyUI · Tela 不可用</Tag></Space>
            </Tooltip>, `${id} ${path ?? ""}`, true);
        } else {
            add(id, path
                ? <Tooltip title={`Tela 与 ComfyUI 共用模型目录 · ${path}`}><Space size={4}><span>{id}</span><Tag color="blue" style={{ marginInlineEnd: 0 }}>共用</Tag></Space></Tooltip>
                : <Space size={4}><span>{id}</span><Tag style={{ marginInlineEnd: 0 }}>已绑定</Tag></Space>,
            path ? `${id} ${path}` : id);
        }
    }
    for (const id of extra) {
        if (seen.has(id.normalize("NFC").toLowerCase())) continue;
        if (!shared && !telaSet.has(bareName(id))) {
            add(id, <Space size={4}><span>{id}（原绑定）</span><Tag color="red" style={{ marginInlineEnd: 0 }}>仅 ComfyUI · Tela 不可用</Tag></Space>, id, true);
        } else {
            const verified = shared && telaSet.has(bareName(id));
            add(id, <span>{id}（原绑定{verified ? " · 共用目录已核验" : "，未核验"}）</span>, id);
        }
    }
    return result;
}

function fromPreset(preset: TelaPreset): Draft {
    const d = preset.defaults;
    const [previewMode, modifier] = String(d.preview ?? "").split(":");
    return {
        title: preset.title,
        negativePrompt: typeof d.negative_prompt === "string" ? d.negative_prompt : "",
        checkpoint: preset.checkpoint,
        size: d.size === undefined ? "" : String(d.size),
        durationMode: d.frames === undefined ? "seconds" : "frames",
        seconds: typeof d.seconds === "number" ? d.seconds : undefined,
        frames: typeof d.frames === "number" ? d.frames : undefined,
        fps: typeof d.fps === "number" ? d.fps : undefined,
        samplingMode: d.knots === undefined ? "steps" : "knots",
        seed: typeof d.seed === "number" ? d.seed : undefined,
        steps: typeof d.steps === "number" ? d.steps : undefined,
        knots: d.knots === undefined ? "" : String(d.knots),
        cfg: typeof d.cfg === "number" ? d.cfg : undefined,
        audio: d.audio === "generate" || d.audio === "none" ? d.audio : undefined,
        sampler: typeof d.sampler === "string" ? d.sampler : undefined,
        refImageSize: d.ref_image_size === "match" || d.ref_image_size === "max" ? d.ref_image_size : undefined,
        previewMode,
        previewFps: modifier?.replace(/^fps=/, "") ?? "",
        llm: preset.llm ? { ...preset.llm, ...(preset.family === "magi2" && !preset.llm.promptFormat?.startsWith("magi2-") ? { promptFormat: undefined } : {}) } : undefined,
        loras: (preset.loras ?? []).map(lora => ({ file: lora.file, strength: lora.strength })),
    };
}

function toPatch(draft: Draft) {
    const defaults: TelaPresetDefaults = {};
    const text = (value: string) => value.trim();
    if (text(draft.negativePrompt)) defaults.negative_prompt = text(draft.negativePrompt);
    if (text(draft.size)) defaults.size = text(draft.size);
    if (draft.durationMode === "seconds" && draft.seconds !== undefined) defaults.seconds = draft.seconds;
    if (draft.durationMode === "frames" && draft.frames !== undefined) defaults.frames = draft.frames;
    if (draft.fps !== undefined) defaults.fps = draft.fps;
    if (draft.seed !== undefined) defaults.seed = draft.seed;
    if (draft.samplingMode === "steps" && draft.steps !== undefined) defaults.steps = draft.steps;
    if (draft.samplingMode === "knots" && text(draft.knots)) defaults.knots = text(draft.knots);
    if (draft.cfg !== undefined) defaults.cfg = draft.cfg;
    if (draft.audio) defaults.audio = draft.audio;
    if (draft.sampler) defaults.sampler = draft.sampler;
    if (draft.refImageSize) defaults.ref_image_size = draft.refImageSize;
    if (draft.previewMode) defaults.preview = draft.previewMode + (["auto", "on", "vae"].includes(draft.previewMode) && text(draft.previewFps) ? ":fps=" + text(draft.previewFps) : "");
    return {
        title: draft.title,
        checkpoint: draft.checkpoint ?? "",
        defaults,
        ...(draft.llm ? { llm: draft.llm } : {}),
        loras: draft.loras.filter(lora => lora.file.trim() && Number.isFinite(lora.strength)),
    };
}

const label = (text: string) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{text}</Typography.Text>;

export function TelaPresetEditorModal({ preset, open, onClose, onSaved }: {
    preset: TelaPreset | null;
    open: boolean;
    onClose: () => void;
    onSaved: (preset: TelaPreset) => void;
}) {
    const [draft, setDraft] = useState<Draft | null>(null);
    const [catalog, setCatalog] = useState<Catalog | null>(null);
    const [llmState, setLlmState] = useState<Awaited<ReturnType<typeof api.llmState>> | null>(null);
    const [sourceLlm, setSourceLlm] = useState<WorkflowLlmConfig | null>(null);
    const [saving, setSaving] = useState(false);
    const [catalogLoading, setCatalogLoading] = useState(false);
    const [startingTela, setStartingTela] = useState(false);
    const catalogRequest = useRef<AbortController | null>(null);
    const owner = useRef<string | null>(null);
    const [error, setError] = useState("");
    const [tab, setTab] = useState("generation");
    const [probe, setProbe] = useState("");
    const [probeMedia, setProbeMedia] = useState({ images: 0, videos: 0, audios: 0, firstFrame: 0, lastFrame: 0 });
    const [probeResult, setProbeResult] = useState<Awaited<ReturnType<typeof api.previewTelaLlm>>["report"]>(null);
    const [probeError, setProbeError] = useState("");
    const [probing, setProbing] = useState(false);
    const probeRequest = useRef(0);
    const magi = preset?.family === "magi2" || preset?.id.startsWith("tela-magi2-preset-");
    const familyName = magi ? "MAGI-2" : "MiniMax H3";
    const samplerChoices = telaSamplerChoices(magi ? "magi2" : "h3");

    useEffect(() => {
        if (!open || !preset) return;
        setDraft(fromPreset(preset));
        setTab(preset.family === "magi2" ? "parser" : "generation");
        setProbe(""); setProbeResult(null); setProbeError(""); setProbing(false);
        setProbeMedia({ images: 0, videos: 0, audios: 0, firstFrame: 0, lastFrame: 0 });
        setError("");
        setCatalog(null);
        owner.current = preset.id;
        void refreshCatalog();
        let active = true;
        setLlmState(null);
        setSourceLlm(null);
        void api.llmState().then(v => { if (active) setLlmState(v); }).catch(() => {});
        if (!preset.sourceWorkflow.startsWith("native/tela/") && preset.family !== "magi2") void api.workflow(preset.sourceWorkflow).then(v => { if (active) setSourceLlm(v.config?.llm ?? null); }).catch(() => {});
        return () => { active = false; owner.current = null; ++probeRequest.current; catalogRequest.current?.abort(); catalogRequest.current = null; };
        // 仅在打开或切换预设时重置草稿，避免父组件刷新打断编辑
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, preset?.id]);

    async function refreshCatalog() {
        catalogRequest.current?.abort();
        const controller = new AbortController();
        catalogRequest.current = controller;
        setCatalogLoading(true);
        try {
            const next = await api.telaCheckpoints(controller.signal, preset?.family);
            if (catalogRequest.current === controller && !controller.signal.aborted) setCatalog(next);
        } catch {
            if (catalogRequest.current === controller && !controller.signal.aborted)
                setCatalog(previous => ({ data: previous?.data ?? [], loras: previous?.loras ?? [], samplers: previous?.samplers ?? [], enabled: previous?.enabled ?? false, stale: true, error: "读取 Tela 可选模型与采样器失败，请重试" }));
        } finally {
            if (catalogRequest.current === controller) setCatalogLoading(false);
        }
    }
    async function startTela() {
        const presetOwner = owner.current;
        setStartingTela(true);
        try {
            await api.startLocalEngine("tela");
            if (owner.current === presetOwner) await refreshCatalog();
        } catch (cause) {
            if (owner.current === presetOwner) setError((cause as Error).message);
        } finally { setStartingTela(false); }
    }

    const patch = (next: Partial<Draft>) => setDraft(current => current ? { ...current, ...next } : current);
    const patchLlm = (next: Partial<WorkflowLlmConfig>) => setDraft(current => current ? {
        ...current, llm: { enabled: false, ...current.llm, ...next },
    } : current);
    const setLora = (index: number, next: Partial<LoraRow>) => setDraft(current => current ? {
        ...current, loras: current.loras.map((row, i) => i === index ? { ...row, ...next } : row),
    } : current);

    const save = async () => {
        if (!draft || !preset || saving) return;
        setSaving(true);
        setError("");
        try {
            const result = await api.updateTelaWorkflow(preset.id, toPatch(draft));
            onSaved(result.preset);
        } catch (cause) {
            setError((cause as Error).message);
        } finally {
            setSaving(false);
        }
    };

    const runProbe = async () => {
        if (!draft?.llm?.enabled || !preset || !probe.trim() || probing) return;
        const id = ++probeRequest.current;
        setProbing(true); setProbeResult(null); setProbeError("");
        try {
            const result = await api.previewTelaLlm(preset.id, { prompt: probe, llm: draft.llm, defaults: toPatch(draft).defaults, media: probeMedia });
            if (probeRequest.current === id) { setProbeResult(result.report); if (!result.report) setProbeError("解析未执行：请检查调试模拟模式或文字模型设置。"); }
        } catch (cause) {
            if (probeRequest.current === id) setProbeError((cause as Error).message);
        } finally {
            if (probeRequest.current === id) setProbing(false);
        }
    };
    const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px 16px" };
    const field = (title: string, control: ReactNode) => <div key={title} className="tela-preset-field">
        <div style={{ marginBottom: 4 }}>{label(title)}</div>
        {control}
    </div>;
    const telaModels = catalog?.sources?.tela.data ?? catalog?.data ?? [];
    const telaLoras = catalog?.sources?.tela.loras ?? catalog?.loras ?? [];
    const comfyModels = catalog?.sources?.comfyui.models ?? [];
    const comfyLoras = catalog?.sources?.comfyui.loras ?? [];
    // 共用目录时两侧 checkpoint 完全一致；未共用时仍禁用仅 ComfyUI 的模型避免 404。
    const shared = catalog?.shared === true;
    const modelChoices = buildChoices(
        catalog?.data ?? [], telaModels, comfyModels,
        draft?.checkpoint ? [draft.checkpoint] : [],
        { shared },
    );
    const loraChoices = buildChoices(
        [...(catalog?.loras ?? []), ...(draft?.loras ?? []).map(row => row.file).filter(Boolean)],
        telaLoras, comfyLoras,
    );
    // Tela 离线时 sources.tela 可能是空/过期快照（离线是常态：网关按需拉起），
    // 不能据此断言「绑定模型不在目录」。只有实时核验（非 stale）才出红牌；
    // 未核验时由上方黄色「目录暂不可达」提示覆盖，不再叠加误报。
    const telaCatalogLive = catalog?.stale === false;
    const checkpointMissingInTela = telaCatalogLive
        && Boolean(draft?.checkpoint && catalog?.sources?.tela)
        && !(catalog?.sources?.tela?.data ?? []).includes(bareName(draft?.checkpoint ?? ""));
    const catalogMessage = [
        catalog?.error,
        catalog?.sources?.comfyui.error ? `ComfyUI 本地目录：${catalog.sources.comfyui.error}` : "",
    ].filter(Boolean).join("；");

    return <Modal
        open={open && !!preset}
        title={<Space wrap><span>{preset ? preset.title : "编辑 Tela 工作流"}</span><Tag color={magi ? "geekblue" : "purple"}>{familyName}</Tag><Typography.Text type="secondary">工作流配置</Typography.Text></Space>}
        width="min(1080px, 96vw)"
        className="tela-preset-editor"
        styles={{ body: { maxHeight: "78vh", overflowY: "auto", paddingRight: 4 } }}
        onCancel={onClose}
        closable={!saving}
        maskClosable={!saving}
        style={{top:24}}
        footer={[
            <Button key="cancel" onClick={onClose} disabled={saving}>取消</Button>,
            <Button key="save" type="primary" loading={saving} onClick={() => void save()} disabled={!draft}>保存参数</Button>,
        ]}
    >
        {draft ? <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <div className="tela-preset-summary">
                <div><span>输出尺寸</span><strong>{draft.size || (magi ? "608x352" : "1280x704")}</strong></div>
                <div><span>时长 / 帧数</span><strong>{draft.durationMode === "frames" ? (draft.frames ?? "默认") + " 帧" : (draft.seconds ?? (magi ? 1 : 6)) + " 秒"}</strong></div>
                <div><span>帧率</span><strong>{magi ? draft.fps ?? 12.5 : 24} fps</strong></div>
                <div><span>前置解析</span><strong>{draft.llm?.enabled ? "启用" : "关闭"}</strong></div>
            </div>
            <Typography.Text type="secondary">预设默认值仅在请求未指定时生效。{magi ? "MAGI-2 使用独立 Tela 服务与模型目录。" : shared ? "模型目录与 ComfyUI 共用。" : "视频模型来自 Tela 自身目录。"} LoRA 可从 Tela 或 ComfyUI 本地目录选择。</Typography.Text>
            {checkpointMissingInTela ? <Alert type="error" showIcon
                message={`当前绑定模型 ${draft.checkpoint} 不在 Tela 模型目录中`}
                description="Tela 提交会报 HTTP 404 model not found。请改选带「Tela」标签的模型，或先把该文件放入 Tela 的 diffusion_models 目录。"
                action={<Button size="small" onClick={() => void refreshCatalog()}>刷新目录</Button>} /> : null}
            {catalogMessage ? <Alert type="warning" showIcon message={catalogMessage}
                action={<Space wrap><Button size="small" loading={catalogLoading} onClick={() => void refreshCatalog()}>刷新目录</Button>
                    {catalog?.enabled && preset?.family !== "magi2" && catalog.error && /未启动或正在加载/.test(catalog.error) ? <Button size="small" loading={startingTela}
                        disabled={saving} onClick={() => void startTela()}>启动 Tela</Button> : null}</Space>} /> : null}
            {error ? <Alert type="error" showIcon message={error} /> : null}
            <Tabs activeKey={tab} onChange={setTab} items={[
                {key:"generation", label:<Space><SettingOutlined/>生成参数</Space>, children:<Space direction="vertical" size={16} style={{width:"100%"}}>
            <div style={grid}>
                {field("预设名称", <Input value={draft.title} onChange={e => patch({ title: e.target.value })} placeholder="预设名称" />)}
                {field("绑定 Tela 视频模型", <Select<string, Choice>
                    allowClear showSearch loading={catalogLoading}
                    style={{ width: "100%" }}
                    placeholder={catalogLoading ? "读取模型目录中" : `选择 ${familyName} 模型`}
                    value={draft.checkpoint || undefined}
                    onChange={value => patch({ checkpoint: value })}
                    options={modelChoices}
                    filterOption={matchChoice}
                    notFoundContent={catalogLoading ? "正在读取目录" : `无可用 ${familyName} 模型`}
                />)}
            </div>
            <Typography.Text strong>默认生成参数</Typography.Text>
            <div style={grid}>
                {field(magi ? "输出尺寸（宽 × 高）" : "输出尺寸（宽 × 高，32 的倍数）", <Space.Compact style={{width:"100%"}}><Input value={draft.size} onChange={e => patch({ size: e.target.value })} placeholder={magi ? "默认 608x352" : "默认 1280x704"} /><Select aria-label="常用尺寸" value={undefined} placeholder="常用" style={{width:112}} onChange={size => patch({size})} options={(magi ? ["608x352","640x384","352x608","768x432","1280x704"] : ["864x480","480x864","960x544","1280x704","704x1280"]).map(value => ({value,label:value}))}/></Space.Compact>)}
                {field("种子（-1 为随机）", <InputNumber style={{ width: "100%" }} value={draft.seed} min={-1} max={0xffffffff}
                    onChange={v => patch({ seed: typeof v === "number" ? v : undefined })} placeholder="留空由 Tela 决定" />)}
                {field("时长模式", <Select value={draft.durationMode} onChange={(mode: "seconds" | "frames") => patch({
                    durationMode: mode,
                    seconds: mode === "seconds" ? draft.seconds : undefined,
                    frames: mode === "frames" ? draft.frames : undefined,
                })} options={[{ label: "按时长（秒）", value: "seconds" }, { label: "按帧数", value: "frames" }]} />)}
                {draft.durationMode === "seconds"
                    ? field("时长（秒）", <InputNumber style={{ width: "100%" }} value={draft.seconds} min={0.01} max={120} step={0.5}
                        onChange={v => patch({ seconds: typeof v === "number" ? v : undefined })} placeholder={magi ? "留空使用默认 1 秒" : "留空使用默认 6 秒"} />)
                    : field("帧数", <InputNumber style={{ width: "100%" }} value={draft.frames} min={5} max={1024} step={1}
                        onChange={v => patch({ frames: typeof v === "number" ? Math.round(v) : undefined })} placeholder="5–1024" />)}
                {field("帧率 fps", magi ? <InputNumber style={{ width: "100%" }} value={draft.fps} min={1} max={120} step={0.5}
                    onChange={v => patch({ fps: typeof v === "number" ? v : undefined })} placeholder="默认 12.5" /> : <Input readOnly value="24（H3 固定）" />)}
                {field("采样模式", <Select value={draft.samplingMode} onChange={(mode: "steps" | "knots") => patch({
                    samplingMode: mode,
                    steps: mode === "steps" ? draft.steps : undefined,
                    knots: mode === "knots" ? draft.knots : "",
                })} options={[{ label: "采样步数", value: "steps" }, { label: "Sigma 序列（knots）", value: "knots" }]} />)}
                {draft.samplingMode === "steps"
                    ? field("采样步数", <InputNumber style={{ width: "100%" }} value={draft.steps} min={1} max={100} step={1}
                        onChange={v => patch({ steps: typeof v === "number" ? Math.round(v) : undefined })} placeholder="1–100" />)
                    : field("Sigma 序列", <Input value={draft.knots} onChange={e => patch({ knots: e.target.value })} placeholder="如 1,0.8,0.4,0（从 1 严格递减到 0）" />)}
                {field("CFG（提示词引导强度）", <InputNumber style={{ width: "100%" }} value={draft.cfg} min={0} step={0.1}
                    onChange={v => patch({ cfg: typeof v === "number" ? v : undefined })} placeholder="留空使用 Tela 默认" />)}
                {field("音频模式", <Select allowClear value={draft.audio} onChange={v => patch({ audio: v })} placeholder="留空使用 Tela 默认"
                    options={[{ label: "生成音频（generate）", value: "generate" }, { label: "无音频（none）", value: "none" }]} />)}
                {field("参考图尺寸模式", <Select aria-label="参考图尺寸模式" allowClear value={draft.refImageSize}
                    onChange={value => patch({ refImageSize: value })}
                    style={{ width: "100%" }} placeholder="沿用 Tela 默认（match）"
                    options={[
                        { value: "match", label: "match · 匹配生成像素面积" },
                        { value: "max", label: "max · 保留细节（短边上限 2048）" },
                    ]} />)}
                {field("采样器", <Select aria-label="采样器" allowClear showSearch value={draft.sampler} onChange={v => patch({ sampler: v })} placeholder="留空使用 Tela 默认"
                    status={draft.sampler && !samplerChoices.includes(draft.sampler) ? "error" : undefined}
                    options={[...samplerChoices.map(id => ({ label: id, value: id })),
                        ...(draft.sampler && !samplerChoices.includes(draft.sampler) ? [{ label: draft.sampler + "（旧配置，不支持此模型）", value: draft.sampler, disabled: true }] : [])]} />)}
            </div>
            {field("默认负面提示词", <Input.TextArea rows={3} value={draft.negativePrompt} onChange={e=>patch({negativePrompt:e.target.value})} placeholder="可选；请求指定负面提示词时优先使用请求值" />)}
            </Space>},
            {key:"parser", label:<Space><ExperimentOutlined/>LLM 前置解析{draft.llm?.enabled && <Tag color="success" style={{margin:0}}>ON</Tag>}</Space>, children:<Space direction="vertical" size={16} style={{width:"100%"}}>
            <Space wrap>
                <Typography.Text strong>LLM 前置解析</Typography.Text>
                <Switch aria-label="LLM 前置解析" checked={Boolean(draft.llm?.enabled)}
                    onChange={enabled => patchLlm({ enabled })} />
                {sourceLlm && <Button size="small" onClick={() => patch({ llm: { ...sourceLlm, ...(magi && !sourceLlm.promptFormat?.startsWith("magi2-") ? {promptFormat:undefined} : {}) } })}>复制原工作流 LLM 配置</Button>}
            </Space>
            <Alert type="info" showIcon message={magi ? "MAGI-2 官方提示词编译" : "H3 提示词解析"} description={magi ? "默认按实际素材自动识别：无参考为文生，首尾帧为图生，普通参考素材为多参考，改写为对应官方结构。只改写正文，不改变时长、尺寸或参考图。纯执行 / 固定版本 / 调试模拟跳过解析。" : "普通生成先解析提示词和未指定的原生参数；纯执行与调试模拟跳过解析。"} />
            <div style={grid}>
                {field("文字模型", <Select allowClear showSearch value={draft.llm?.model} onChange={model => patchLlm({ model })}
                    placeholder={llmState?.settings.defaultModel ? "全局默认：" + llmState.settings.defaultModel : "跟随全局默认"}
                    options={[...(llmState?.models ?? []).map(m => ({value:m.qualifiedId,label:m.id + "（" + m.channel + "）"})),
                        ...(draft.llm?.model && !llmState?.models.some(m => m.qualifiedId === draft.llm?.model) ? [{ value: draft.llm.model, label: draft.llm.model }] : [])]}
                />)}
                {field("思考等级", <Select allowClear value={draft.llm?.reasoningEffort} onChange={reasoningEffort => patchLlm({ reasoningEffort })}
                    placeholder="跟随全局" options={["off","minimal","low","medium","high"].map(value => ({ value }))} />)}
                {field("提示词格式", <Select aria-label="提示词格式" allowClear value={draft.llm?.promptFormat} onChange={promptFormat => patchLlm({ promptFormat })}
                    style={{width:"100%"}} placeholder={magi ? "自动 · 按实际参考素材" : "普通自然语言"} options={magi ? [
                        {value:"magi2-t2v",label:"文生视频 · Global / Dynamic"},
                        {value:"magi2-i2v",label:"图生视频 · Caption / Shot Timeline"},
                        {value:"magi2-r2v",label:"多参考 · ref_N"},
                        {value:"magi2-guide",label:"在线指南 · @ImageN（兼容格式）"},
                    ] : ["ref2va","t2va","i2va","fl2va","l2va"].map(value => ({ value, label:value }))} />)}
                {field("解析超时（秒）", <InputNumber min={1} max={600} step={1} style={{width:"100%"}} value={draft.llm?.timeoutMs === undefined ? undefined : draft.llm.timeoutMs / 1000}
                    onChange={seconds => patchLlm({ timeoutMs: seconds == null ? undefined : Math.round(seconds * 1000) })} placeholder={magi ? "默认至少 120 秒" : "跟随全局"} />)}
                {field("最大输出 Token", <InputNumber min={1} max={32768} style={{width:"100%"}} value={draft.llm?.maxOutputTokens}
                    onChange={maxOutputTokens => patchLlm({ maxOutputTokens: maxOutputTokens ?? undefined })} placeholder={magi ? "默认 8192" : "默认 2400"} />)}
            </div>
            {field("额外指令（前 500 字生效）", <Input.TextArea autoSize={{minRows:3,maxRows:8}} showCount maxLength={500} value={draft.llm?.instructions ?? ""}
                onChange={event => patchLlm({ instructions: event.target.value })} />)}
            <div className="tela-parser-probe">
                <Space wrap><Typography.Text strong>解析试跑</Typography.Text><Tag>仅文字模型</Tag><Typography.Text type="secondary">当前草稿直接测试，不保存、不生成视频</Typography.Text></Space>
                <Input.TextArea aria-label="测试提示词" value={probe} onChange={e=>setProbe(e.target.value)} rows={4} placeholder="输入原始提示词，检查官方格式输出…" />
                <div className="tela-probe-media">
                    {(["images","videos","audios","firstFrame","lastFrame"] as const).map((key,i)=>field(["参考图","参考视频","参考音频","首帧","尾帧"][i],<InputNumber aria-label={key} style={{width:"100%"}} min={0} max={i>=3?1:64} precision={0} value={probeMedia[key]} onChange={v=>setProbeMedia(m=>({...m,[key]:v??0}))}/>))}
                </div>
                <Button type="primary" icon={<ExperimentOutlined/>} loading={probing} disabled={!draft.llm?.enabled || !probe.trim()} onClick={()=>void runProbe()}>运行解析</Button>
                {probeError && <Alert type="error" showIcon message={probeError}/>}
                {probeResult && <><Alert type={probeResult.error?"warning":"success"} showIcon message={probeResult.error || `解析完成 · ${probeResult.promptFormat ?? "自然语言"} · ${probeResult.ms} ms`} description={probeResult.model}/>
                    <div className="tela-probe-comparison">
                        <div>{label("解析前")}<pre>{probeResult.promptBefore}</pre></div>
                        <div>{label("解析后（实际输入）")}<pre>{probeResult.promptAfter}</pre></div>
                    </div>
                    {Object.keys(probeResult.params).length>0 && <pre>{JSON.stringify(probeResult.params,null,2)}</pre>}
                </>}
            </div>
            </Space>},
            {key:"preview", label:<Space><VideoCameraOutlined/>实时预览</Space>, children:<Space direction="vertical" size={16} style={{width:"100%"}}>
            <Typography.Text strong>生成中实时预览</Typography.Text>
            <div style={grid}>
                {field("预览模式", <Select aria-label="生成中预览模式" style={{ width: "100%" }} value={draft.previewMode}
                    onChange={value => patch({ previewMode: value, previewFps: "" })}
                    options={[
                        { value: "", label: "沿用 Tela 服务配置" },
                        { value: "off", label: "关闭" },
                        { value: "auto", label: "自动（auto）" },
                        { value: "on", label: "开启（on）" },
                        { value: "linear", label: "线性预览（linear）" },
                        { value: "vae", label: "VAE 预览（vae）" },
                    ]} />)}
                {["auto", "on", "vae"].includes(draft.previewMode) && field("预览帧率", <Input aria-label="预览帧率" value={draft.previewFps}
                    onChange={event => patch({ previewFps: event.target.value })} placeholder="留空默认，或 auto / full / 1–24" />)}
            </div>
            <Typography.Text type="secondary">只影响后续生成请求；已提交任务无法通过修改预设改变预览。预览会占用额外资源，可按需关闭。</Typography.Text>
            </Space>},
            {key:"lora", label:<Space><PictureOutlined/>LoRA 栈 ({draft.loras.length})</Space>, children:<Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Space>
                    <Typography.Text strong>LoRA 栈（按应用顺序，0 为禁用）</Typography.Text>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => patch({ loras: [...draft.loras, { file: "", strength: 1 }] })}>添加</Button>
                </Space>
                {draft.loras.length ? draft.loras.map((lora, index) => <Space key={index} size={8} wrap>
                    <Select<string, Choice> style={{ width: 320 }} allowClear showSearch
                        placeholder={`选择 ${familyName} LoRA（裸文件名）`}
                        value={lora.file || undefined}
                        onChange={value => setLora(index, { file: value ?? "" })}
                        options={loraChoices}
                        filterOption={matchChoice}
                        notFoundContent={`无可用 ${familyName} LoRA`} />
                    <InputNumber aria-label={`LoRA ${index+1} 强度`} style={{ width: 120 }} value={lora.strength} min={-10} max={10} step={0.05}
                        onChange={v => setLora(index, { strength: typeof v === "number" ? v : 0 })} />
                    <Button type="text" danger icon={<DeleteOutlined />} aria-label={`删除第 ${index + 1} 个 LoRA`}
                        onClick={() => patch({ loras: draft.loras.filter((_, i) => i !== index) })} />
                </Space>) : <Typography.Text type="secondary">无 LoRA（会清除 Tela 启动默认 LoRA）</Typography.Text>}
            </Space>},
            ]}/>
        </Space> : null}
    </Modal>;
}
