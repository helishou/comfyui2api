import { App as AntApp, Button, Space, Tag, Typography } from "antd";
import { CopyOutlined } from "@ant-design/icons";
import type { GenerationLog, RunOutput } from "../api";
import { formatLocalTime } from "../lib/local-time";
import { PromptBlock } from "../lib/prompt-display";
import { formatDuration } from "../lib/format-duration";
import { outputsForLog, runStatusColor, runStatusLabel } from "../lib/run-history";
import { InputRefPreview, OutputPreview } from "./RunMediaPreview";

/** 标准参数 key → 中文名，与后端 log-stats.PARAM_LABELS 一致（单一协议，前端只负责显示）。 */
const STANDARD_LABEL: Record<string, string> = {
    size: "尺寸", seed: "随机种子", steps: "步数", cfg: "CFG", guidance: "引导强度",
    fps: "帧率", frames: "帧数", seconds: "时长", speed: "语速", quality: "质量",
    style: "风格", language: "语言", voice: "音色",
};

/** 参数区只留运行字段：解析报告与耗时已有独立区块，长提示词截断避免整屏重复。 */
function compactParams(params?: Record<string, unknown>) {
    if (!params) return {};
    const out = { ...params } as Record<string, unknown>;
    delete out.llm;
    delete out.timing;
    const fields = out.fields;
    if (fields && typeof fields === "object") {
        out.fields = Object.fromEntries(
            Object.entries(fields as Record<string, unknown>).map(([key, value]) => [
                key,
                typeof value === "string" && value.length > 120 ? `${value.slice(0, 80)}…（见提示词区块）` : value,
            ]),
        );
    }
    return out;
}

