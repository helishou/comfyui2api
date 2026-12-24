import { useEffect, useState } from "react";
import { Alert, Button, Input, InputNumber, Modal, Select, Space, Typography } from "antd";
import { DeleteOutlined, PlusOutlined } from "@ant-design/icons";
import { api, type TelaPreset, type TelaPresetDefaults } from "../../api";

type LoraRow = { file: string; strength: number };
type Draft = {
    title: string;
    checkpoint?: string;
    size: string;
    durationMode: "seconds" | "frames";
    seconds?: number;
    frames?: number;
    samplingMode: "steps" | "knots";
    seed?: number;
    steps?: number;
    knots: string;
    cfg?: number;
    audio?: "generate" | "none";
    sampler?: string;
    loras: LoraRow[];
};
type Catalog = { data: string[]; loras: string[]; samplers: string[]; enabled: boolean; error?: string };

function fromPreset(preset: TelaPreset): Draft {
    const d = preset.defaults;
    return {
        title: preset.title,
        checkpoint: preset.checkpoint,
        size: d.size === undefined ? "" : String(d.size),
        durationMode: d.frames === undefined ? "seconds" : "frames",
        seconds: typeof d.seconds === "number" ? d.seconds : undefined,
        frames: typeof d.frames === "number" ? d.frames : undefined,
        samplingMode: d.knots === undefined ? "steps" : "knots",
        seed: typeof d.seed === "number" ? d.seed : undefined,
        steps: typeof d.steps === "number" ? d.steps : undefined,
        knots: d.knots === undefined ? "" : String(d.knots),
        cfg: typeof d.cfg === "number" ? d.cfg : undefined,
        audio: d.audio === "generate" || d.audio === "none" ? d.audio : undefined,
        sampler: typeof d.sampler === "string" ? d.sampler : undefined,
        loras: (preset.loras ?? []).map(lora => ({ file: lora.file, strength: lora.strength })),
    };
}

