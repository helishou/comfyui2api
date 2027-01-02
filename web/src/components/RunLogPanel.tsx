import { confidenceLabels, matchLabels } from "../lib/route-evidence";
import { resolutionRows } from "../lib/run-resolution";
import { useState, type ReactNode } from "react";
import { Alert, App, Button, Segmented, Space, Tag, Typography } from "antd";
import { DiagnosticDisclosure } from "./RunDiagnostics";
import { diagnosticJson, diagnosticText } from "../lib/run-diagnostics";
import type { GenerationLog, RunDetail } from "../api";
import { formatLocalTime } from "../lib/local-time";
import { CopyOutlined } from "@ant-design/icons";
import { prettyPrompt, PromptBlock } from "../lib/prompt-display";
import { formatDuration } from "../lib/format-duration";
import { outputsForLog, runStatusColor, runStatusLabel } from "../lib/run-history";
import { InputRefPreview, RunImageReview } from "./RunMediaPreview";
import { RunOutputs } from "./RunOutputs";
import { parserReport, promptVersions } from "../lib/run-inspector";

/** 标准参数 key → 中文名，与后端 log-stats.PARAM_LABELS 一致（单一协议，前端只负责显示）。 */
const STANDARD_LABEL: Record<string, string> = {
    requested_resolution: "请求分辨率", submitted_resolution: "提交分辨率", recorded_resolution: "记录分辨率", output_resolution: "实际输出", aspect_ratio: "画面比例", first_pass_resolution: "一采估算", megapixels:"像素预算",
    size: "尺寸参数", seed: "随机种子", steps: "步数", cfg: "CFG", guidance: "引导强度",
    model: "视频模型", sampler: "采样器", audio: "声音模式", preview: "生成中预览", knots: "Sigma 序列", fps: "帧率", frames: "帧数", seconds: "时长", speed: "语速", quality: "质量",
    style: "风格", language: "语言", voice: "音色",
};

type References = NonNullable<GenerationLog["references"]>;

export function RunInputLayout({ references, distinguishAnchors = false, emptyMessage, children }: {
    references: References; distinguishAnchors?: boolean; emptyMessage?: string; children?: ReactNode;
}) {
    const isAnchor = (ref: References[number]) => distinguishAnchors && (ref.fieldId === "first-frame" || ref.fieldId === "last-frame");
    const anchors = references.filter(isAnchor);
    return <div className="run-input-layout" data-with-media={references.length > 0 || !!emptyMessage}>
        <div className="run-input-media">
            {(["image", "video", "audio"] as const).map(kind => {
                const items = references.filter(ref => !isAnchor(ref) && (ref.type === "video" || ref.type === "audio" ? ref.type : "image") === kind);
                if (!items.length) return null;
                const label = { video: "输入视频", image: "输入参考图", audio: "输入音频" }[kind];
                return <section key={kind} aria-label={label} className="run-log-section">
                    <h3>{label} <span>{items.length}</span></h3>
                    {kind === "image" ? <RunImageReview items={items} /> : <div className="run-reference-grid">
                        {items.map((refItem, index) => (
                            <InputRefPreview key={`${refItem.storageKey || refItem.file || refItem.name || ""}:${index}`} refItem={refItem} index={index} />
                        ))}
                    </div>}
                </section>;
            })}
            {anchors.length > 0 && <section aria-label="首尾帧" className="run-log-section">
                <h3>首尾帧</h3>
                <div className="run-reference-grid">{anchors.map((refItem, index) =>
                    <InputRefPreview key={refItem.fieldId} refItem={refItem} index={index} />
                )}</div>
            </section>}
            {emptyMessage && <p className="run-asset-note">{emptyMessage}</p>}
        </div>
        {children}
    </div>;
}

export function RunInputSpecs({ metrics, copy, outputCount, openOutputs }: {
    metrics: Array<[string, string]>; copy?: () => void; outputCount: number; openOutputs: () => void;
}) {
    return <aside className="run-specs">
        <div className="run-section-head"><h3>记录参数</h3>
            {copy && <Button size="small" type="text" icon={<CopyOutlined />} aria-label="复制记录参数" title="复制记录参数" onClick={copy} />}
        </div>
        {metrics.length > 0 && <dl className="run-log-summary">
            {metrics.map(([key, value]) => <div key={key}>
                <dt>{STANDARD_LABEL[key] ?? key}</dt>
                <dd>{diagnosticText(value)}{key === "seconds" && /^\d+(?:\.\d+)?$/.test(value) ? " 秒" : ""}</dd>
            </div>)}
        </dl>}
        {outputCount > 0 && <Button type="link" size="small" onClick={openOutputs}>查看任务产物（{outputCount}）</Button>}
    </aside>;
}

