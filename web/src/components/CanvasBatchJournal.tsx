import { useState } from "react";
import { Alert, Button, Collapse, Progress, Space, Tag, Typography } from "antd";
import { api } from "../api";
import { useRunResource } from "../hooks/use-run-resource";
import { formatLocalTime } from "../lib/local-time";
import { diagnosticText } from "../lib/run-diagnostics";
import { continuationText } from "../lib/run-continuation";

const states: Record<string,string> = {
    waiting:"未提交", blocked:"依赖阻塞", reused:"复用原选片", written_back:"已分段回写", archived:"已归档候选", selection_skipped:"已归档 · 保留当前选片", failed:"失败",
    cancelled:"已取消", reconciling:"待核对", awaiting_confirmation:"待确认", 
    queued:"引擎排队", running:"引擎运行", succeeded:"引擎成功", not_submitted:"未接单", unverified:"接单待核对",
};
export function CanvasBatchJournal({auto,revision,open}:{auto:boolean;revision:number;open:(id:string)=>void}) {
    const [expanded,setExpanded]=useState(false);
    const resource=useRunResource(api.canvasBatches,{enabled:expanded,auto:expanded&&auto,revision,intervalMs:4000});
    return <section aria-label="画布多段批次" className="task-batch-journal">
        <Button size="small" onClick={()=>setExpanded(v=>!v)} aria-expanded={expanded}>{expanded?"收起多段批次":"查看多段批次"}</Button>
        {expanded&&<div style={{marginBlock:8}}>
            {resource.error&&<Alert type="warning" message={resource.error}/>}
            {resource.loading&&<Typography.Text type="secondary">读取批次…</Typography.Text>}
            {resource.data?.data.length===0&&<Typography.Text type="secondary">暂无已登记批次</Typography.Text>}
            <Collapse items={(resource.data?.data??[]).map(batch=>({key:batch.id,label:<Space wrap>
                <Typography.Text strong>{batch.segments.length} 段 · {formatLocalTime(batch.createdAt)}</Typography.Text>
                <Progress size="small" style={{width:100,margin:0}} percent={batch.segments.length?Math.round(batch.segments.filter(s=>["written_back","reused","archived","selection_skipped"].includes(s.canvasState)).length/batch.segments.length*100):0} />
                {batch.segments.some(s=>["failed","blocked","reconciling","awaiting_confirmation"].includes(s.canvasState))&&<Tag color="warning">异常 {batch.segments.filter(s=>["failed","blocked","reconciling","awaiting_confirmation"].includes(s.canvasState)).length}</Tag>}
                <Tag color="green">已回写 {batch.segments.filter(s=>["written_back","reused"].includes(s.canvasState)).length}</Tag>
                {batch.segments.some(s=>["archived","selection_skipped"].includes(s.canvasState))&&<Tag>候选已归档 {batch.segments.filter(s=>["archived","selection_skipped"].includes(s.canvasState)).length}</Tag>}
                <Tag>待处理 {batch.segments.filter(s=>!["written_back","reused","archived","selection_skipped"].includes(s.canvasState)).length}</Tag>
            </Space>,children:<div style={{maxHeight:420,overflow:"auto"}}>
                {batch.segments.map(s=><div key={s.key} style={{padding:"8px 0",borderBottom:"1px solid var(--ant-color-border-secondary)"}}>
                    <Space wrap><Typography.Text strong>{s.label}</Typography.Text><Tag color={["written_back","reused"].includes(s.canvasState)?"green":["failed","blocked"].includes(s.canvasState)?"red":["reconciling","awaiting_confirmation"].includes(s.canvasState)?"warning":"default"}>{s.canvasState==="waiting"&&s.attempts.length?"待分段回写":states[s.canvasState]??s.canvasState}</Tag>
                    <Typography.Text type="secondary">{s.model}</Typography.Text>
                    {s.dependsOn&&<Typography.Text type="secondary">依赖：{batch.segments.find(p=>p.key===s.dependsOn)?.label??s.dependsOn}</Typography.Text>}
                    {s.externalDependency&&<Typography.Text type="secondary">批次外接续：{s.externalDependency.label}（由画布核验）</Typography.Text>}</Space>
                    {["written_back","archived","selection_skipped"].includes(s.canvasState)&&s.attempts.length===0&&<div><Typography.Text type="secondary">画布已回写；网关原接单记录未关联</Typography.Text></div>}
                    {s.canvasError&&<div><Typography.Text type="danger" copyable>{diagnosticText(s.canvasError)}</Typography.Text></div>}
                    {s.attempts.map(a=><div key={a.requestId} style={{marginInlineStart:16}}>
                        <Space wrap><Tag>{states[a.status]??a.status}</Tag>{["queued","running"].includes(a.status)&&typeof a.progress==="number"&&Number.isFinite(a.progress)&&<Progress size="small" style={{width:112,margin:0}} percent={Math.max(0,Math.min(100,Math.round(a.progress*100)))}/>}{a.taskId&&a.hasTask&&<Button size="small" type="link" onClick={()=>open("task:"+a.taskId)}>原任务详情</Button>}
                        {a.continuation&&<Typography.Text>{continuationText({...a.continuation,...(a.status==="succeeded"?{}:{saved:undefined})})}</Typography.Text>}</Space>
                        {a.error&&<div><Typography.Text copyable type="danger">{diagnosticText(a.error)}</Typography.Text></div>}
                    </div>)}
                </div>)}
            </div>}))}/>
        </div>}
    </section>;
}