function toPatch(draft: Draft) {
    const defaults: TelaPresetDefaults = {};
    const text = (value: string) => value.trim();
    if (text(draft.size)) defaults.size = text(draft.size);
    if (draft.durationMode === "seconds" && draft.seconds !== undefined) defaults.seconds = draft.seconds;
    if (draft.durationMode === "frames" && draft.frames !== undefined) defaults.frames = draft.frames;
    if (draft.seed !== undefined) defaults.seed = draft.seed;
    if (draft.samplingMode === "steps" && draft.steps !== undefined) defaults.steps = draft.steps;
    if (draft.samplingMode === "knots" && text(draft.knots)) defaults.knots = text(draft.knots);
    if (draft.cfg !== undefined) defaults.cfg = draft.cfg;
    if (draft.audio) defaults.audio = draft.audio;
    if (draft.sampler) defaults.sampler = draft.sampler;
    return {
        title: draft.title,
        checkpoint: draft.checkpoint ?? "",
        defaults,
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
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    useEffect(() => {
        if (!open || !preset) return;
        setDraft(fromPreset(preset));
        setError("");
        setCatalog(null);
        api.telaCheckpoints()
            .then(setCatalog)
            .catch(() => setCatalog({ data: [], loras: [], samplers: [], enabled: false, error: "读取 Tela 可选模型与采样器失败" }));
        // 仅在打开或切换预设时重置草稿，避免父组件刷新打断编辑
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, preset?.id]);

    const patch = (next: Partial<Draft>) => setDraft(current => current ? { ...current, ...next } : current);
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

    const grid: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px 16px" };
    const field = (title: string, control: React.ReactNode) => <div key={title}>
        <div style={{ marginBottom: 4 }}>{label(title)}</div>
        {control}
    </div>;

    return <Modal
        open={open && !!preset}
        title={preset ? `编辑 Tela 工作流 · ${preset.title}` : "编辑 Tela 工作流"}
        width={720}
        onCancel={onClose}
        closable={!saving}
        maskClosable={!saving}
        footer={[
            <Button key="cancel" onClick={onClose} disabled={saving}>取消</Button>,
            <Button key="save" type="primary" loading={saving} onClick={() => void save()} disabled={!draft}>保存参数</Button>,
        ]}
    >
        {draft ? <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Typography.Text type="secondary">
                这里改的是该 Tela 预设的默认值和绑定模型，生成请求未指定对应参数时生效；不会改动原 ComfyUI 工作流。
            </Typography.Text>
            {catalog?.error ? <Alert type="warning" showIcon message={catalog.error} /> : null}
            {error ? <Alert type="error" showIcon message={error} /> : null}
            <div style={grid}>
                {field("预设名称", <Input value={draft.title} onChange={e => patch({ title: e.target.value })} placeholder="预设名称" />)}
                {field("绑定 Tela 视频模型", <Select
                    allowClear showSearch
                    placeholder="选择已安装的 Tela 视频模型"
                    value={draft.checkpoint || undefined}
                    onChange={value => patch({ checkpoint: value })}
                    options={(catalog?.data ?? (draft.checkpoint ? [draft.checkpoint] : [])).map(id => ({ label: id, value: id }))}
                    notFoundContent="无可用模型"
                />)}
            </div>
            <Typography.Text strong>默认生成参数</Typography.Text>
            <div style={grid}>
                {field("尺寸（宽x高，32 的倍数）", <Input value={draft.size} onChange={e => patch({ size: e.target.value })} placeholder="留空使用 Tela 默认 1280x704，例如 960x544" />)}
                {field("种子（-1 为随机）", <InputNumber style={{ width: "100%" }} value={draft.seed} min={-1} max={0xffffffff}
                    onChange={v => patch({ seed: typeof v === "number" ? v : undefined })} placeholder="留空由 Tela 决定" />)}
                {field("时长模式", <Select value={draft.durationMode} onChange={(mode: "seconds" | "frames") => patch({
                    durationMode: mode,
                    seconds: mode === "seconds" ? draft.seconds : undefined,
                    frames: mode === "frames" ? draft.frames : undefined,
                })} options={[{ label: "按时长（秒）", value: "seconds" }, { label: "按帧数", value: "frames" }]} />)}
                {draft.durationMode === "seconds"
                    ? field("时长（秒）", <InputNumber style={{ width: "100%" }} value={draft.seconds} min={0.01} max={120} step={0.5}
                        onChange={v => patch({ seconds: typeof v === "number" ? v : undefined })} placeholder="留空使用 Tela 默认 6 秒" />)
                    : field("帧数", <InputNumber style={{ width: "100%" }} value={draft.frames} min={5} max={1024} step={1}
                        onChange={v => patch({ frames: typeof v === "number" ? Math.round(v) : undefined })} placeholder="5–1024" />)}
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
                {field("采样器", <Select allowClear showSearch value={draft.sampler} onChange={v => patch({ sampler: v })} placeholder="留空使用 Tela 默认"
                    options={(catalog?.samplers ?? (draft.sampler ? [draft.sampler] : [])).map(id => ({ label: id, value: id }))} />)}
            </div>
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Space>
                    <Typography.Text strong>LoRA 栈（按应用顺序）</Typography.Text>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => patch({ loras: [...draft.loras, { file: "", strength: 1 }] })}>添加</Button>
                </Space>
                {draft.loras.length ? draft.loras.map((lora, index) => <Space key={index} size={8} wrap>
                    <Select style={{ width: 320 }} allowClear showSearch
                        placeholder="选择 LoRA 文件（裸文件名）"
                        value={lora.file || undefined}
                        onChange={value => setLora(index, { file: value ?? "" })}
                        options={[...new Set([...(catalog?.loras ?? []), ...draft.loras.map(row => row.file).filter(Boolean)])].map(id => ({ label: id, value: id }))}
                        notFoundContent={catalog?.error ? "Tela 未返回 LoRA 列表，可先启动 Tela" : "无可用 LoRA"} />
                    <InputNumber style={{ width: 120 }} value={lora.strength} min={-10} max={10} step={0.05}
                        onChange={v => setLora(index, { strength: typeof v === "number" ? v : 0 })} />
                    <Button type="text" danger icon={<DeleteOutlined />} aria-label={`删除第 ${index + 1} 个 LoRA`}
                        onClick={() => patch({ loras: draft.loras.filter((_, i) => i !== index) })} />
                </Space>) : <Typography.Text type="secondary">无 LoRA（会清除 Tela 启动默认 LoRA）</Typography.Text>}
            </Space>
        </Space> : null}
    </Modal>;
}