export function RunLogPanel({ opened, detail, showOutputs }: { opened: GenerationLog; detail: RunDetail; showOutputs: () => void }) {

    const { message } = App.useApp();
    const [manualParams, setManualParams] = useState<string | null>(null);
    const references = Array.isArray(opened.references) ? opened.references.filter((ref) => ref && typeof ref === "object") : [];
    const order = ["size", "seconds", "fps", "frames", "steps", "seed"];
    const rank = (field: string) => order.includes(field) ? order.indexOf(field) : order.length;
    const scoped = outputsForLog(opened.outputs, detail.outputs, window.location.origin);
    const resolution = resolutionRows(opened.resolution, opened.standard?.size, scoped,
        scoped.some(o=>o.mimeType?.startsWith("video/")) || opened.taskMode === "video");
    const rest = Object.entries(opened.standard ?? {}).filter(([key])=>key!=="size" || !/^\s*(?:\d+\s*[:x×]\s*\d+(?:\s*\([^)]*\))?|\d+(?:\.\d)?[pk])\s*$/i.test(opened.standard?.size ?? "")).filter(([, value]) => value != null && value !== "")
        .sort(([a], [b]) => rank(a) - rank(b));

    const metrics = [...resolution, ...rest] as Array<[string,string]>;
    const canCopy = metrics.length > 0 || Object.keys(opened.params ?? {}).length > 0;
    const copyParams = async () => {
        const snapshot = diagnosticJson({
            logId: opened.id,
            ...(opened.workflow ? { workflow: opened.workflow } : {}),
            ...(opened.model ? { model: opened.model } : {}),
            ...(metrics.length ? { standard: Object.fromEntries(metrics) } : {}),
            ...(opened.resolution && { resolution: opened.resolution }),
            ...(scoped.some(o=>o.width && o.height) && {outputDimensions:scoped.filter(o=>o.width && o.height)
                .map(o=>({storageKey:o.storageKey,width:o.width,height:o.height}))}),
            ...(Object.keys(opened.params ?? {}).length ? { recordedParameters: opened.params } : {}),
        });
        try { await navigator.clipboard.writeText(snapshot); message.success("已复制所选记录的参数"); }
        catch { setManualParams(snapshot); }
    };

    return (
        <div className="run-log">
            {opened.status !== detail.status && <div className="run-log-historical">
                <span>所选日志状态</span><Tag color={runStatusColor(opened.status)}>{runStatusLabel(opened.status)}</Tag>
            </div>}
            {opened.error && opened.error !== detail.error && <Alert type="error" showIcon message="这条日志记录的错误"
                description={<Typography.Paragraph copyable className="run-error-text">{diagnosticText(opened.error)}</Typography.Paragraph>} />}
            <RunInputLayout references={references} emptyMessage={references.length ? undefined : opened.params?.inputRefVersion === 2
                ? "这条日志未记录输入素材。" : "这条日志没有可核对的输入素材记录。"}>
                {canCopy && <RunInputSpecs metrics={metrics.map(([key, value]) => [key, String(value)])}
                    copy={copyParams} outputCount={detail.outputs.length} openOutputs={showOutputs} />}
            </RunInputLayout>
            {!canCopy && detail.outputs.length > 0 &&
                <Button className="run-output-shortcut" type="link" size="small" onClick={showOutputs}>查看任务产物（{detail.outputs.length}）</Button>}
            {manualParams && <label className="run-manual-link">请手动复制记录参数
                <textarea readOnly value={manualParams} rows={6} onFocus={event => event.currentTarget.select()} />
            </label>}
            <RunPromptVersions recorded={opened.prompt} report={parserReport(detail,opened)} />
        </div>
    );
}

export function RunPromptVersions({recorded,report}: {recorded?:string|null;report?:ReturnType<typeof parserReport>}) {
    const [selected,setSelected]=useState<"original"|"parsed">("original");
    const versions=promptVersions(recorded,report);
    if(versions.original===undefined && versions.parsed===undefined && !report)return null;
    const text=selected==="parsed"?versions.parsed:versions.original;
    const selector=<Segmented size="small" aria-label="提示词版本" value={selected}
        options={[{label:versions.originalLabel,value:"original"},{label:"解析后提示词",value:"parsed"}]}
        onChange={value=>setSelected(value as "original"|"parsed")}/>;
    return <section className="run-prompt-versions" aria-label="任务提示词">
        <RunPrompt key={selected} text={text} label="任务提示词" selector={selector}
            empty={selected==="parsed"?"本次记录没有解析后提示词（可能未启用、已跳过或历史未记录）":"原始提示词未记录"}/>
        {selected==="parsed"&&versions.error&&<Alert type="warning" showIcon message="解析失败 · 保留实际记录" description={versions.error}/>}
    </section>;
}

