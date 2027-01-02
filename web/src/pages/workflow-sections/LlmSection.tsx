import { Alert, Button, Card, Input, InputNumber, Select, Space, Switch, Typography } from "antd";

import { Link } from "react-router-dom";

import { JsonBlock, PromptBlock } from "../../lib/prompt-display";
import { textModelOptions } from "../../lib/text-model-options";

type LlmSectionProps = {
    config: any;
    update: (patch: any) => void;
    llmModels: Array<{ id: string; qualifiedId: string; channel: string }>;
    llmDefault: string;
    llmBusy: string;
    runLlmFields: () => void;
    llmProbe: string;
    setLlmProbe: (value: string) => void;
    runLlmPreview: () => void;
    llmPreview: { prompt: string; params: Record<string, unknown>; notes: string; ms: number; error?: string } | null;
};

export function LlmSection(props: LlmSectionProps) {
    const {
        config, update, llmModels, llmDefault, llmBusy, runLlmFields,
        llmProbe, setLlmProbe, runLlmPreview, llmPreview,
    } = props;

    return (
        <Card title={
            <Space size={8}>
                <span>LLM 前置解析</span>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    开启后先让文字模型把输入编译成「优化提示词 + 字段值」再执行
                </Typography.Text>
            </Space>
        } extra={
            <Switch
                checked={Boolean(config.llm?.enabled)}
                onChange={(enabled) => update({
                    llm: { ...(config.llm ?? {}), enabled, ...(config.llm?.model ? { model: config.llm.model } : {}) },
                })}
            />
        } size="small">
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Space size={12} wrap>
                    <Space size={4}>
                        <Typography.Text type="secondary">模型</Typography.Text>
                        <Select
                            aria-label="文字模型"
                            showSearch
                            optionFilterProp="label"
                            style={{ width: 260 }}
                            value={config.llm?.model || ""}
                            onChange={(model) => update({ llm: { ...(config.llm ?? { enabled: false }), enabled: Boolean(config.llm?.enabled), model: model || undefined } })}
                            options={textModelOptions(llmModels, llmDefault, config.llm?.model)}
                        />
                    </Space>
                    <Space size={4}>
                        <Typography.Text type="secondary">思考等级</Typography.Text>
                        <Select
                            style={{ width: 150 }}
                            placeholder="跟随全局"
                            allowClear
                            value={config.llm?.reasoningEffort || undefined}
                            onChange={(value) => update({ llm: { ...(config.llm ?? { enabled: false }), enabled: Boolean(config.llm?.enabled), reasoningEffort: value ?? undefined } })}
                            options={[
                                { value: "off", label: "关闭（off）" },
                                { value: "minimal", label: "minimal" },
                                { value: "low", label: "low" },
                                { value: "medium", label: "medium" },
                                { value: "high", label: "high" },
                            ]}
                        />
                    </Space>
                    <Space size={4}>
                        <Typography.Text type="secondary">提示词格式</Typography.Text>
                        <Select aria-label="提示词格式" allowClear style={{ width: 245 }} placeholder="普通自然语言"
                            value={config.llm?.promptFormat}
                            onChange={promptFormat => update({ llm: { ...(config.llm ?? { enabled: false }), promptFormat } })}
                            options={[
                                ...["ref2va","t2va","i2va","fl2va","l2va"].map(value => ({ value, label: "H3 " + value })),
                                { value: "magi2-t2v", label: "MAGI-2 · 文生视频（本地）" },
                                { value: "magi2-i2v", label: "MAGI-2 · 图生视频（本地）" },
                                { value: "magi2-r2v", label: "MAGI-2 · 多参考（本地 ref_N）" },
                                { value: "magi2-guide", label: "MAGI-2 · 官方在线指南" },
                            ]} />
                    </Space>
                    <Space size={4}>
                        <Typography.Text type="secondary">输出 Token</Typography.Text>
                        <InputNumber min={1} max={32768} precision={0} placeholder={config.llm?.promptFormat?.startsWith("magi2-") ? "8192" : "2400"}
                            value={config.llm?.maxOutputTokens} onChange={maxOutputTokens => update({ llm: { ...(config.llm ?? { enabled: false }), maxOutputTokens: maxOutputTokens ?? undefined } })} />
                    </Space>
                    <Space size={4}>
                        <Typography.Text type="secondary">超时（秒）</Typography.Text>
                        <InputNumber min={1} max={600} precision={0} value={config.llm?.timeoutMs ? config.llm.timeoutMs / 1000 : undefined}
                            placeholder={config.llm?.promptFormat?.startsWith("magi2-") ? "至少120" : "全局默认"} onChange={seconds => update({ llm: { ...(config.llm ?? { enabled: false }), timeoutMs: seconds == null ? undefined : seconds * 1000 } })} />
                    </Space>
                    <Button size="small" loading={llmBusy === "fields"} onClick={runLlmFields}>LLM 分析字段</Button>
                </Space>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    此处只覆盖当前工作流。留空则跟随 <Link to="/settings#text-model-defaults">全局文字模型设置</Link>。
                </Typography.Text>
                <Space direction="vertical" size={4} style={{ width: "100%" }}>
                    <Typography.Text type="secondary">
                        额外指令（引擎硬截 500 字，超出部分会被静默丢弃；右下角看字数）
                    </Typography.Text>
                    <Input.TextArea
                        style={{ width: "100%" }}
                        autoSize={{ minRows: 5, maxRows: 16 }}
                        showCount={{ formatter: ({ count }) => `${count} / 500` }}
                        placeholder="例如：必须保留服装颜色，风格偏写实"
                        value={config.llm?.instructions ?? ""}
                        onChange={(event) => update({ llm: { ...(config.llm ?? { enabled: false }), enabled: Boolean(config.llm?.enabled), instructions: event.target.value } })}
                    />
                </Space>
                <Space size={8} wrap>
                    <Input.TextArea
                        style={{ width: 460, minWidth: 320 }}
                        autoSize={{ minRows: 2, maxRows: 8 }}
                        placeholder="试跑：写一句用户会怎么说话（可换行贴长提示词）"
                        value={llmProbe}
                        onChange={(event) => setLlmProbe(event.target.value)}
                    />
                    <Button size="small" loading={llmBusy === "preview"} onClick={runLlmPreview}>试跑解析</Button>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>保存配置后试跑，只解析，不执行工作流</Typography.Text>
                </Space>
                {llmPreview ? (
                    <Alert
                        type={llmPreview.error ? "warning" : "success"}
                        showIcon
                        message={llmPreview.error ? `降级：${llmPreview.error}` : `优化后（${llmPreview.ms}ms）`}
                        description={
                            <Space direction="vertical" size={6} style={{ width: "100%" }}>
                                <PromptBlock text={llmPreview.prompt} label="优化后提示词" maxHeight={180} />
                                {Object.keys(llmPreview.params).length ? (
                                    <JsonBlock value={llmPreview.params} label="解析写入的参数（字段显示名）" maxHeight={160} />
                                ) : null}
                                {llmPreview.notes ? <Typography.Text type="secondary" style={{ fontSize: 11 }}>{llmPreview.notes}</Typography.Text> : null}
                            </Space>
                        }
                    />
                ) : null}
            </Space>
        </Card>
    );
}
