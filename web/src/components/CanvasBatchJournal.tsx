import { useState } from "react";
import { Alert, Button, Collapse, Progress, Segmented, Space, Tag, Typography } from "antd";
import { api, type CanvasBatch } from "../api";
import { useRunResource } from "../hooks/use-run-resource";
import { formatLocalTime } from "../lib/local-time";
import { continuationText } from "../lib/run-continuation";
import { diagnosticText } from "../lib/run-diagnostics";
import "./canvas-batch-journal.css";

const states: Record<string,string> = {
    waiting:"待提交", blocked:"依赖阻塞", reused:"复用原选片", written_back:"已分段回写", archived:"已归档候选", selection_skipped:"已归档 · 保留当前选片", failed:"失败",
    cancelled:"已取消", reconciling:"待核对", awaiting_confirmation:"待确认", queued:"引擎排队", running:"引擎运行", succeeded:"引擎成功", not_submitted:"未接单", unverified:"接单待核对",
};
const done = new Set(["written_back","reused","archived","selection_skipped"]);
const problem = new Set(["failed","blocked","reconciling","awaiting_confirmation","cancelled"]);
const queueStates:Record<string,string>={active:"连续队列占用中",ready:"等待队列",expired:"租约过期",released:"队列已释放"};
function segmentState(s:CanvasBatch["segments"][number]){
    if(s.canvasState!=="waiting")return s.canvasState;
    const latest=s.attempts.at(-1);
    return latest?.status==="succeeded"?"awaiting_writeback":latest?.status??"waiting";
}
const segmentLabel=(s:CanvasBatch["segments"][number])=>segmentState(s)==="awaiting_writeback"?"引擎完成 · 待回写":states[segmentState(s)]??segmentState(s);
const tone=(s:string)=>done.has(s)?"green":problem.has(s)||s==="unverified"?"warning":s==="running"?"processing":s==="queued"?"blue":"default";

function BatchRows({batch,open}:{batch:CanvasBatch;open:(id:string)=>void}){
    const [filter,setFilter]=useState("all");
    const rows=batch.segments.filter(s=>filter==="all"||filter==="problem"&&(problem.has(segmentState(s))||["unverified","not_submitted"].includes(segmentState(s)))||filter==="pending"&&!done.has(s.canvasState));
    const [expanded,setExpanded]=useState<string[]>([]);
    return <div className="batch-rows">
        <Segmented value={filter} onChange={setFilter} options={[{value:"all",label:"全部"},{value:"pending",label:"未回写"},{value:"problem",label:"异常"}]}/>
        {rows.map(s=>{
            const latest=s.attempts.at(-1),state=segmentState(s),isOpen=expanded.includes(s.key);
            return <div className="batch-segment" key={s.key} data-state={state}>
                <div className="batch-segment-main"><div><Typography.Text strong>{s.label}</Typography.Text><small>{s.model}{s.dependsOn?" · 依赖 "+(batch.segments.find(v=>v.key===s.dependsOn)?.label??s.dependsOn):s.externalDependency?" · 外部接续："+s.externalDependency.label:""}</small></div>
                    <Tag color={tone(state)}>{segmentLabel(s)}</Tag>
                    {latest?.progress!=null&&["queued","running"].includes(latest.status)&&<Progress size="small" percent={Math.round(Math.max(0,Math.min(1,latest.progress))*100)}/>}
                    <Space size={4}>{latest?.taskId&&latest.hasTask&&<Button size="small" onClick={()=>open("task:"+latest.taskId)}>任务详情</Button>}{s.attempts.length>0&&<Button size="small" type="text" aria-expanded={isOpen} onClick={()=>setExpanded(old=>isOpen?old.filter(k=>k!==s.key):[...old,s.key])}>{isOpen?"收起":s.attempts.length+" 次提交"}</Button>}</Space>
                </div>
                {(s.canvasError||latest?.error)&&<div className="batch-segment-error">{diagnosticText(s.canvasError||latest?.error||"")}</div>}
                {latest?.continuation&&<Typography.Text type="secondary">{continuationText({...latest.continuation,...(latest.status==="succeeded"?{}:{saved:undefined})})}</Typography.Text>}
                {isOpen&&s.attempts.map((a,i)=><div className="batch-attempt" key={a.requestId}><span>提交 {i+1}</span><Tag color={tone(a.status)}>{states[a.status]??a.status}</Tag>{a.taskId&&a.hasTask&&<Button size="small" type="link" onClick={()=>open("task:"+a.taskId)}>原任务详情</Button>}{a.error&&<Typography.Text type="danger">{diagnosticText(a.error)}</Typography.Text>}</div>)}
            </div>;
        })}
        {!rows.length&&<Typography.Text type="secondary">没有匹配片段</Typography.Text>}
    </div>;
}
export function CanvasBatchJournal({auto,revision,open}:{auto:boolean;revision:number;open:(id:string)=>void}) {
    const [expanded,setExpanded]=useState<string[]>([]);
    const [history,setHistory]=useState(false);
    const resource=useRunResource(api.canvasBatches,{auto,revision,intervalMs:4000});
    const owner=resource.data?.admission?.owner;
    const batches=resource.data?.data??[];
    const incomplete=(b:CanvasBatch)=>b.id===owner||b.admission?.state==="ready"||b.segments.some(s=>["queued","running","reconciling","awaiting_confirmation","awaiting_writeback","unverified"].includes(segmentState(s)));
    const visible=history?batches:batches.filter(incomplete).slice(0,8);
    return <section aria-label="画布多段批次" className="task-batch-journal">
        <div className="batch-heading"><Space wrap><Typography.Text strong>连续生产批次</Typography.Text>{owner?<Tag color="processing">队列已保留</Tag>:<Tag>暂无独占队列</Tag>}{Boolean(resource.data?.admission?.waiting)&&<span>等待提交 {resource.data?.admission?.waiting} 项</span>}</Space><Button size="small" onClick={()=>setHistory(v=>!v)}>{history?"仅进行中":"查看历史批次"}</Button></div>
        {resource.error&&<Alert type="warning" message={resource.error}/>}
        {resource.loading&&!resource.data&&<Typography.Text type="secondary">读取批次…</Typography.Text>}
        {!visible.length&&resource.data&&<Typography.Text type="secondary">{history?"暂无已登记批次":"暂无进行中的连续批次"}</Typography.Text>}
        <Collapse activeKey={expanded} onChange={keys=>setExpanded(Array.isArray(keys)?keys:[keys])} items={visible.map(batch=>{
            const completed=batch.segments.filter(s=>done.has(s.canvasState)).length;
            const failed=batch.segments.filter(s=>problem.has(segmentState(s))||segmentState(s)==="unverified").length;
            const active=batch.segments.filter(s=>["queued","running"].includes(segmentState(s))).length;
            return {key:batch.id,label:<div className="batch-card-title"><div><Typography.Text strong>{batch.segments.length} 段批次</Typography.Text><small>{formatLocalTime(batch.createdAt)}</small></div><Space wrap size={4}><Tag color={batch.id===owner?"processing":"default"}>{batch.admission?queueStates[batch.admission.state]??batch.admission.state:"历史 · 无队列保护"}</Tag><Tag color="green">回写/归档 {completed}</Tag>{active>0&&<Tag color="blue">引擎 {active}</Tag>}{failed>0&&<Tag color="warning">异常 {failed}</Tag>}<Tag>待处理 {batch.segments.length-completed}</Tag></Space><Progress size="small" percent={Math.round(completed/Math.max(1,batch.segments.length)*100)}/></div>,children:<BatchRows batch={batch} open={open}/> };
        })}/>
    </section>;
}
