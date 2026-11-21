import { Alert, Button, Card, Input, Select, Space, Switch, Typography } from "antd";

import { JsonBlock, PromptBlock } from "../../lib/prompt-display";

type LlmSectionProps = {
    config: any;
    update: (patch: any) => void;
    llmGlobalModel: string;
    setLlmGlobalModel: (value: string) => void;
    llmGlobalEffort: string;
    setLlmGlobalEffort: (value: string) => void;
    llmSavingGlobal: boolean;
    saveGlobalLlm: () => void;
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
        config, update, llmGlobalModel, setLlmGlobalModel, llmGlobalEffort, setLlmGlobalEffort,
        llmSavingGlobal, saveGlobalLlm, llmModels, llmDefault, llmBusy, runLlmFields,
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
            <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message="全局默认（所有工作流的提示词解析共用；思考等级只作用于解析请求，不改文字模型渠道、不影响下游生成）"
                description={
                    <Space size={8} wrap style={{ marginTop: 8 }}>
                        <Select
                            allowClear
                            style={{ width: 240 }}
                            placeholder="默认解析模型"
                            value={llmGlobalModel || undefined}
                            onChange={(value) => setLlmGlobalModel(value ?? "")}
                            options={llmModels.map((item) => ({ value: item.qualifiedId, label: `${item.id}（${item.channel}）` }))}
                        />
                        <Select
                            style={{ width: 180 }}
                            value={llmGlobalEffort}
                            onChange={setLlmGlobalEffort}
                            options={[
                                { value: "", label: "跟随渠道默认" },
                                { value: "off", label: "关闭思考（off）" },
                                { value: "minimal", label: "minimal" },
                                { value: "low", label: "low" },
                                { value: "medium", label: "medium" },
                                { value: "high", label: "high" },
                            ]}
                        />
                        <Button size="small" type="primary" loading={llmSavingGlobal} onClick={saveGlobalLlm}>保存全局设置</Button>
                    </Space>
                }
            />
            <Space direction="vertical" size={8} style={{ width: "100%" }}>
                <Space size={12} wrap>
                    <Space size={4}>
                        <Typography.Text type="secondary">模型</Typography.Text>
                        <Select
                            allowClear
                            style={{ width: 260 }}
                            placeholder={llmDefault ? `跟随全局默认（${llmDefault}）` : "先接入文字模型"}
                            value={config.llm?.model}
                            onChange={(model) => update({ llm: { ...(config.llm ?? { enabled: false }), enabled: Boolean(config.llm?.enabled), model: model ?? undefined } })}
                            options={llmModels.map((item) => ({ value: item.qualifiedId, label: `${item.id}（${item.channel}）` }))}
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
                    <Button size="small" loading={llmBusy === "fields"} onClick={runLlmFields}>LLM 分析字段</Button>
                </Space>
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
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>只跑解析，不执行工作流</Typography.Text>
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
