import { confidenceLabels, matchLabels, routeInputs, scenarioLabels } from "../lib/route-evidence";
import { useCallback, useEffect, useRef, useState } from "react";
import { resolutionRows } from "../lib/run-resolution";
import { executionRouteDestinations } from "../lib/execution-route-location";
import { outputsForLog } from "../lib/run-history";
import { canvasStreamText, continuationText } from "../lib/run-continuation";
import { Alert, App as AntApp, Button, Drawer, Empty, Popconfirm, Progress, Select, Space, Spin, Tabs, Tag, Typography } from "antd";
import { CopyOutlined, LinkOutlined, ReloadOutlined, LeftOutlined, RightOutlined } from "@ant-design/icons";
import { Link, useSearchParams } from "react-router-dom";
import { api, type RunDetail, type RunSummary } from "../api";
import { formatDuration, formatElapsed } from "../lib/format-duration";
import { formatLocalTime } from "../lib/local-time";
import { observedRunStatus, runStatusLabel, runTitle, type TelaPresetName } from "../lib/run-history";
import { diagnosticJson, diagnosticText, contentSource, telaInputNote, runAdvice } from "../lib/run-diagnostics";
import { loraInstruction, parameterText, taskParameterView } from "../lib/task-parameter-view";
import { runDetailPath } from "../lib/task-views";
import { readTaskDetailTab } from "../lib/task-history-location";
import { useRunResource } from "../hooks/use-run-resource";
import { useNow } from "../hooks/use-now";
import { DiagnosticDisclosure, ExecutionTimeline } from "./RunDiagnostics";
import { RunInputLayout, RunInputSpecs, RunLogPanel, RunLogDiagnostics, RunPrompt, RunPromptVersions } from "./RunLogPanel";
import { TelaRunPreview } from "./TelaRunPreview";
import { RunOutputs } from "./RunOutputs";

import { lastProblem, parserReport, runAlertTone } from "../lib/run-inspector";
import "./run-detail.css";

const pending = (detail: RunDetail) => detail.lifecyclePhase === "archiving" || detail.telaObservation === "checking" || ["queued", "running", "awaiting_confirmation"].includes(detail.status);

type LivePreviewFrame = NonNullable<NonNullable<RunDetail["task"]>["preview"]>;

/** 视频预览帧换源时浏览器会清空画面（黑屏＝"消失"）：用上一帧的 canvas 截图盖在上面，新源开始播放后移除。 */
function RunLivePreviewMedia({ preview }: { preview: LivePreviewFrame }) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const [poster, setPoster] = useState<string | null>(null);
    const [ready, setReady] = useState(false);
    const isVideo = /^video\//.test(preview.mime || "");
    useEffect(() => { setReady(false); }, [preview.dataUrl]);
    const capture = () => {
        const v = videoRef.current;
        if (!v || !v.videoWidth) return;
        try {
            const canvas = document.createElement("canvas");
            canvas.width = v.videoWidth;
            canvas.height = v.videoHeight;
            canvas.getContext("2d")?.drawImage(v, 0, 0);
            setPoster(canvas.toDataURL("image/jpeg", 0.8));
        } catch { /* 画不出就黑一下，不阻断播放 */ }
    };
    if (!isVideo) return <img alt="执行中的预览帧" src={preview.dataUrl} />;
    return <div className="run-live-preview-stage">
        <video ref={videoRef} className="run-live-preview-media" src={preview.dataUrl} autoPlay muted loop playsInline controls preload="auto"
            onPlaying={() => { setReady(true); capture(); }} />
        {!ready && poster && <img className="run-live-preview-poster" src={poster} alt="" aria-hidden />}
    </div>;
}

