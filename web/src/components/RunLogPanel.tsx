import { Alert, Space, Tag, Typography } from "antd";
import { DiagnosticDisclosure } from "./RunDiagnostics";
import { diagnosticText } from "../lib/run-diagnostics";
import type { GenerationLog, RunOutput } from "../api";
import { formatLocalTime } from "../lib/local-time";
import { PromptBlock } from "../lib/prompt-display";
import { formatDuration } from "../lib/format-duration";
import { outputsForLog, runStatusColor, runStatusLabel } from "../lib/run-history";
import { InputRefPreview } from "./RunMediaPreview";
import { RunOutputs } from "./RunOutputs";

/** 标准参数 key → 中文名，与后端 log-stats.PARAM_LABELS 一致（单一协议，前端只负责显示）。 */
const STANDARD_LABEL: Record<string, string> = {
    size: "尺寸", seed: "随机种子", steps: "步数", cfg: "CFG", guidance: "引导强度",
    fps: "帧率", frames: "帧数", seconds: "时长", speed: "语速", quality: "质量",
    style: "风格", language: "语言", voice: "音色",
};

export function RunLogPanel({ opened, taskError, linkedOutputs }: { opened: GenerationLog; taskError: string | null; linkedOutputs: RunOutput[] }) {
    const outputs = outputsForLog(opened.outputs, linkedOutputs, window.location.origin);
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

    return (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Space wrap size={6}>
                <Typography.Text type="secondary">日志快照</Typography.Text><Tag color={runStatusColor(opened.status)}>{runStatusLabel(opened.status)}</Tag>
                <Typography.Text type="secondary">{formatLocalTime(opened.createdAt)}</Typography.Text>
                {opened.durationMs != null && <Typography.Text type="secondary">耗时 {formatDuration(opened.durationMs)}</Typography.Text>}
            </Space>
            <Space wrap size={6}>
                <Typography.Text type="secondary">日志 ID</Typography.Text><Typography.Text copyable>{opened.id}</Typography.Text>
                {opened.platform && <Tag bordered={false}>{opened.platform}</Tag>}
                {opened.model && <Tag>{opened.model}</Tag>}
                {opened.workflow && opened.workflow !== opened.model && <Tag>{opened.workflow}</Tag>}
            </Space>
            {opened.error && opened.error !== taskError && <Alert type="error" showIcon message="这条日志记录的错误"
                description={<Typography.Paragraph copyable className="run-error-text">{diagnosticText(opened.error)}</Typography.Paragraph>} />}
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
                            本条日志没有记录标准参数。
                        </Typography.Paragraph>
                    );
                    return (
                        <Space wrap size={6} style={{ marginTop: 4 }}>
                            {entries.map(([key, value]) => (
                                <Tag key={key} bordered={false} color={key === "size" || key === "seconds" ? "blue" : undefined}>
                                    {STANDARD_LABEL[key] ?? key}：{diagnosticText(String(value))}
                                </Tag>
                            ))}
                        </Space>
                    );
                })()}
                {opened.params && Object.keys(opened.params).length > 0 &&
                    <DiagnosticDisclosure title="查看完整生成参数" value={opened.params} />}

            </div>
            <section aria-label="日志产物">
                <Typography.Text type="secondary">本条日志的产物（{outputs.length}）</Typography.Text>
                {outputs.length ? <RunOutputs outputs={outputs} label="本条日志的产物" /> :
                    <p className="run-asset-note">本条日志没有可确认归属的产物。{linkedOutputs.length > 0 ? "整个任务的文件可在“产物”页查看。" : ""}</p>}
            </section>

            {(["video", "image", "audio"] as const).map(kind => {
                const items = references.filter(ref => (ref.type === "video" || ref.type === "audio" ? ref.type : "image") === kind);
                if (!items.length) return null;
                const label = { video: "输入视频", image: "输入参考图", audio: "输入音频" }[kind];
                return <section key={kind} aria-label={label}>
                    <Typography.Text type="secondary">{label}（{items.length}）</Typography.Text>
                    <div className="drawer-outputs" style={{ marginTop: 4 }}>
                        {items.map((refItem, index) => (
                            <InputRefPreview key={`${refItem.storageKey || refItem.file || refItem.name || ""}:${index}`} refItem={refItem} index={index} />
                        ))}
                    </div>
                </section>;
            })}

            {omniRoute ? (
                <div>
                    <Typography.Text type="secondary">选路依据（全能模型）</Typography.Text>
                    <Space wrap size={6} style={{ marginTop: 4 }}>
                        {omniRoute.match ? (
                            <Tag color={omniRoute.match === "default" ? "gold" : omniRoute.match === "soft" ? "blue" : "green"}>
                                {omniRoute.match === "default" ? "场景默认" : omniRoute.match === "soft" ? "弱命中" : "字面命中"}
                            </Tag>
                        ) : null}
                        {Array.isArray(omniRoute.matchedTriggers) && omniRoute.matchedTriggers.length ? <Tag bordered={false}>命中：{omniRoute.matchedTriggers.filter(v => typeof v === "string").join("、")}</Tag> : null}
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
                        <DiagnosticDisclosure title="查看写入字段" value={llmReport.parsedParams ?? llmReport.params ?? {}} />
                    </div>
                    {llmReport.error ? <pre className="engine-json engine-json-error">{diagnosticText(String(llmReport.error))}</pre> : null}
                </div>
            ) : null}


        </Space>
    );
}
