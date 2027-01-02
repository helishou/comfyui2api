import { useEffect, useState, type ReactNode } from "react";
import { Alert, Button, Descriptions, Divider, Modal, Space, Tag, Tooltip, Typography, type DescriptionsProps } from "antd";
import { DeleteOutlined } from "@ant-design/icons";
import { api, type TelaPreset } from "../../api";

type Catalog = Awaited<ReturnType<typeof api.telaCheckpoints>>;
type ComfyFile = { name: string; path: string };
const keyOf = (value: string) => value.normalize("NFC").toLowerCase();

function telaNames(catalog: Catalog | null, kind: "model" | "lora"): string[] {
    const tela = catalog?.sources?.tela;
    if (tela) return kind === "model" ? tela.data : tela.loras;
    return kind === "model" ? (catalog?.data ?? []) : (catalog?.loras ?? []);
}
function comfyFiles(catalog: Catalog | null, kind: "model" | "lora"): ComfyFile[] {
    return (kind === "model" ? catalog?.sources?.comfyui.models : catalog?.sources?.comfyui.loras) ?? [];
}
function fileOrigin(file: string, catalog: Catalog | null, kind: "model" | "lora"): ReactNode {
    if (!file) return null;
    const name = keyOf(file);
    if (telaNames(catalog, kind).some(id => keyOf(id) === name)) return <Tag color="purple" style={{ marginInlineEnd: 0 }}>Tela</Tag>;
    const comfy = comfyFiles(catalog, kind).find(row => keyOf(row.name) === name);
    if (comfy) return <Tooltip title={`ComfyUI: ${comfy.path}`}><Tag color="blue" style={{ marginInlineEnd: 0 }}>ComfyUI</Tag></Tooltip>;
    if (!catalog || catalog.stale) return <Tag style={{ marginInlineEnd: 0 }}>未核验</Tag>;
    return <Tag color="default" style={{ marginInlineEnd: 0 }}>目录未收录</Tag>;
}
const copyText = (text: string, maxWidth = 460) => (
    <Typography.Text copyable ellipsis={{ tooltip: text }} style={{ maxWidth }}>
        {text}
    </Typography.Text>
);
const stamp = (value?: string) => value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";