/** 轮询间隙 preview 可能短暂缺位：保留最后一次有效帧，运行中不闪空。 */
function RunLivePreview({ preview }: { preview: LivePreviewFrame | undefined }) {
    const last = useRef<LivePreviewFrame | null>(null);
    if (preview?.dataUrl) last.current = preview;
    const shown = preview?.dataUrl ? preview : last.current;
    if (!shown?.dataUrl) return null;
    return <figure className="run-live-preview">
        <figcaption>实时预览{shown.step != null && shown.total != null ? ` · ${shown.step}/${shown.total}` : ""}</figcaption>
        <RunLivePreviewMedia preview={shown} />
    </figure>;
}

function TaskParameters({ detail, showPrompt }: { detail: RunDetail; showPrompt: boolean }) {
    const { message } = AntApp.useApp();
    const [manual, setManual] = useState<string | null>(null);
    const recorded = detail.taskParameters;
    const copy = async () => {
        const snapshot = diagnosticJson({ taskId: detail.taskId, model: detail.model, workflow: detail.workflow, recordedParameters: recorded, ...(detail.taskResolution && {resolution:detail.taskResolution}),
            ...(detail.task?.media && {outputDimensions:outputsForLog(detail.task.media, detail.outputs, window.location.origin)
                .filter(o=>o.width&&o.height).map(o=>({storageKey:o.storageKey,width:o.width,height:o.height}))}) });
        try { await navigator.clipboard.writeText(snapshot); message.success("已复制任务保存的参数"); }
        catch { setManual(snapshot); }
    };
    const { groups, prompt, promptLabel, negative } = taskParameterView(detail.taskParameters, detail.prompt, detail.logs[0]?.prompt);
    const hasPrompt = showPrompt && typeof prompt === "string";
    const hasValues = groups.length > 0 || hasPrompt || negative !== undefined;
    return <section aria-label="任务参数" className="run-task-params">
        {recorded && Object.keys(recorded).length > 0 && <div className="run-section-head">
            <h3>任务参数</h3><Button size="small" type="text" icon={<CopyOutlined />} onClick={copy}>复制任务参数</Button>
        </div>}
        {manual && <label className="run-manual-link">请手动复制任务参数
            <textarea readOnly value={manual} rows={6} onFocus={event => event.currentTarget.select()} />
        </label>}
        {hasValues && detail.task?.kind === "tela:video" &&
            <p className="run-asset-note">仅显示这次任务保存的记录。未列出的参数没有记录，无法确认服务端实际采用的值。</p>}
        {groups.map(({ title, rows }) => <div className="run-param-group" key={title}>
            <h5>{title}</h5>
            <dl className="run-facts">{rows.map(({ key, label, value }) => <div key={key} className="run-param-pair">
                <dt>{label}</dt><dd>{key === "loras" && Array.isArray(value)
                    ? value.length ? <ol className="run-lora-list" aria-label="LoRA 指令顺序">{value.map((item, index) => {
                        const instruction = loraInstruction(item);
                        return <li key={index}><span>{instruction.name}</span>
                            {instruction.detail && <small>{instruction.detail}</small>}</li>;
                    })}</ol> : "未提交 LoRA 指令"
                    : parameterText(key, value)}</dd>
            </div>)}</dl>
        </div>)}
        {hasPrompt && <RunPrompt text={prompt} label={promptLabel} />}
        {negative !== undefined && <RunPrompt text={negative} label="负面提示词" />}
        {!hasValues && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此任务没有保存生成参数" />}
        {detail.taskParameters && Object.keys(detail.taskParameters).length > 0 &&
            <DiagnosticDisclosure title="查看原始参数记录" value={detail.taskParameters} />}
    </section>;
}

type RunAction = (row:RunSummary, mode:"cancel"|"reclaim")=>Promise<void>;
type DrawerNavigation = {pendingAction?:string|null;onAction?:RunAction;previousId?:string;nextId?:string;navigateRun?:(id:string)=>void};
export function RunDetailDrawer({ id, close, auto, revision, telaPresets, ...nav }: { id: string | null; close: () => void; auto: boolean; revision: number; telaPresets?: Map<string, TelaPresetName> } & DrawerNavigation) {
    const [reload, setReload] = useState(0);
    const fetchDetail = useCallback((signal: AbortSignal) => api.runDetail(id!, signal), [id]);
    const resource = useRunResource(fetchDetail, { enabled: Boolean(id), auto, shouldPoll: pending, revision: revision + reload });
    return (
        <Drawer open={Boolean(id)} size="min(1120px, 100vw)" onClose={close} title="任务详情" className="run-detail-drawer" destroyOnHidden
            extra={<Space size={6}><Button size="small" icon={<LeftOutlined/>} aria-label="上一任务" disabled={!nav.previousId} onClick={()=>nav.previousId&&nav.navigateRun?.(nav.previousId)}/>
                <Button size="small" icon={<RightOutlined/>} aria-label="下一任务" disabled={!nav.nextId} onClick={()=>nav.nextId&&nav.navigateRun?.(nav.nextId)}/>
                <Button size="small" icon={<ReloadOutlined/>} onClick={()=>setReload(n=>n+1)}>刷新</Button></Space>}>
            {resource.error && <Alert type="error" showIcon message={resource.data ? "更新失败，以下是上次读取的详情" : "读取任务详情失败"}
                description={diagnosticText(resource.error)} action={<Button size="small" icon={<ReloadOutlined />} onClick={() => setReload(n => n + 1)}>重试</Button>} />}
            {resource.data ? <RunDetailBody key={resource.data.id} detail={resource.data} telaPresets={telaPresets} auto={auto && Boolean(id)} {...nav} /> :
                resource.loading ? <div className="run-loading" role="status" aria-label="正在读取任务详情"><Spin /></div> : null}
        </Drawer>
    );
}

function RunDetailBody({ detail, telaPresets, auto, pendingAction, onAction }: { detail: RunDetail; auto: boolean; telaPresets?: Map<string, TelaPresetName> } & DrawerNavigation) {
    const { message } = AntApp.useApp();
    const [manualLink, setManualLink] = useState("");
    const [params, setParams] = useSearchParams();
    const { log, missing, tela: isTela } = contentSource(detail, params.get("log"));
    const taskPrompt = detail.taskPrompt ?? (!detail.logs.length ? detail.prompt : null);
    const telaReferences = detail.submittedReferences ?? [];
    const telaParams = detail.taskParameters;
    const wire = detail.requestParameters;
    const telaResolution = resolutionRows(detail.taskResolution,
        typeof (wire ?? telaParams)?.size === "string" ? String((wire ?? telaParams)?.size) : undefined,
        outputsForLog(detail.task?.media, detail.outputs, window.location.origin), true);
    const telaMetrics = [...telaResolution,...(wire
        ? ["seconds", "fps", "frames", "steps", "knots", "cfg", "seed", "sampler", "audio", "model", "preview"]
        : ["seconds", "fps", "frames", "steps", "cfg", "seed", "preview"]).flatMap((key): Array<[string, string]> => {
        const value = (wire ?? telaParams)?.[key];
        return typeof value === "string" || typeof value === "number" || key === "preview" && typeof value === "boolean" ? [[key, parameterText(key, value)]] : [];
    })];
    const wfResolution=detail.taskResolution && !isTela && !log ? resolutionRows(detail.taskResolution,undefined,outputsForLog(detail.task?.media,detail.outputs,window.location.origin), detail.outputs.some(o=>o.mimeType?.startsWith("video/"))) : [];
    const showTaskParameters = detail.taskParameters !== undefined || (!detail.logs.length && !!detail.prompt);
    const parse = parserReport(detail, params.get("log") || log?.params?.llm ? log : undefined);
    const [initialTab] = useState(detail.status==="failed"?"events":"content");
    const requestedTab = readTaskDetailTab(params);
    const tab = requestedTab === "parser" && !parse ? initialTab : requestedTab ?? initialTab;
    const setTab = (value: string) => {
        setManualLink("");
        setParams(old => { const next = new URLSearchParams(old); next.set("detail", value); return next; }, { replace: true });
    };
    const events = detail.task?.events ?? [];
    const id = detail.taskId || detail.runtimeTaskId;
    const live = detail.status === "running" || detail.status === "queued";
    const now = useNow(live);
    const status = observedRunStatus(detail);
    const failure = runAlertTone(detail)==="error";
    const problem = detail.status==="failed" ? lastProblem(events) : undefined;
    const errorText = detail.error ? diagnosticText(detail.error) : problem?.reason ?? null;
    const outputCount=detail.outputs.length;
    const advice = ["archive_failed","archiving"].includes(detail.lifecyclePhase || "") ? "原引擎已生成成片，只恢复原任务的下载或归档，不重新生成。" : detail.lifecyclePhase==="reconciling" || detail.telaObservation ? "先核对原任务，避免重复生成。" : runAdvice(detail.status, errorText);
    const title = runTitle(detail, telaPresets);
    const route = detail.executionRoute;
    const destinations = route ? executionRouteDestinations(route) : undefined;
    const workflowDisplay = title.source || detail.workflow;
    const routeInputText = route ? routeInputs(route, detail) : "";
    const continuationSummary = continuationText(detail.continuation ? {...detail.continuation,...(detail.status==="succeeded"?{}:{saved:undefined})} : undefined);
    const canvasStreamSummary = canvasStreamText(detail.canvasVideoStream);
    const changeLog = (value: string) => {
        setManualLink("");
        setParams(old => { const next = new URLSearchParams(old); if (value === "task") next.delete("log"); else next.set("log", value.slice(4)); return next; }, { replace: true });
    };
    const outputsRef = useRef<HTMLElement | null>(null);
    const showOutputs = () => {
        // 产物已并入「生成内容」顶部：不再切 tab，只确保在那一页并滚到产物区。
        if (tab !== "content") setTab("content");
        requestAnimationFrame(() => outputsRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }));
    };
    const copyLink = async () => {
        // Only include navigation IDs; never carry across a token or unrelated search parameters.
        const url = new URL(runDetailPath(detail.id), window.location.origin);
        url.searchParams.set("detail", tab);
        if (log) url.searchParams.set("log", log.id);
        try { await navigator.clipboard.writeText(url.href); setManualLink(""); message.success("详情链接已复制"); }
        catch { setManualLink(url.href); }
    };

    return <div className="run-detail">
        <header className="run-detail-head">
            <div className="run-detail-title">
                <Typography.Title level={2}>{detail.batchContext ? detail.batchContext.label+" · "+title.name : title.name}</Typography.Title>
                <Tag color={status.color}>{status.label}</Tag>
                <Button size="small" type="text" icon={<LinkOutlined />} aria-label="复制详情链接" title="复制详情链接" onClick={copyLink} />
            </div>
            <div className="run-detail-meta">
                {detail.batchContext&&<Tag color="blue">连续生产 · {detail.batchContext.index}/{detail.batchContext.segmentCount} 段</Tag>}
                {!route && workflowDisplay && workflowDisplay !== title.name && <span title={workflowDisplay}>子流：{workflowDisplay}</span>}
                <span>提交于 {formatLocalTime(detail.createdAt)}</span>
                {live ? <span>耗时 {formatElapsed(now - new Date(detail.createdAt).getTime())}</span>
                    : detail.durationMs != null && <span>耗时 {formatDuration(detail.durationMs)}</span>}
            </div>
            {detail.progress != null && ["running", "queued"].includes(detail.status) &&
                <Progress size="small" aria-label="执行进度" percent={Math.min(100, Math.max(0, Math.round(detail.progress * 100)))} />}
            <div className="run-summary-cards">
                <div><span>引擎 / 平台</span><strong>{route?.engine==="tela"?"Tela":route?.engine==="comfyui"?"ComfyUI":route?.engine==="runninghub"?"RunningHub":detail.platform||"未记录"}</strong></div>
                <div><span>产物</span><strong>{outputCount} 项</strong></div>
                <div><span>提交记录</span><strong>{detail.logs.length} 条</strong></div>
                <div><span>执行事件</span><strong>{events.length} 条</strong></div>
            </div>
            <div className="run-detail-actions">
                {id && <Typography.Text type="secondary" copyable={{text:id}} title={id}>{id}</Typography.Text>}
                {!id && <Typography.Text type="secondary">历史生成日志</Typography.Text>}
                <Space wrap size={6}>
                    {detail.canCancel && onAction && <Popconfirm title="取消这次执行？" okText="取消执行" cancelText="保留" onConfirm={()=>onAction(detail,"cancel")}><Button danger size="small" disabled={!!pendingAction} loading={pendingAction===detail.id}>取消任务</Button></Popconfirm>}
                    {detail.canReclaim && onAction && <Button size="small" type="primary" disabled={!!pendingAction} loading={pendingAction===detail.id} onClick={()=>void onAction(detail,"reclaim")}>{detail.lifecyclePhase==="archive_failed"?"取回原成片":"接回原任务"}</Button>}
                </Space>
            </div>
            {manualLink && <label className="run-manual-link">请手动复制详情链接<input value={manualLink} readOnly onFocus={e => e.target.select()} /></label>}
        </header>
        {(failure || detail.telaObservation || errorText || advice || ["archive_failed","archiving","reconciling"].includes(detail.lifecyclePhase??"")) && <Alert type={failure ? "error" : "warning"} showIcon
            message={detail.lifecyclePhase === "reconciling" ? "原任务结果待核对" : detail.lifecyclePhase === "archiving" ? "引擎已出片，正在恢复归档" : detail.lifecyclePhase === "archive_failed" ? (detail.telaObservation === "checking" ? "引擎已出片，正在恢复归档" : "引擎已出片，归档失败") : detail.telaObservation === "checking" ? "已结束前台等待，后台正在核对原任务" : detail.telaObservation === "archived" ? "远端结果未能核实，已保留原任务记录" : failure ? "任务失败" : detail.status === "awaiting_confirmation" ? "等待确认" : "执行提示"}
            description={<div>{errorText ? <Typography.Paragraph copyable className="run-error-text">{errorText}</Typography.Paragraph>
                : failure && "没有记录具体错误。可在执行事件或生成日志中核对。"}
                {problem && !detail.error && <small>依据：{problem.label} · {formatLocalTime(problem.event.createdAt)}</small>}
                {advice && <div className="run-advice">{advice}</div>}
                <Button type="link" size="small" onClick={()=>setTab("events")}>查看执行记录</Button></div>} />}
        <Tabs activeKey={tab} onChange={setTab} className="run-detail-tabs" items={[
            { key: "content", label: "生成内容", children: <div className="run-content">
                {tab==="content" && <>        {detail.telaPreviewAvailable && detail.taskId &&
            <TelaRunPreview key={detail.taskId} taskId={detail.taskId} auto={auto} />}
        {live && detail.telaPreviewMode && detail.telaPreviewMode !== "enabled" &&
            <small className="run-asset-note">{detail.telaPreviewMode === "disabled"
                ? "本次未启用实时预览" : "沿用 Tela 服务的预览配置，暂无实时帧"}
                {destinations?.workflow && /^tela-(?:h3|magi2)-preset-/.test(route?.workflowId ?? "") && <> · <Link to={destinations.workflow}>配置后续任务预览</Link></>}</small>}
        <RunLivePreview preview={detail.task?.preview} />
</>}
                {missing && <Alert type="warning" showIcon message={log ? "链接指定的日志已不存在，以下显示最近一条。" : isTela ? "链接指定的日志已不存在，以下显示任务记录。" : "链接指定的日志已不存在。"} />}
                {detail.outputs.length > 0 && <section ref={outputsRef} className="run-outputs-section" aria-label="任务产物">
                    <div className="run-section-head"><h3>产物<span className="run-tab-count">{detail.outputs.length}</span></h3></div>
                    <RunOutputs outputs={detail.outputs} label="任务全部产物" />
                </section>}
                {(detail.logs.length > 1 || (isTela && detail.logs.length > 0)) && <label className="run-log-picker">查看记录<Select aria-label="选择提交记录" value={log ? "log:" + log.id : "task"} onChange={changeLog}
                    options={[...(isTela ? [{ value: "task", label: "任务提交给 Tela 的请求" }] : []), ...detail.logs.map((item, i) => ({
                        value: "log:" + item.id, label: `${i === 0 ? "最近日志 · " : "日志 · "}${formatLocalTime(item.createdAt)} · ${runStatusLabel(item.status)}` }))]} /></label>}
                {wfResolution.length>0 && <RunInputSpecs metrics={wfResolution} outputCount={detail.outputs.length} openOutputs={showOutputs} />}
                {log ? <RunLogPanel key={log.id} opened={log} detail={detail} showOutputs={showOutputs} /> :
                    isTela ? <>
                        <RunInputLayout references={telaReferences} distinguishAnchors
                            emptyMessage={telaInputNote(detail)}>
                            {(telaMetrics.length > 0 || detail.outputs.length > 0) &&
                                <RunInputSpecs metrics={telaMetrics} outputCount={detail.outputs.length} openOutputs={showOutputs} />}
                        </RunInputLayout>
                        <RunPromptVersions key="task" recorded={taskPrompt} report={parserReport(detail)} />
                        {wire ? <DiagnosticDisclosure title="桥接请求字段（已脱敏，素材另列）" value={wire} />
                            : <p className="run-asset-note">历史任务未留存逐字段请求快照，以下参数以当时的摘要为准。</p>}
                    </> :
                    detail.prompt || parse ? <RunPromptVersions key="task" recorded={detail.prompt} report={parse}/> :
                        !showTaskParameters && <p className="run-asset-note">尚未记录提交内容</p>}
                {showTaskParameters && !(log && isTela) && (log || isTela ? <details className="run-disclosure run-extra-parameters"><summary>任务保存的参数</summary>
                    <TaskParameters detail={detail} showPrompt={!isTela && !(log?.prompt || detail.prompt)} />
                </details> : <TaskParameters detail={detail} showPrompt={!detail.prompt && !parse} />)}
            </div> },
            { key: "route", label: "执行路线", children: <div className="run-records">        {route && <section aria-label="实际执行路线" className="run-execution-route">
            <Typography.Text strong>执行路线</Typography.Text>
            <dl className="run-facts">
                <dt>请求模型</dt><dd>{destinations?.model ? <Link to={destinations.model} className="run-route-link" title="查看请求模型详情">{route.requestedModel}</Link> : <span title="没有记录可定位的请求模型身份">{route.requestedModel}</span>}</dd>
                <dt>实际工作流</dt><dd title={route.workflowId}>{destinations?.workflow ? <Link to={destinations.workflow} className="run-route-link" title={`查看实际工作流详情：${route.workflowId}`}>{route.workflowTitle || route.workflowId}</Link> : route.workflowTitle || route.workflowId}</dd>
                <dt>工作流 ID</dt><dd><Typography.Text copyable>{route.workflowId}</Typography.Text></dd>
                <dt>引擎</dt><dd>{route.engine === "tela" ? "Tela" : route.engine === "runninghub" ? "RunningHub" : "ComfyUI"}</dd>
                {route.nativeModel && <><dt>提交模型 / 档案</dt><dd>{route.nativeModel}</dd></>}
                {route.observedModel && route.observedModel !== route.nativeModel && <><dt>实际模型</dt><dd>{route.observedModel}</dd></>}
                <dt>本次输入</dt><dd>{routeInputText}</dd>
                {route.requestedScenario !== route.scenario && !routeInputText.includes("不一致") && <><dt>场景回执</dt><dd>{scenarioLabels[route.requestedScenario]} → {scenarioLabels[route.scenario]}</dd></>}
                {canvasStreamSummary && <><dt>连续提交</dt><dd>{canvasStreamSummary}</dd></>}
                {continuationSummary && <><dt>视频续接</dt><dd>{continuationSummary}</dd></>}
                <dt>选路依据</dt><dd>{matchLabels[route.match] || "未记录"}{route.confidence ? ` · 置信度${confidenceLabels[route.confidence]}` : ""}{route.matchedTriggers?.length ? ` · ${route.matchedTriggers.join("、")}` : ""}</dd>
                {route.reason && <><dt>说明</dt><dd>{route.reason}</dd></>}
            </dl>
        </section>}
        {!route && detail.kind === "tela:video" && !detail.workflow && <small className="run-asset-note">历史任务未记录实际子工作流，无法还原当时的选路。</small>}
        {!route && detail.historicalOmni && <small className="run-asset-note">历史选路来自本任务对应日志；当时未记录完整匹配场景及模型快照。</small>}

                {!route && <Alert type="info" showIcon message="此任务没有保存完整执行路线"/>}
                {detail.continuation && <DiagnosticDisclosure title="视频续接信息" value={detail.continuation}/>}
                {detail.task?.longVideoRecovery && <DiagnosticDisclosure title="长视频接续信息" value={detail.task.longVideoRecovery}/>}
            </div> },
            ...(parse ? [{ key: "parser", label: <span>前置解析{parse.error && <Tag color="warning" style={{marginInlineStart:5}}>降级</Tag>}</span>, children:<div className="run-records">
                {(detail.logs.length>1 || isTela&&detail.logs.length>0) && <label className="run-log-picker">解析记录<Select aria-label="选择解析记录" value={log?"log:"+log.id:"task"} onChange={changeLog} options={[...(isTela?[{value:"task",label:"当前任务"}]:[]),...detail.logs.map(item=>({value:"log:"+item.id,label:formatLocalTime(item.createdAt)+" · "+runStatusLabel(item.status)}))]}/></label>}
                <div className="run-parser-summary"><Space wrap><Tag color={parse.error?"warning":"green"}>{parse.error?"解析降级 / 保留原文":"已记录解析"}</Tag>{parse.format&&<Tag>{parse.format}</Tag>}{parse.cached&&<Tag>缓存</Tag>}{parse.ms!==undefined&&<Tag>{formatDuration(parse.ms)}</Tag>}</Space><Typography.Text type="secondary">{parse.model||"未记录模型"}</Typography.Text></div>
                {parse.error&&<Alert showIcon type="warning" message={parse.error}/>}
                <div className="run-parser-columns">
                    {parse.before!==undefined?<RunPrompt text={parse.before} label="解析前提示词"/>:<Alert type="info" message="原始提示词未记录"/>}
                    {parse.after!==undefined?<RunPrompt text={parse.after} label="解析后提示词"/>:<Alert type="info" message="解析结果未记录"/>}
                </div>
                {parse.notes&&<Typography.Text type="secondary">{parse.notes}</Typography.Text>}
                {parse.params&&Object.keys(parse.params).length>0&&<DiagnosticDisclosure title="解析写入参数" value={parse.params}/>}
            </div>} ] : []),
            { key: "events", label: <span>执行记录 · {events.length}</span>, children: <div className="run-records">
                <ExecutionTimeline events={events} clock={{ createdAt: detail.task?.createdAt ?? detail.createdAt,
                    updatedAt: detail.task?.updatedAt ?? detail.updatedAt, status: detail.status, now: live ? now : undefined }} />
                {log && <RunLogDiagnostics key={log.id} opened={log} detail={detail} />}
            </div> },
        ]} />
    </div>;
}