export function RunLogPanel({ opened, linkedOutputs }: { opened: GenerationLog; linkedOutputs?: RunOutput[] }) {
    const { message } = AntApp.useApp();
    const outputs = linkedOutputs ? outputsForLog(opened.outputs, linkedOutputs) : [];
    const references = Array.isArray(opened.references) ? opened.references.filter((ref) => ref && typeof ref === "object") : [];
    // 前置解析报告与耗时拆分由执行器写进日志 params（老日志没有这两块，自动隐藏）
    const llmReport = (opened?.params?.llm ?? null) as Record<string, unknown> | null;
    const timing = (opened?.params?.timing ?? null) as Record<string, unknown> | null;
    // 全能模型的选路依据：说清这次为什么走到了这个工作流（字面命中/弱命中/场景默认）。
    const omniRoute = (opened?.params?.omni ?? null) as {
        workflow?: string;
        matchedTriggers?: string[];
        reason?: string;
        match?: "literal" | "soft" | "default";
        candidates?: number;
        untrigged?: number;
        excludedByImages?: number;
        ms?: number;
        model?: string;
    } | null;

    const copyError = async (text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            message.success("错误信息已复制");
        } catch {
            message.error("复制失败，请手动选择文本");
        }
    };

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap size={6}>
                <Tag color={runStatusColor(opened.status)}>{runStatusLabel(opened.status)}</Tag>
                <Tag bordered={false}>{opened.platform}</Tag>
                {opened.model ? <Tag>{opened.model}</Tag> : null}
                {opened.workflow && opened.workflow !== opened.model ? <Tag>{opened.workflow}</Tag> : null}
                <Typography.Text type="secondary">{formatLocalTime(opened.createdAt)}</Typography.Text>
                <Typography.Text type="secondary">耗时 {formatDuration(opened.durationMs)}</Typography.Text>
            </Space>

            {outputs.length > 0 ? (
                <div className="drawer-outputs">
                    {outputs.map((output, index) => (
                        <OutputPreview key={index} output={output} index={index} className="drawer-output" />
                    ))}
                </div>
            ) : null}

            {references.length ? (
                <div>
                    <Typography.Text type="secondary">输入参考图（本地原件，文件已清理则标「丢失」）</Typography.Text>
                    <div className="drawer-outputs" style={{ marginTop: 4 }}>
                        {references.map((refItem, index) => (
                            <InputRefPreview key={index} refItem={refItem} index={index} />
                        ))}
                    </div>
                </div>
            ) : null}

            {omniRoute ? (
                <div>
                    <Typography.Text type="secondary">选路依据（全能模型）</Typography.Text>
                    <Space wrap size={6} style={{ marginTop: 4 }}>
                        {omniRoute.match ? (
                            <Tag color={omniRoute.match === "default" ? "gold" : omniRoute.match === "soft" ? "blue" : "green"}>
                                {omniRoute.match === "default" ? "场景默认" : omniRoute.match === "soft" ? "弱命中" : "字面命中"}
                            </Tag>
                        ) : null}
                        {omniRoute.matchedTriggers?.length ? <Tag bordered={false}>命中：{omniRoute.matchedTriggers.join("、")}</Tag> : null}
                        {typeof omniRoute.candidates === "number" ? <Tag bordered={false}>参与候选 {omniRoute.candidates}</Tag> : null}
                        {omniRoute.untrigged ? <Tag color="orange">{omniRoute.untrigged} 个候选没有触发词</Tag> : null}
                        {omniRoute.excludedByImages ? <Tag bordered={false}>{omniRoute.excludedByImages} 个因图片数不足排除</Tag> : null}
                        {omniRoute.model ? <Tag bordered={false}>{omniRoute.model}</Tag> : null}
                        <Tag bordered={false}>{formatDuration(Number(omniRoute.ms ?? 0))}</Tag>
                    </Space>
                    {omniRoute.reason ? (
                        <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 0 }}>
                            {omniRoute.reason}
                        </Typography.Paragraph>
                    ) : null}
                </div>
            ) : null}

            {opened.prompt ? <PromptBlock text={opened.prompt} label="提示词" /> : null}

            {timing ? (
                <div>
                    <Typography.Text type="secondary">耗时明细</Typography.Text>
                    <Space wrap size={12} style={{ marginTop: 4 }}>
                        <Tag bordered={false}>前置解析 {formatDuration(Number(timing.llmMs ?? 0))}</Tag>
                        <Tag bordered={false}>跑图 {formatDuration(Number(timing.generationMs ?? 0))}</Tag>
                        <Tag color="blue">合计 {formatDuration(Number(timing.totalMs ?? 0))}</Tag>
                    </Space>
                </div>
            ) : null}

            {llmReport ? (
                <div>
                    <Typography.Text type="secondary">前置 LLM 解析</Typography.Text>
                    <Space wrap size={6} style={{ marginTop: 4 }}>
                        {llmReport.model ? <Tag>{String(llmReport.model)}</Tag> : null}
                        <Tag bordered={false}>{formatDuration(Number(llmReport.ms ?? 0))}</Tag>
                        {llmReport.cached ? <Tag color="green">缓存</Tag> : null}
                        {llmReport.error ? <Tag color="red">解析失败</Tag> : null}
                    </Space>
                    {typeof llmReport.notes === "string" && llmReport.notes ? (
                        <Typography.Paragraph type="secondary" style={{ marginBottom: 4 }}>
                            {String(llmReport.notes)}
                        </Typography.Paragraph>
                    ) : null}
                    {typeof llmReport.promptBefore === "string" ? (
                        <div style={{ marginTop: 6 }}>
                            <Typography.Text type="secondary">解析前提示词</Typography.Text>
                            <Typography.Paragraph copyable style={{ marginBottom: 0, whiteSpace: "pre-wrap" }}>
                                {String(llmReport.promptBefore)}
                            </Typography.Paragraph>
                        </div>
                    ) : null}
                    {typeof llmReport.promptAfter === "string" ? (
                        <div style={{ marginTop: 6 }}>
                            <PromptBlock text={String(llmReport.promptAfter)} label="解析后提示词" />
                        </div>
                    ) : null}
                    <div style={{ marginTop: 6 }}>
                        <Typography.Text type="secondary">解析写入的参数</Typography.Text>
                        <pre className="engine-json">{JSON.stringify(llmReport.parsedParams ?? llmReport.params ?? {}, null, 2)}</pre>
                    </div>
                    {llmReport.error ? <pre className="engine-json engine-json-error">{String(llmReport.error)}</pre> : null}
                </div>
            ) : null}

            {opened.error ? (
                <div>
                    <Space size={6}>
                        <Typography.Text type="danger">错误</Typography.Text>
                        <Button size="small" type="link" icon={<CopyOutlined />} onClick={() => copyError(opened.error!)}>
                            复制
                        </Button>
                    </Space>
                    <pre className="engine-json engine-json-error">{opened.error}</pre>
                </div>
            ) : null}

            <div>
                <Typography.Text type="secondary">关键参数</Typography.Text>
                {(() => {
                    const standard = opened.standard ?? {};
                    const entries = Object.entries(standard)
                        .filter(([, value]) => value !== undefined && value !== "")
                        // 尺寸/时长/帧数等视觉参数排前，其余按协议顺序
                        .sort(([a], [b]) => {
                            const rank = (k: string) => ["size", "seconds", "fps", "frames", "steps", "seed"].indexOf(k);
                            return (rank(a) < 0 ? 99 : rank(a)) - (rank(b) < 0 ? 99 : rank(b));
                        });
                    if (!entries.length) return (
                        <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 0 }}>
                            该工作流未暴露标准参数（尺寸/时长等写入了生成字段，见下方原始参数）
                        </Typography.Paragraph>
                    );
                    return (
                        <Space wrap size={6} style={{ marginTop: 4 }}>
                            {entries.map(([key, value]) => (
                                <Tag key={key} bordered={false} color={key === "size" || key === "seconds" ? "blue" : undefined}>
                                    {STANDARD_LABEL[key] ?? key}：{value}
                                </Tag>
                            ))}
                        </Space>
                    );
                })()}
                <details style={{ marginTop: 6 }}>
                    <summary style={{ cursor: "pointer" }}>原始参数（含生成字段）</summary>
                    <pre className="engine-json" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 220, overflow: "auto" }}>
                        {JSON.stringify(compactParams(opened.params), null, 2)}
                    </pre>
                    {(llmReport || timing) ? (
                        <pre className="engine-json" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 260, overflow: "auto" }}>
                            {JSON.stringify(opened.params ?? {}, null, 2)}
                        </pre>
                    ) : null}
                </details>
            </div>
        </Space>
    );
}