export function RunPrompt({ text, label = "提示词", selector, empty }: { text?: string; label?: string; selector?:ReactNode; empty?:string }) {
    const [expanded, setExpanded] = useState(false);
    const { message } = App.useApp();
    const display = prettyPrompt(text ?? "");
    const formatted = display !== (text ?? "") || /^[\s]*[\[{]/.test(display);
    const long = display.length > 420 || display.split("\n").length > 7;
    const copy = async () => {
        if(text===undefined)return;
        try { await navigator.clipboard.writeText(text); message.success("提示词已复制"); }
        catch { message.error("未能复制，可展开后选择原文"); }
    };
    return <section className="run-prompt" aria-label={label}>
        <div className="run-section-head"><div className="run-prompt-heading"><h3>{label}</h3>{selector}</div>
            <Button type="text" size="small" icon={<CopyOutlined />} aria-label="复制" disabled={text===undefined} onClick={copy}>复制</Button></div>
        {text===undefined?<p className="run-asset-note">{empty}</p>:<div className="run-prompt-text" data-format={formatted ? "code" : "prose"} data-collapsed={long && !expanded}>{display}</div>}
        {long && <Button type="text" size="small" className="run-prompt-toggle" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>{expanded ? "收起提示词" : "展开全文"}</Button>}
    </section>;
}

export function RunLogDiagnostics({ opened, detail }: { opened: GenerationLog; detail: RunDetail }) {
    const outputs = outputsForLog(opened.outputs, detail.outputs, window.location.origin);
    // 前置解析报告与耗时拆分由执行器写进日志 params（老日志没有这两块，自动隐藏）
    const llmReport = (opened?.params?.llm ?? null) as Record<string, unknown> | null;
    const timing = (opened?.params?.timing ?? null) as Record<string, unknown> | null;
    // 全能模型的选路依据：说清这次为什么走到了这个工作流（字面命中/弱命中/场景默认）。
    const omniRoute = (opened?.params?.omni ?? null) as {
        workflow?: string;
        matchedTriggers?: string[];
        reason?: string;
        match?: keyof typeof matchLabels;
        confidence?: keyof typeof confidenceLabels;
        candidates?: number;
        untrigged?: number;
        excludedByImages?: number;
        ms?: number;
        model?: string;
    } | null;

    return <details className="run-disclosure run-log-technical">
        <summary>所选日志的诊断与原始数据</summary>
                <dl className="run-facts">
                    <dt>日志 ID</dt><dd><Typography.Text copyable>{opened.id}</Typography.Text></dd>
                    <dt>记录时间</dt><dd>{formatLocalTime(opened.createdAt)}</dd>
                    {opened.durationMs != null && <><dt>耗时</dt><dd>{formatDuration(opened.durationMs)}</dd></>}
                    {opened.platform && <><dt>平台</dt><dd>{opened.platform}</dd></>}
                    {opened.model && <><dt>模型</dt><dd>{opened.model}</dd></>}
                    {opened.workflow && opened.workflow !== opened.model && <><dt>工作流</dt><dd>{opened.workflow}</dd></>}
                </dl>
                {opened.params && Object.keys(opened.params).length > 0 &&
                    <DiagnosticDisclosure title="查看完整生成参数" value={opened.params} />}
                {outputs.length > 0 && <section aria-label="本条日志的产物">
                    <h3>本条日志的产物 <span>{outputs.length}</span></h3>
                    <RunOutputs outputs={outputs} label="本条日志的产物" />
                </section>}
                {omniRoute ? (
                    <div>
                        <Typography.Text type="secondary">选路依据（全能模型）</Typography.Text>
                        <Space wrap size={6} style={{ marginTop: 4 }}>
                            {omniRoute.match ? (
                                <Tag color={omniRoute.match === "default" ? "gold" : omniRoute.match === "soft" ? "blue" : "green"}>
                                    {matchLabels[omniRoute.match] || "未记录"}
                                </Tag>
                            ) : null}
                            {omniRoute.confidence ? <Tag bordered={false}>置信度 {confidenceLabels[omniRoute.confidence]}</Tag> : null}
                            {Array.isArray(omniRoute.matchedTriggers) && omniRoute.matchedTriggers.length ? <Tag bordered={false}>命中：{omniRoute.matchedTriggers.filter(v => typeof v === "string").join("、")}</Tag> : null}
                            {typeof omniRoute.candidates === "number" ? <Tag bordered={false}>参与候选 {omniRoute.candidates}</Tag> : null}
                            {omniRoute.untrigged ? <Tag color="orange">{omniRoute.untrigged} 个候选没有触发词</Tag> : null}
                            {omniRoute.excludedByImages ? <Tag bordered={false}>{omniRoute.excludedByImages} 个因图片数不足排除</Tag> : null}
                            {omniRoute.model ? <Tag bordered={false}>{omniRoute.model}</Tag> : null}
                            {omniRoute.ms != null && <Tag bordered={false}>{formatDuration(omniRoute.ms)}</Tag>}
                        </Space>
                        {omniRoute.reason ? (
                            <Typography.Paragraph type="secondary" style={{ marginTop: 4, marginBottom: 0 }}>
                                {omniRoute.reason}
                            </Typography.Paragraph>
                        ) : null}
                    </div>
                ) : null}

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
    </details>;
}
