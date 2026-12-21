import { useCallback, useState } from "react";
import { Alert, App as AntApp, Button, Drawer, Empty, Progress, Select, Spin, Tabs, Tag, Typography } from "antd";
import { LinkOutlined, ReloadOutlined } from "@ant-design/icons";
import { useSearchParams } from "react-router-dom";
import { api, type RunDetail } from "../api";
import { formatDuration } from "../lib/format-duration";
import { formatLocalTime } from "../lib/local-time";
import { runName, runStatusColor, runStatusLabel } from "../lib/run-history";
import { diagnosticText, resolveRunLog, runAdvice } from "../lib/run-diagnostics";
import { runDetailPath } from "../lib/task-views";
import { useRunResource } from "../hooks/use-run-resource";
import { DiagnosticDisclosure, ExecutionTimeline } from "./RunDiagnostics";
import { RunLogPanel } from "./RunLogPanel";
import { OutputPreview } from "./RunMediaPreview";
import { PromptBlock } from "../lib/prompt-display";
import "./run-detail.css";

const pending = (detail: RunDetail) => ["queued", "running", "awaiting_confirmation"].includes(detail.status);

export function RunDetailDrawer({ id, close, auto, revision }: { id: string | null; close: () => void; auto: boolean; revision: number }) {
    const [reload, setReload] = useState(0);
    const fetchDetail = useCallback((signal: AbortSignal) => api.runDetail(id!, signal), [id]);
    const resource = useRunResource(fetchDetail, { enabled: Boolean(id), auto, shouldPoll: pending, revision: revision + reload });
    return (
        <Drawer open={Boolean(id)} size="min(760px, 100vw)" onClose={close} title="任务详情" destroyOnHidden>
            {resource.error && <Alert type="error" showIcon message={resource.data ? "更新失败，以下是上次读取的详情" : "读取任务详情失败"}
                description={diagnosticText(resource.error)} action={<Button size="small" icon={<ReloadOutlined />} onClick={() => setReload(n => n + 1)}>重试</Button>} />}
            {resource.data ? <RunDetailBody key={resource.data.id} detail={resource.data} /> :
                resource.loading ? <div className="run-loading" role="status" aria-label="正在读取任务详情"><Spin /></div> : null}
        </Drawer>
    );
}

function RunDetailBody({ detail }: { detail: RunDetail }) {
    const { message } = AntApp.useApp();
    const [manualLink, setManualLink] = useState("");
    const [params, setParams] = useSearchParams();
    const { log, missing } = resolveRunLog(detail.logs, params.get("log"));
    const [tab, setTab] = useState(() => params.get("log") || !detail.outputs.length || detail.status !== "succeeded" ? "logs" : "outputs");
    const events = detail.task?.events ?? [];
    const id = detail.taskId || detail.runtimeTaskId;
    const failure = detail.status === "failed";
    const errorText = detail.error ? diagnosticText(detail.error) : null;
    const advice = runAdvice(detail.status, detail.error);
    const changeLog = (value: string) => {
        setManualLink("");
        setParams(old => { const next = new URLSearchParams(old); next.set("log", value); return next; }, { replace: true });
    };
    const copyLink = async () => {
        // Only include navigation IDs; never carry across a token or unrelated search parameters.
        const url = new URL(runDetailPath(detail.id), window.location.origin);
        if (tab === "logs" && log && detail.logs.length > 1) url.searchParams.set("log", log.id);
        try { await navigator.clipboard.writeText(url.href); setManualLink(""); message.success("详情链接已复制"); }
        catch { setManualLink(url.href); }
    };

    return <div className="run-detail">
        <header className="run-detail-head">
            <div className="run-detail-title"><Tag color={runStatusColor(detail.status)}>{runStatusLabel(detail.status)}</Tag>
                <Typography.Title level={4}>{runName(detail)}</Typography.Title>
                <Button size="small" type="text" icon={<LinkOutlined />} onClick={copyLink}>复制链接</Button></div>
            {manualLink && <label className="run-manual-link">请手动复制详情链接<input value={manualLink} readOnly onFocus={e => e.target.select()} /></label>}
            <dl className="run-facts">
                {detail.platform && <><dt>平台</dt><dd>{detail.platform}</dd></>}
                {detail.workflow && detail.workflow !== runName(detail) && <><dt>工作流</dt><dd>{detail.workflow}</dd></>}
                <dt>提交时间</dt><dd>{formatLocalTime(detail.createdAt)}</dd>
                <dt>耗时</dt><dd>{formatDuration(detail.durationMs)}</dd>
                {id && <><dt>任务 ID</dt><dd><Typography.Text copyable>{id}</Typography.Text></dd></>}
                {!id && <><dt>来源</dt><dd>历史生成日志</dd></>}
            </dl>
            {detail.progress != null && ["running", "queued"].includes(detail.status) &&
                <Progress aria-label="执行进度" percent={Math.min(100, Math.max(0, Math.round(detail.progress * 100)))} />}
        </header>
        {(failure || errorText || advice) && <Alert type={failure ? "error" : "warning"} showIcon
            message={failure ? "任务失败" : detail.status === "awaiting_confirmation" ? "等待确认" : "执行提示"}
            description={<div>{errorText ? <Typography.Paragraph copyable className="run-error-text">{errorText}</Typography.Paragraph>
                : failure && "没有记录具体错误。可在执行事件或生成日志中核对。"}
                {advice && <div className="run-advice">{advice}</div>}</div>} />}
        {detail.task?.preview?.dataUrl && <figure className="run-live-preview">
            <figcaption>实时预览{detail.task.preview.step != null && detail.task.preview.total != null ? ` · ${detail.task.preview.step}/${detail.task.preview.total}` : ""}</figcaption>
            <img alt="执行中的预览帧" src={detail.task.preview.dataUrl} />
        </figure>}
        {detail.task?.longVideoRecovery && <DiagnosticDisclosure title="长视频接续信息" value={detail.task.longVideoRecovery} />}
        <Tabs activeKey={tab} onChange={key => { setTab(key); setManualLink(""); }} className="run-detail-tabs" items={[
            { key: "logs", label: `生成日志（${detail.logs.length}）`, children: <>
                {missing && <Alert type="warning" showIcon message={log ? "链接指定的日志已不存在，以下显示最近一条。" : "链接指定的日志已不存在。"} />}
                {detail.logs.length > 1 && <label className="run-log-picker">查看日志<Select aria-label="选择生成日志" value={log?.id} onChange={changeLog}
                    options={detail.logs.map((item, i) => ({ value: item.id, label: `${i === 0 ? "最近 · " : ""}${formatLocalTime(item.createdAt)} · ${runStatusLabel(item.status)} · ${item.id}` }))} /></label>}
                {log ? <RunLogPanel key={log.id} opened={log} taskError={detail.error} linkedOutputs={detail.logs.length > 1 ? detail.outputs : undefined} /> :
                    <>{detail.prompt && <PromptBlock text={detail.prompt} label="任务提示词" />}<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无生成日志" /></>}
            </> },
            { key: "outputs", label: `产物（${detail.outputs.length}）`, children: detail.outputs.length ? <ul className="run-output-list drawer-outputs">
                {detail.outputs.map((output, index) => <li key={output.storageKey || output.url}><OutputPreview output={output} index={index} className="drawer-output" />
                    <span>{output.name || `产物 ${index + 1}`}</span></li>)}</ul> :
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={pending(detail) ? "执行尚未结束，暂无产物" : "此次执行未记录产物"} /> },
            { key: "events", label: `执行事件（${events.length}）`, children: <ExecutionTimeline events={events} /> },
        ]} />
    </div>;
}