export function TelaPresetDetailModal({ open, preset, sourceLink, availability, availabilityHint, runCount,
    onClose, onEdit, onTry, onDelete }: {
    open: boolean;
    preset: TelaPreset | null;
    sourceLink: ReactNode;
    availability?: string;
    availabilityHint?: string;
    runCount: number;
    onClose: () => void;
    onEdit: () => void;
    onTry: () => void;
    onDelete: () => void;
}) {
    const [catalog, setCatalog] = useState<Catalog | null>(null);
    useEffect(() => {
        if (!open || !preset) return;
        const controller = new AbortController();
        let active = true;
        setCatalog(null);
        void api.telaCheckpoints(controller.signal, preset?.family).then(next => {
            if (active && !controller.signal.aborted) setCatalog(next);
        }).catch(() => {
            if (active && !controller.signal.aborted) setCatalog({ data: [], loras: [], samplers: [], enabled: false, stale: true });
        });
        return () => { active = false; controller.abort(); };
    }, [open, preset?.id]);

    if (!preset) return null;
    const d = preset.defaults ?? {};
    const paramItems: DescriptionsProps["items"] = [];
    const add = (key: string, label: string, value: ReactNode) => {
        if (value !== undefined && value !== null && value !== "") paramItems.push({ key, label, children: value });
    };
    add("size", "尺寸", d.size);
    add("duration", d.frames !== undefined ? "帧数" : "时长",
        d.frames !== undefined ? `${d.frames} 帧` : d.seconds !== undefined ? `${d.seconds} 秒` : undefined);
    add("seed", "种子", d.seed);
    add("fps", "帧率", preset.family === "magi2" ? (d.fps ?? 12.5) + " fps" : "24 fps");
    add("negative_prompt", "负面提示词", d.negative_prompt ? copyText(String(d.negative_prompt)) : undefined);
    add("sampling", d.knots !== undefined ? "Sigma 序列" : "采样步数",
        d.knots !== undefined
            ? <Typography.Text copyable ellipsis={{ tooltip: String(d.knots) }} style={{ maxWidth: 260 }}>{String(d.knots)}</Typography.Text>
            : d.steps);
    add("cfg", "CFG", d.cfg);
    add("audio", "音频", d.audio === "generate" ? "生成音频" : d.audio === "none" ? "无音频" : undefined);
    add("sampler", "采样器", d.sampler);
    add("ref_image_size", "参考图尺寸模式", d.ref_image_size ?? "沿用 Tela 默认（match）");
    add("llm", "LLM 前置解析", preset.llm?.enabled ? "开启 · " + (preset.llm.model || "全局默认模型") + " · " + (preset.llm.promptFormat?.startsWith("magi2-") ? preset.llm.promptFormat : preset.family === "magi2" ? "MAGI-2 自动" : preset.llm.promptFormat || "自然语言") : "关闭");
    add("preview", "生成中预览", d.preview === "off" ? "关闭" : d.preview === "on" ? "开启" : d.preview ?? "沿用 Tela 服务配置");

    const overview: DescriptionsProps["items"] = [
        { key: "title", label: "预设名称", span: 2, children: <Typography.Text strong>{preset.title}</Typography.Text> },
        { key: "source", label: "来源", children: sourceLink },
        { key: "sourceFile", label: "源文件名", children: copyText(preset.sourceWorkflow, 360) },
        { key: "id", label: "模型 ID", children: copyText(preset.id, 360) },
        { key: "kind", label: "类型", children: <Space size={6}>
            <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>{preset.copyKey ? "副本" : preset.sourceWorkflow.startsWith("native/tela/") ? "原生" : "原转换"}</Tag>
            <Typography.Text type="secondary">运行 {runCount} 次</Typography.Text>
        </Space> },
        { key: "created", label: "创建时间", children: stamp(preset.createdAt) },
        { key: "updated", label: "最近更新", children: stamp(preset.updatedAt) },
    ];

    const binding: DescriptionsProps["items"] = [
        {
            key: "checkpoint", label: "绑定模型", children: preset.checkpoint ? (
                <Space size={6} wrap>
                    {copyText(preset.checkpoint)}
                    {fileOrigin(preset.checkpoint, catalog, "model")}
                </Space>
            ) : <Typography.Text type="secondary">未绑定</Typography.Text>,
        },
        {
            key: "sourceCheckpoints", label: "原工作流模型", children: (preset.sourceCheckpoints ?? []).length ? (
                <Space direction="vertical" size={2} style={{ width: "100%" }}>
                    {preset.sourceCheckpoints!.map((id, index) => <div key={index}>{copyText(id)}</div>)}
                </Space>
            ) : <Typography.Text type="secondary">—</Typography.Text>,
        },
        {
            key: "frameSlots", label: "首尾帧槽", children: (preset.frameSlots ?? []).length
                ? preset.frameSlots!.map(slot => <Tag key={slot} style={{ marginInlineEnd: 4 }}>{slot === "first_frame" ? "首帧" : "尾帧"}</Tag>)
                : <Typography.Text type="secondary">未设置</Typography.Text>,
        },
    ];

    return <Modal open={open} title="Tela 工作流详情" width={780} onCancel={onClose}
        footer={<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Button danger type="text" icon={<DeleteOutlined />} onClick={onDelete}>删除 Tela 预设</Button>
            <Space wrap>
                <Button onClick={onClose}>关闭</Button>
                <Button onClick={onEdit}>编辑参数</Button>
                {!availability ? <Button type="primary" onClick={onTry}>试用</Button> : null}
            </Space>
        </div>}>
        <Space direction="vertical" size={12} className="workflow-library__detail">
            {availability ? <Alert type="warning" showIcon message={availability} description={availabilityHint} /> : null}
            <Descriptions size="small" column={2} bordered items={overview} />
            <Divider titlePlacement="left" plain style={{ margin: "4px 0" }}>模型与 LoRA</Divider>
            <Descriptions size="small" column={1} bordered items={binding} />
            <div>
                <Space size={6} style={{ marginBottom: 6 }}>
                    <Typography.Text strong>LoRA 栈</Typography.Text>
                    <Typography.Text type="secondary">按应用顺序 · {(preset.loras ?? []).length} 项</Typography.Text>
                </Space>
                {(preset.loras ?? []).length ? (
                    <Space direction="vertical" size={6} style={{ width: "100%" }}>
                        {preset.loras!.map((lora, index) => (
                            <div key={index} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                <Tag style={{ marginInlineEnd: 0 }}>#{index + 1}</Tag>
                                {copyText(lora.file)}
                                {fileOrigin(lora.file, catalog, "lora")}
                                <Typography.Text type="secondary">强度 {lora.strength}{lora.strength === 0 ? " · 已禁用" : ""}</Typography.Text>
                            </div>
                        ))}
                    </Space>
                ) : <Typography.Text type="secondary">无 LoRA（会清除 Tela 启动默认 LoRA）</Typography.Text>}
            </div>
            <Divider titlePlacement="left" plain style={{ margin: "4px 0" }}>默认生成参数</Divider>
            {paramItems.length ? <Descriptions size="small" column={2} bordered items={paramItems} />
                : <Typography.Text type="secondary">未设置覆盖值，生成时使用 Tela 默认参数。</Typography.Text>}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                这里改的是该 Tela 预设的默认值和绑定模型，生成请求未指定对应参数时生效；不会改动原 ComfyUI 工作流。
            </Typography.Text>
        </Space>
    </Modal>;
}
