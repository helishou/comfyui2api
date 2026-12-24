import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ComfyExecution, observePrompt } from "../comfyui/prompt-observer.js";
import { createEngine } from "./engine.js";
import { listRuns } from "../storage/runs.js";
import { recordWorkflowPhase } from "../workflows/workflow-observation.js";

test("startup repairs interrupted ordinary local workflows from pinned receipts; never submits, guesses or revives cancellation", async t => {
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"workflow-observation-"));
    const options={ dirs:{dataDir,mediaDir:path.join(dataDir,"media")},comfyUrl:"http://reconfigured.test" };
    const pinned="http://original.test";
    const first=createEngine(options);
    for (const id of ["pre","legacy","gone","cancel","offline","long-offline","accepted","lost"]) {
        first.tasks.create(id,"workflow",{workflow:"custom"},{});first.tasks.update(id,{status:"running",progress:.05});
        first.tasks.addEvent(id,"local_engine.bound",{base:pinned,driver:"comfyui"});
    }
    recordWorkflowPhase(first.tasks,"pre","preparing",{url:pinned});
    recordWorkflowPhase(first.tasks,"legacy","submitting",{url:pinned});
    for (const id of ["gone","accepted","offline","long-offline","cancel"])
        first.tasks.addEvent(id,"submitted",{comfyUrl:pinned,promptId:"p-"+id,outputNodes:["1"]});
    first.db.prepare("UPDATE tasks SET updated_at = ?, created_at = ? WHERE id IN (\u0027legacy\u0027,\u0027lost\u0027)").run(new Date(Date.now()-10*3600_000).toISOString(),new Date(Date.now()-10*3600_000).toISOString());
    first.close();
    const app=createEngine(options);
    t.after(()=>{app.close();fs.rmSync(dataDir,{recursive:true,force:true});});
    let offline=true, longOffline=true;
    const seen:string[]=[];
    const output=(id:string)=>({prompt:[1,"p-"+id,{},{client_id:id}],status:{status_str:"success",completed:true},
        outputs:{"1":{images:[{filename:id+".png",type:"output"}]}}});
    const onlineQueue={queue_running:[],queue_pending:[]};
    t.mock.method(globalThis,"fetch",async (input:string, init?:RequestInit)=>{
        const u=new URL(input);assert.equal(u.origin,pinned);assert.equal(init?.method??"GET","GET");
        seen.push(u.pathname);
        if(u.pathname==="/queue") return Response.json(onlineQueue);
        if(u.pathname==="/history")return Response.json({"p-lost":output("lost")});
        if(u.pathname==="/history/p-gone")return Response.json({});
        if(u.pathname==="/history/p-accepted")return Response.json({"p-accepted":output("accepted")});
        if(u.pathname==="/history/p-offline")return offline?new Response(null,{status:503}):Response.json({"p-offline":output("offline")});
        if(u.pathname==="/history/p-long-offline")return longOffline?new Response(null,{status:503}):Response.json({"p-long-offline":output("long-offline")});
        if(u.pathname==="/history/p-cancel") return new Response(null,{status:503});
        if(u.pathname==="/view")return new Response(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489","hex"));
        throw new Error(u.pathname);
    });
    const now=Date.now();
    t.mock.timers.enable({apis:["setTimeout","Date"],now});
    await app.bridge.reapOrphanTasks(true);
    assert.equal(app.tasks.get("pre")?.status,"failed");assert.match(app.tasks.get("pre")!.error!,/未发出/);
    assert.equal(app.tasks.get("gone")?.status,"running");
    assert.equal(app.tasks.get("offline")?.result?.workflowObservation && (app.tasks.get("offline")!.result!.workflowObservation as any).phase,"checking");
    assert.equal(app.tasks.get("long-offline")?.result?.workflowObservation && (app.tasks.get("long-offline")!.result!.workflowObservation as any).phase,"checking");
    assert.equal(listRuns(app.db,{},100,0).data.find(r=>r.taskId==="offline")?.progress,null);
    app.cancelTask("cancel");
    const spin=async (id:string)=>{for(let i=0;i<200 && app.tasks.get(id)?.status==="running";i++)await tick();assert.equal(app.tasks.get(id)?.status,"succeeded")};
    await spin("lost");
    await spin("accepted");
    // First two exact, healthy misses are not enough to discard the original ID.
    t.mock.timers.tick(30_001);for(let i=0;i<5;i++)await tick();
    assert.equal(app.tasks.get("gone")?.status,"running");
    t.mock.timers.tick(60_001);for(let i=0;i<5;i++)await tick();
    assert.equal(app.tasks.get("gone")?.status,"failed");assert.match(app.tasks.get("gone")!.error!,/连续三次未找到原工作流回执/);

    // A longer ComfyUI restart must keep the original prompt receipt parked
    // beyond three consecutive transport failures, then resume it when online.
    t.mock.timers.tick(30_001);for(let i=0;i<5;i++)await tick();
    t.mock.timers.tick(60_001);for(let i=0;i<5;i++)await tick();
    offline=false;
    t.mock.timers.tick(120_001);for(let i=0;i<5;i++)await tick();
    await spin("offline");
    t.mock.timers.tick(120_001);for(let i=0;i<5;i++)await tick();
    assert.equal(app.tasks.get("long-offline")?.status,"running");
    assert.equal((app.tasks.get("long-offline")?.result?.workflowObservation as any)?.phase,"checking");
    longOffline=false;
    t.mock.timers.tick(240_001);for(let i=0;i<5;i++)await tick();await spin("long-offline");
    t.mock.timers.tick(30_001);for(let i=0;i<20;i++)await tick();
    assert.equal(app.tasks.get("cancel")?.status,"cancelled");
    assert.equal(app.tasks.get("legacy")?.status,"failed");
    assert.equal((app.tasks.get("legacy")!.result!.workflowObservation as any).phase,"archived");
    assert.equal(seen.filter(p=>p==="/history/p-cancel").length,1);
    assert.equal(seen.filter(p=>p==="/prompt"||p==="/interrupt").length,0);
});

