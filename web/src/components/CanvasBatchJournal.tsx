import { useCallback, useState } from "react";
import { Alert, Button, Empty, Popconfirm, Progress, Segmented, Space, Tag, Typography } from "antd";
import { api, type CanvasBatch, type RunSummary } from "../api";
import { useRunResource } from "../hooks/use-run-resource";
import { formatLocalTime } from "../lib/local-time";
import { continuationText } from "../lib/run-continuation";
import { diagnosticText } from "../lib/run-diagnostics";
import { observedRunStatus, telaPresetLabel, type TelaPresetName } from "../lib/run-history";
import { OutputPreview } from "./RunMediaPreview";
import "./canvas-batch-journal.css";

const states: Record<string,string> = {
    waiting:"待提交", blocked:"依赖阻塞", reused:"复用原选片", written_back:"已分段回写", archived:"已归档候选", selection_skipped:"已归档 · 保留当前选片", failed:"失败",
    cancelled:"已取消", reconciling:"待核对", awaiting_confirmation:"待确认", queued:"引擎排队", running:"引擎运行", succeeded:"引擎成功", not_submitted:"未接单", unverified:"接单待核对",
    awaiting_writeback:"引擎完成 · 待回写",
};
const done = new Set(["written_back","reused","archived","selection_skipped"]);
const problem = new Set(["failed","blocked","reconciling","awaiting_confirmation","unverified","not_submitted"]);
export const queueStates:Record<string,string>={active:"连续队列占用中",ready:"等待队列",expired:"租约过期",released:"队列已释放"};
function segmentState(s:CanvasBatch["segments"][number]){
    if(s.canvasState!=="waiting")return s.canvasState;
    const latest=s.attempts.at(-1);
    return latest?.status==="succeeded"?"awaiting_writeback":latest?.status??"waiting";
}
const tone=(s:string)=>done.has(s)?"green":problem.has(s)?"warning":s==="running"||s==="awaiting_writeback"?"processing":s==="queued"?"blue":"default";

/** Inline disclosure in the original task table, not a second independent queue. */
export function BatchRunRows({id,auto,revision,open,telaPresets,action,pendingAction}:{id:string;auto:boolean;revision:number;action:(row:RunSummary,mode:"cancel"|"reclaim")=>Promise<void>;pendingAction:string|null;open:(id:string,ids:string[],tab?:"events")=>void;telaPresets:Map<string,TelaPresetName>}) {
    const fetchDetail=useCallback((signal:AbortSignal)=>api.batchRunDetail(id,signal),[id]);
    const resource=useRunResource(fetchDetail,{auto,revision,intervalMs:4000});
    const [filter,setFilter]=useState("all");
    const [expanded,setExpanded]=useState<string[]>([]);
    const batch=resource.data?.batch;
    const runs=new Map(resource.data?.runs.map(r=>[r.id,r])??[]);
    const rows=batch?.segments.filter(s=>filter==="all"||filter==="problem"&&problem.has(segmentState(s))||filter==="pending"&&!done.has(segmentState(s)))??[];
    const ids=rows.flatMap(s=>s.attempts.flatMap(a=>a.taskId&&runs.has("task:"+a.taskId)?["task:"+a.taskId]:[]));
    const openRun=(run:RunSummary,tab?:"events")=>open(run.id,[...new Set(ids)],tab);
    if(!batch)return resource.error?<Alert type="error" message="读取批次失败" description={resource.error}/>:<Typography.Text type="secondary">读取片段…</Typography.Text>;
    return <div className="batch-rows" aria-label="批次分段">
        <div className="batch-row-toolbar"><Typography.Text type="secondary">{batch.id}</Typography.Text><Segmented value={filter} onChange={setFilter} options={[{value:"all",label:"全部片段"},{value:"pending",label:"未回写"},{value:"problem",label:"异常"}]}/></div>
        {resource.error&&<Alert type="warning" message={resource.error}/>}
        {rows.map(s=>{
            const latest=s.attempts.at(-1),state=segmentState(s),isOpen=expanded.includes(s.key),run=latest?.taskId&&runs.get("task:"+latest.taskId)||undefined;
            const error=s.canvasError||latest?.error;
            return <div className="batch-segment" key={s.key} data-state={state}>
                <div className="batch-segment-main">
                    <div className="batch-segment-name"><Typography.Text strong>{s.label}</Typography.Text><small>{telaPresetLabel(telaPresets,s.model)}{s.dependsOn?" · 依赖 "+(batch.segments.find(v=>v.key===s.dependsOn)?.label??s.dependsOn):s.externalDependency?" · 外部接续："+s.externalDependency.label:""}</small></div>
                    <div className="batch-segment-status"><Tag color={tone(state)}>{states[state]??state}</Tag>
                        {run&&["queued","running"].includes(run.status)&&<Typography.Text type="secondary">{observedRunStatus(run).label}</Typography.Text>}
                        {latest?.progress!=null&&["queued","running"].includes(latest.status)&&<Progress size="small" percent={Math.round(Math.max(0,Math.min(1,latest.progress))*100)}/>}
                    </div>
                    <div className="batch-segment-result">{run?.previewOutputs.slice(0,1).map((out,i)=><OutputPreview key={out.url} output={out} index={i}/>)}{run&&<small>{formatLocalTime(run.createdAt)}</small>}</div>
                    <Space size={4} wrap>{run&&<Button size="small" type="link" onClick={()=>openRun(run)}>详情</Button>}{run&&<Button size="small" type="link" onClick={()=>openRun(run,"events")}>执行记录</Button>}
                    {run?.canCancel&&<Popconfirm title="取消这次执行？" okText="取消执行" cancelText="保留" onConfirm={()=>action(run,"cancel")}><Button size="small" disabled={Boolean(pendingAction)} loading={pendingAction===run.id}>取消</Button></Popconfirm>}
                    {run?.canReclaim&&<Button size="small" disabled={Boolean(pendingAction)} loading={pendingAction===run.id} onClick={()=>void action(run,"reclaim")}>{run.lifecyclePhase==="archive_failed"?"取回成片":"接回原任务"}</Button>}
                    {s.attempts.length>1&&<Button size="small" type="text" aria-expanded={isOpen} onClick={()=>setExpanded(old=>isOpen?old.filter(k=>k!==s.key):[...old,s.key])}>{isOpen?"收起":s.attempts.length+" 次提交"}</Button>}</Space>
                </div>
                {error&&<div className="batch-segment-error">{diagnosticText(error)}</div>}
                {latest?.continuation&&<Typography.Text type="secondary">{continuationText({...latest.continuation,...(latest.status==="succeeded"?{}:{saved:undefined})})}</Typography.Text>}
                {isOpen&&s.attempts.map((a,i)=>{
                    const attempt=a.taskId&&runs.get("task:"+a.taskId);
                    return <div className="batch-attempt" key={a.requestId}><span>提交 {i+1}</span><Tag color={tone(a.status)}>{states[a.status]??a.status}</Tag>{attempt&&<Button size="small" type="link" onClick={()=>openRun(attempt)}>原任务详情</Button>}{a.error&&<Typography.Text type="danger">{diagnosticText(a.error)}</Typography.Text>}</div>;
                })}
            </div>;
        })}
        {!rows.length&&<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配片段"/>}
    </div>;
}
