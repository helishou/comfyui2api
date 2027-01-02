import { Alert, App as AntApp, Button, Descriptions, Modal, Select, Space, Spin, Typography } from "antd";
import { SwapOutlined } from "@ant-design/icons";
import { useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError, type TelaConversion, type TelaPreset, type TelaPresetDefaults } from "../../api";

const LABELS: Record<keyof TelaPresetDefaults, string> = {
    negative_prompt: "负面提示词", size: "尺寸", seconds: "时长（秒）", frames: "帧数", fps: "帧率", seed: "种子", steps: "步数", cfg: "提示词引导强度（CFG）", audio: "音频模式", sampler: "采样器", knots: "Sigma 序列", preview: "生成中预览", ref_image_size: "参考图尺寸模式",
};

export function TelaConversionButton({ name, dirty }: { name: string; dirty: boolean }) {
    const { message } = AntApp.useApp();
    const [open, setOpen] = useState(false);
    const [preview, setPreview] = useState<TelaConversion | null>(null);
    const [created, setCreated] = useState<{ preset: TelaPreset; enabled: boolean } | null>(null);
    const [checkpoint, setCheckpoint] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    const load = async () => {
        setError("");
        setPreview(null);
        setLoading(true);
        try {
            const next = await api.telaConversion(name);
            setPreview(next);
            setCheckpoint(next.preset.checkpoint);
        }
        catch (cause) { setError((cause as Error).message); }
        finally { setLoading(false); }
    };
    const save = async () => {
        if (!preview || saving) return;
        setSaving(true);
        setError("");
        try {
            setCreated(await api.saveTelaConversion(name, preview.revision, checkpoint));
            message.success("Tela 工作流已保存");
        } catch (cause) {
            if (cause instanceof ApiError && cause.status === 409) setPreview(null);
            setError((cause as Error).message);
        } finally { setSaving(false); }
    };

    return <>
        <Button icon={<SwapOutlined />} disabled={dirty} title={dirty ? "请先保存改动，再转换" : undefined}
            onClick={() => { setCreated(null); setOpen(true); void load(); }}>
            转为 Tela 工作流
        </Button>
        <Modal
            title="转为 Tela 工作流"
            open={open}
            onCancel={() => setOpen(false)}
            onOk={() => { if (created) setOpen(false); else void save(); }}
            okText={created ? "完成" : preview?.current ? "更新 Tela 预设" : "保存 Tela 工作流"}
            cancelText="取消"
            confirmLoading={saving}
            okButtonProps={{ disabled: !created && (!preview || loading || dirty || (preview.enabled && !checkpoint)) }}
            cancelButtonProps={{ disabled: saving }}
            closable={!saving}
            maskClosable={!saving}
            keyboard={!saving}
        >
            {loading ? <Spin /> : null}
            {error ? <Alert type="error" showIcon message={error}
                action={!preview ? <Button size="small" onClick={load}>重新预览</Button> : undefined} /> : null}
            {created ? <Space direction="vertical">
                <Typography.Text>已保存为独立的 Tela 工作流，原工作流保留。</Typography.Text>
                <Typography.Text copyable>{created.preset.id}</Typography.Text>
                <Space>
                    <Link to={`/library?engine=tela&q=${encodeURIComponent(created.preset.id)}`}>在工作流库查看</Link>
                    {created.enabled ? <Link to={`/try?model=${encodeURIComponent(created.preset.id)}`}>在试用页打开</Link> : <Typography.Text type="secondary">配置 Tela 服务后请回来绑定模型</Typography.Text>}
                </Space>
            </Space> : preview ? <Space direction="vertical" style={{ width: "100%" }}>
                <Typography.Text>原工作流保留。此次只保存预设，不会提交生成任务。</Typography.Text>
                {preview.current ? <Typography.Text type="secondary">这个原工作流已有 Tela 预设，保存将更新同一个模型 ID。</Typography.Text> : null}
                {!preview.enabled ? <Alert type="warning" showIcon message="尚未配置 Tela 服务，可以保存原模型名；配置后请回来绑定模型。" /> : null}
                {preview.catalogError ? <Alert type="error" showIcon message={preview.catalogError}
                    action={<Button size="small" onClick={load}>重试</Button>} /> : null}
                {preview.preset.frameSlots?.length ? <Typography.Text>生成时须重新上传：{preview.preset.frameSlots.map(k => k === "first_frame" ? "首帧" : "尾帧").join("、")}。预设只保存槽位，不保存图片。</Typography.Text> : null}
                <Typography.Text>LLM 前置解析：{preview.preset.llm?.enabled ? "开启 · " + (preview.preset.llm.model || "全局默认模型") : "关闭"}（可在 Tela 预设中独立编辑）</Typography.Text>
                <Typography.Text>迁移 LoRA（按应用顺序）：{preview.preset.loras?.map(lora => `${lora.file} × ${lora.strength}`).join(" → ") || "无（会清除 Tela 默认 LoRA）"}</Typography.Text>
                <Typography.Text>原模型：{preview.preset.sourceCheckpoints?.join("、") || "未识别"}</Typography.Text>
                {preview.enabled ? <Select
                    aria-label="Tela 视频模型"
                    showSearch
                    placeholder="请选择已安装的 Tela 视频模型"
                    style={{ width: "100%" }}
                    value={checkpoint}
                    onChange={setCheckpoint}
                    options={[...new Set([...preview.checkpoints, ...(checkpoint ? [checkpoint] : [])])].map(id => ({ label: preview.checkpoints.includes(id) ? id : id + "（原绑定，未核验）", value: id }))}
                    notFoundContent="没有可用视频模型"
                /> : null}
                <Descriptions size="small" column={1} items={[
                    { key: "title", label: "新工作流", children: preview.preset.title },
                    { key: "id", label: "模型 ID", children: <Typography.Text copyable>{preview.preset.id}</Typography.Text> },
                    ...Object.entries(preview.preset.defaults).map(([key, value]) =>
                        ({ key, label: LABELS[key as keyof TelaPresetDefaults], children: String(value) })),
                ]} />
                {!Object.keys(preview.preset.defaults).length ? <Typography.Text type="secondary">未找到可迁移的默认参数，将使用 Tela 默认值。</Typography.Text> : null}
                <ul style={{ margin: 0, paddingInlineStart: 20 }}>
                    {preview.warnings.map(warning => <li key={warning}>{warning}</li>)}
                </ul>
            </Space> : null}
        </Modal>
    </>;
}