test("real background entry: no pretend 5%, wait is cancellable, execution and node progress belong to the exact receipt", async t => {
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"workflow-progress-"));
    const url="http://progress.test"; const app=createEngine({dirs:{dataDir,mediaDir:path.join(dataDir,"media")},comfyUrl:url});
    t.after(()=>{app.close();fs.rmSync(dataDir,{recursive:true,force:true});});
    const id="fresh",promptId="real-p";
    const post=Promise.withResolvers<Response>(), sending=Promise.withResolvers<void>();
    const done=Promise.withResolvers<void>();let count=0;let socket:any;
    class Socket {onmessage?: (e:any)=>void;onclose?:()=>void;close(){} constructor(){socket=this;} }
    t.mock.method(globalThis,"WebSocket",Socket as any);
    t.mock.method(globalThis,"fetch",async (raw:string,init:RequestInit={})=>{
        const u=new URL(raw);
        if(u.pathname==="/prompt"){count++;sending.resolve();return post.promise;}
        if(u.pathname==="/queue")return Response.json({queue_running:[],queue_pending:[[1,promptId,{},{client_id:id}]]});
        if(u.pathname==="/history/"+promptId)return Response.json({});
        return Response.json({});
    });
    app.bus.subscribe(ev=>{if(ev.entityId===id && ev.type==="task.updated" && app.tasks.get(id)?.status==="cancelled")done.resolve()});
    const config={title:"H3",backend:"comfyui",operation:"t2i",description:"",fields:[]};
    const graph={"1":{class_type:"SaveImage",inputs:{filename_prefix:"out"}}};
    const run=()=>app.executor.runBackground(graph,config,{},"client",url,"H3",id);
    await run();await sending.promise;
    function row(){return listRuns(app.db,{},30,0).data.find(r=>r.taskId===id)!;}
    assert.equal(row().workflowPhase,"submitting");assert.equal(row().progress,null);
    await app.bridge.reapOrphanTasks(true);assert.equal(row().workflowPhase,"submitting","don't reconcile an owned run");
    assert.deepEqual(await run(),{taskId:id});assert.equal(count,1);
    post.resolve(Response.json({prompt_id:promptId}));
    for(let i=0;i<60 && row().workflowPhase!=="pending";i++)await tick();
    assert.equal(row().workflowPhase,"pending");assert.equal(row().progress,null);await tick();
    const send=(type:string,prompt:string,extra:any={})=>socket.onmessage?.({data:JSON.stringify({type,data:{prompt_id:prompt,...extra}})});
    send("progress","other",{value:3,max:4});assert.equal(row().progress,null);
    send("execution_start",promptId);assert.equal(row().workflowPhase,"executing");assert.equal(row().progress,null);
    send("progress",promptId,{value:3,max:4});assert.equal(row().workflowPhase,"sampling");assert.equal(row().progress,.75);
    app.cancelTask(id);await done.promise;await tick();send("progress",promptId,{value:4,max:4});
    assert.equal(row().status,"cancelled");assert.equal(count,1);
});

test("a confirmed 11-hour ordinary render without progress packets stays attached; no timeout or interrupt", async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"comfy-slow-receipt-"));
    const app=createEngine({dirs:{dataDir:dir,mediaDir:path.join(dir,"media")}});
    t.after(()=>{app.close();fs.rmSync(dir,{recursive:true,force:true});});
    const id="slow-control", receipt="p-slow", url="http://slow.test";
    app.tasks.create(id,"workflow",{},{});
    const start=Date.now();let now=start;const confirmed=Promise.withResolvers<void>();
    let interrupts=0, reads=0;const phases:string[]=[];
    t.mock.method(Date,"now",()=>now);
    t.mock.method(globalThis,"fetch",async (raw:string,init?:RequestInit)=>{
        assert.equal(init?.method??"GET","GET");
        const path=new URL(raw).pathname;
        if(path==="/queue")return Response.json({queue_running:[[1,receipt,{},{client_id:id}]],queue_pending:[]});
        assert.equal(path,"/history/"+receipt);reads++;
        if(reads===1)now+=11*3600_000;
        else confirmed.resolve();
        return Response.json({});
    });
    const ctl=new AbortController();
    const run=observePrompt({taskId:id,execution:new ComfyExecution(url,ctl,async()=>{interrupts++},receipt),
        initialItem:{status:{status_str:"running",completed:false}},recoverableWorkflow:true,onQueuePhase:phase=>phases.push(phase),
        tasks:app.tasks,media:app.media,outputNodes:["1"]});
    await Promise.race([confirmed.promise,run.then(()=>{throw new Error("unexpected completion")})]);
    ctl.abort(new Error("test finished"));
    await assert.rejects(run);
    assert.equal(interrupts,0);assert.ok(reads>=2);assert.ok(phases.includes("quiet"));
});
