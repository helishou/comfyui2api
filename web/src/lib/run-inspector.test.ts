import assert from "node:assert/strict";
import test from "node:test";
import type {RunDetail} from "../api";
import {parserReport,promptVersions,lastProblem,runAlertTone} from "./run-inspector";

const event=(id:number,type:string,payload:Record<string,unknown>)=>({id,taskId:"t",type,payload,createdAt:"2027-01-02T10:00:00Z"});
test("task-specific preparse evidence is not substituted for a selected historical log",()=>{
    const detail={task:{events:[event(1,"llm_preparse",{promptBefore:"old",promptAfter:"new",promptFormat:"magi2-t2v",model:"fixture",ms:5})]},logs:[]} as unknown as RunDetail;
    assert.equal(parserReport(detail)?.before,"old");
    assert.equal(parserReport(detail)?.format,"magi2-t2v");
    assert.equal(parserReport(detail,{params:{}} as unknown as RunDetail["logs"][number]),undefined);
    assert.equal(parserReport(detail,{params:{llm:{promptBefore:"other",error:"failed"}}} as unknown as RunDetail["logs"][number])?.before,"other");
});
test("concrete error survives uninformative terminal event, recovery is not execution failure",()=>{
    assert.equal(lastProblem([event(1,"error",{error:"missing model"}),event(2,"status",{status:"failed"})])?.reason,"missing model");
    assert.equal(runAlertTone({status:"failed",lifecyclePhase:"archive_failed"}),"warning");
    assert.equal(runAlertTone({status:"failed",lifecyclePhase:"reconciling"}),"warning");
    assert.equal(runAlertTone({status:"failed"}),"error");
});

test("prompt switch never calls an effective task prompt the original or borrows another log's parse",()=>{
    const detail={task:{events:[event(1,"llm_preparse",{promptBefore:"original task",promptAfter:"parsed task"})]},logs:[]} as unknown as RunDetail;
    assert.deepEqual(promptVersions("effective",parserReport(detail)),{original:"original task",originalLabel:"原始提示词",parsed:"parsed task",error:undefined});
    const old={prompt:"older",params:{}} as unknown as RunDetail["logs"][number];
    assert.deepEqual(promptVersions(old.prompt,parserReport(detail,old)),{original:"older",originalLabel:"记录提示词",parsed:undefined,error:undefined});
    assert.equal(promptVersions("effective",{after:"parsed"}).originalLabel,"记录提示词");
    assert.equal(promptVersions(undefined,{before:"source",error:"failed"}).parsed,undefined);
});
