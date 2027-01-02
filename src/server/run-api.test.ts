import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { openEngineDatabase } from "../storage/database.js";
import { listRuns, readRun } from "../storage/runs.js";

async function boot(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),"run-read-model-"));
    const engine = createEngine({ dirs:{dataDir:root,mediaDir:path.join(root,"media")}, comfyUrl:"http://127.0.0.1:1" });
    const server = createEngineServer(engine,{token:"run-test"});
    await new Promise<void>(ok=>server.listen(0,"127.0.0.1",ok));
    const base = "http://127.0.0.1:" + (server.address() as {port:number}).port;
    t.after(async()=>{ await new Promise<void>(ok=>server.close(()=>ok())); engine.close(); fs.rmSync(root,{recursive:true,force:true}); });
    const call=(route:string,init:RequestInit={})=>fetch(base+route,{...init,headers:{authorization:"Bearer run-test","content-type":"application/json"}});
    const json = async(route:string) => { const res=await call(route); assert.equal(res.status,200,route); return res.json() as Promise<any>; };
    const log=(r:Record<string,unknown>)=>engine.persistence.createGenerationLog({platform:"workflow",status:"success",...r} as never);
    return {engine,call,json,log};
}

test("HTTP journal follows one execution through queue, run and terminal; keeps every exact snapshot and media",async t=>{
    const {engine:e,json,log}=await boot(t);
    const id="a/b:1",key="task:"+id,pathname="/api/runs/"+encodeURIComponent(key);
    const big="z".repeat(100_000);
    e.tasks.create(id,"workflow",{prompt:"x".repeat(600)+"user-suffix",graph:big},{token:"do-not-return",model:"initial"});
    let page=await json("/api/runs?status=active");
    assert.equal(page.total,1); assert.equal(page.data[0].id,key); assert.equal(page.data[0].canCancel,true);
    assert.equal(page.data[0].model,"initial"); assert.equal(page.data[0].prompt.length,512);
    assert.equal((await json(pathname)).prompt.endsWith("user-suffix"),true);
    e.tasks.update(id,{status:"running",progress:.3});
    const first=log({runtimeTaskId:id,workflow:"real-workflow",prompt:"old ref %_",params:{fields:{detail:big}},references:[{file:"old.png"}],
        outputs:[{storageKey:"output:old",name:"old"}, {url:"/media/output%3Ashared"}, {url:"/media/no-key"}]});
    const last=log({runtimeTaskId:id,workflow:"real-workflow",prompt:"latest",status:"running",
        outputs:[{storageKey:"output:new",url:"/media/output:new"},{url:"/media/output%3Ashared"}]});
    e.db.prepare("UPDATE generation_logs SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(first.id);
    e.tasks.addEvent(id,"sample",{blob:big});
    e.tasks.update(id,{status:"succeeded",progress:1,result:{neverListThis:big,media:[
        {storageKey:"output:shared",url:"/media/output%3Ashared",filename:"out.png",mimeType:"image/png",secret:"no"},
        {storageKey:"output:task",url:"/media/output%3Atask",name:"Task"},null,17]}});
    page=await json("/api/runs"); assert.equal(page.total,1);
    const r=page.data[0]; assert.equal(r.logId,last.id); assert.equal(r.logCount,2); assert.equal(r.id,key);
    assert.equal(r.status,"succeeded"); assert.equal(r.canCancel,false); assert.equal(r.outputCount,5);
    assert.equal(r.previewOutputs.length,3); assert.equal(r.previewOutputs[0].name,"out.png");
    assert.ok(JSON.stringify(page).length<2500); assert.doesNotMatch(JSON.stringify(page),/neverListThis|do-not-return|secret|rawParams|"events"/);
    const detail=await json(pathname);
    assert.equal(detail.task.events.at(-1).type,"status"); assert.equal(detail.task.events.find((x:any)=>x.type==="sample").payload.blob,big);
    assert.deepEqual(detail.logs.map((x:any)=>x.id),[last.id,first.id]); assert.equal(detail.logs[1].references[0].file,"old.png");
    assert.equal(detail.logs[1].params.fields.detail,big);
    assert.equal(detail.outputs.length,5); assert.equal(detail.outputs.filter((a:any)=>a.storageKey==="output:shared").length,1);
    assert.equal((await json("/api/runs?status=active")).total,0);
    assert.equal((await json("/api/runs?q="+encodeURIComponent("old ref %_"))).total,1);
    assert.equal((await json("/api/runs?q=user-suffix")).total,1);
    assert.equal((await json("/api/runs?q="+encodeURIComponent("%nonexistent_"))).total,0);
    const s=await json("/api/runs/summary"); assert.deepEqual(s.platforms,["workflow"]); assert.equal(s.data[0].total,1);
    assert.equal(s.data[0].succeeded,1); assert.equal(s.data[0].lastStatus,"succeeded");
});

test("legacy identities remain distinct, pruned tasks use tombstones; status, stable pagination and filters are canonical",async t=>{
    const {engine:e,json,log,call}=await boot(t);
    const old=log({workflow:"same",model:"shared",prompt:"equal",outputs:[{storageKey:"output:legacy"}]});
    const blank=log({runtimeTaskId:"  ",workflow:"same",model:"shared",prompt:"equal"});
    e.tasks.create(old.id,"comfyui:x",{},{}); e.tasks.update(old.id,{status:"cancelled",model:"shared"});
    for(const s of ["running","queued"]) log({runtimeTaskId:"pruned",workflow:"same",model:"shared",status:s});
    e.db.prepare("INSERT INTO task_tombstones VALUES (?,?,?)").run("pruned","failed","2025-02-01");
    e.tasks.create("hold","canvas-h3-run",{},{}); e.tasks.update("hold",{status:"awaiting_confirmation"});
    e.db.exec("UPDATE generation_logs SET created_at='2025-01-01'; UPDATE tasks SET created_at='2025-01-01'");
    const list=await json("/api/runs?sort=createdAt&order=asc");
    assert.equal(list.total,5);
    const a=await json("/api/runs?limit=2&offset=0&sort=createdAt&order=asc"),b=await json("/api/runs?limit=3&offset=2&sort=createdAt&order=asc");
    assert.deepEqual([...a.data,...b.data].map(r=>r.id),list.data.map((r:any)=>r.id));
    assert.equal((await json("/api/runs?offset=100")).total,5);
    assert.equal((await json("/api/runs?model=same")).total,3); assert.equal((await json("/api/runs?model=shared")).total,4);
    assert.equal((await json("/api/runs?from=2026-01-01")).total,0);
    const legacy=await json("/api/runs/"+encodeURIComponent("log:"+old.id)); assert.equal(legacy.task,null); assert.equal(legacy.canCancel,false); assert.equal(legacy.outputs[0].url,"/media/output%3Alegacy");
    const prune=await json("/api/runs/task:pruned"); assert.equal(prune.status,"failed"); assert.equal(prune.runtimeTaskId,"pruned"); assert.equal(prune.taskId,null); assert.equal(prune.logCount,2); assert.equal(prune.canReclaim,false);
    assert.equal((await json("/api/runs?status=awaiting_confirmation")).data[0].canCancel,false);
    assert.equal((await json("/api/runs/task:"+old.id)).canReclaim,false);
    assert.equal((await json("/api/runs/log:"+blank.id)).runtimeTaskId,null);
    assert.equal((await call("/api/runs?limit=-1")).status,400);assert.equal((await call("/api/runs?offset=0.5")).status,400);
    assert.equal((await call("/api/runs?status=x")).status,400);assert.equal((await call("/api/runs/task:missing")).status,404);
});

test("clear logs is atomic and scoped; never removes media, tasks, events, or active/waiting snapshots",async t=>{
    const {engine:e,log,json,call}=await boot(t);
    const archived=e.media.store(Buffer.from("image"),{category:"output",mimeType:"image/png"});
    const asset={storageKey:archived.storageKey,url:e.media.url(archived)};
    e.tasks.create("done","workflow",{},{}); e.tasks.update("done",{status:"succeeded",result:{media:[asset]}});
    log({runtimeTaskId:"done",outputs:[asset]}); log({runtimeTaskId:"done",outputs:[asset]});
    const lone=log({outputs:[asset]}); const other=log({outputs:[asset]});
    const active=log({status:"running"}); e.tasks.create("wait","x",{},{}); e.tasks.update("wait",{status:"awaiting_confirmation"});
    const clear=(ids:unknown[])=>call("/api/runs/logs",{method:"DELETE",body:JSON.stringify({ids})});
    for (const target of ["log:"+active.id,"task:wait"]) assert.equal((await clear(["task:done",target])).status,409);
    assert.equal((await clear(["task:done","task:missing"])).status,404);
    assert.equal((await json("/api/runs/task:done")).logCount,2);
    const cleared=await clear(["task:done","log:"+lone.id]); assert.equal(cleared.status,200); assert.deepEqual(await cleared.json(),{removed:3});
    const retained=await json("/api/runs/task:done"); assert.equal(retained.logCount,0); assert.equal(retained.status,"succeeded"); assert.equal(retained.outputCount,1); assert.ok(retained.task.events.length);
    assert.ok(e.media.meta(archived.storageKey)); assert.equal((await call("/api/runs/log:"+lone.id)).status,404);
    assert.equal((await json("/api/runs/log:"+other.id)).outputs[0].storageKey,archived.storageKey);
});

test("legacy DB backfills once; mixed media shapes, invalid JSON and changing links update without reading huge detail at list time",t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"journal-migrate-")),file=path.join(root,"db");
    const before=openEngineDatabase(file); before.close();
    const old=new DatabaseSync(file);
    old.exec("DELETE FROM engine_meta WHERE key='run_index_version'");
    for (const r of old.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'run_%'").all()) old.exec("DROP TRIGGER "+r.name);
    old.exec("DROP TABLE run_sources");
    old.prepare("INSERT INTO tasks(id,kind,status,input_json,params_json,result_json,outputs_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run("old","workflow","failed","invalid","invalid",JSON.stringify({media:{storage_key:"output:old",mime_type:"image/png",url:"data:xxx",name:"old"}}),"invalid","A","A");
    old.prepare("INSERT INTO generation_logs(id,status,started_at,created_at,updated_at,runtime_task_id,outputs_json) VALUES(?,?,?,?,?,?,?)")
        .run("s","success","B","B","B","old",JSON.stringify(["bad",17,null,{url:"/archive/a.png",name:"legacy"},{storageKey:"output:unsafe",url:"javascript:bad",name:"x".repeat(5000)}]));
    old.close();
    let db=openEngineDatabase(file);
    t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
    assert.equal(listRuns(db,{},10,0).total,1);
    let detail=readRun(db,"task:old")!; assert.equal(detail.outputs.length,3);
    assert.ok(detail.outputs.some(r=>r.url==="/media/output%3Aold"));
    assert.ok(detail.outputs.some(r=>r.url==="/archive/a.png"));
    assert.doesNotMatch(JSON.stringify(detail.previewOutputs),/javascript:|data:/);
    assert.equal(detail.previewOutputs.find(r=>r.storageKey==="output:unsafe")!.name?.length,512);
    db.prepare("UPDATE generation_logs SET runtime_task_id=NULL WHERE id='s'").run();
    assert.equal(listRuns(db,{},10,0).total,2);
    db.prepare("UPDATE tasks SET result_json=? WHERE id='old'").run(JSON.stringify({media:[{url:"/media/new"}]}));
    assert.deepEqual(readRun(db,"task:old")!.previewOutputs,[{url:"/media/new",storageKey:"new"}]);
    db.close(); db=openEngineDatabase(file); assert.equal(listRuns(db,{},10,0).total,2);
    db.prepare("DELETE FROM generation_logs WHERE id='s'").run(); assert.equal(listRuns(db,{},10,0).total,1);
});

test("legacy logs read live/tombstone state and share run summary without rewriting snapshots", async t => {
    const {engine:e,log,json,call}=await boot(t);
    e.tasks.create("same-run","workflow",{},{});
    e.tasks.update("same-run",{status:"running"});
    const first=log({runtimeTaskId:"same-run",workflow:"shared",status:"success"});
    log({runtimeTaskId:"same-run",workflow:"shared",status:"running"});
    const archived=log({runtimeTaskId:"gone",workflow:"shared",status:"running"});
    e.db.prepare("INSERT INTO task_tombstones VALUES (?,?,?)").run("gone","failed","2025-02-01");
    assert.equal((await json("/api/logs?status=success")).total,0);
    assert.equal((await json("/api/logs?status=running&limit=1")).total,2);
    assert.equal((await json("/api/logs?status=failed")).data[0].id,archived.id);
    const clear=(ids:string[])=>call("/api/logs",{method:"DELETE",body:JSON.stringify({ids})});
    assert.equal((await clear([first.id,archived.id])).status,409);
    assert.equal((await json("/api/logs")).total,3);
    e.tasks.update("same-run",{status:"succeeded"});
    assert.equal((await json("/api/logs?status=success")).total,2);
    assert.equal((await json("/api/runs?status=succeeded")).total,1);
    const row=(await json("/api/logs/summary")).data[0];
    assert.equal(row.total,2); assert.equal(row.succeeded,1); assert.equal(row.failed,1);
    const before=await json("/api/runs/task:same-run");
    assert.equal(before.logs.find((item:any)=>item.id!==first.id).status,"running");
    const removed=await clear([first.id]);
    assert.equal(removed.status,200); assert.deepEqual(await removed.json(),{removed:1});
    const after=await json("/api/runs/task:same-run");
    assert.equal(after.logCount,1); assert.equal(after.status,"succeeded");
});

test("legacy snapshot status agrees with the newest snapshot if the runtime task and tombstone are absent", async t => {
    const {engine:e,log,json}=await boot(t);
    const earlier=log({runtimeTaskId:"orphaned",status:"running"});
    e.db.prepare("UPDATE generation_logs SET created_at='2000-01-01' WHERE id=?").run(earlier.id);
    log({runtimeTaskId:"orphaned",status:"success"});
    assert.equal((await json("/api/runs/task:orphaned")).status,"succeeded");
    assert.equal((await json("/api/logs?status=running")).total,0);
    assert.equal((await json("/api/logs?status=success&sort=status")).total,2);
});

test("Tela detail keeps task, selected logs and unreadable historical archives separate", async t => {
    const { engine: e, json, log } = await boot(t);
    const data = "data:image/png;base64,cmVhZC1ub25l";
    e.tasks.create("source", "tela:video", {
        prompt: "actual task prompt", unrelated: "X".repeat(150_000),
        submittedReferences: [
            { fieldId: "refs:2", type: "image", name: "untrusted", options: { size: "1mp", window: "w0..2,4", prompt_only: false, data } },
            { fieldId: "audios:1", type: "audio", storageKey: "input:deleted", options: { size: data, window: data } }
        ],
        requestParameters: { prompt: "actual task prompt", "prompt-neg": "mist", seconds: 2.5, steps: 6, seed: 0, model: "chosen",
            options: ["lora=none", "lora=hat.safetensors:0.4:branch"], headers: { token: "private-key" }, refs: [data] }
    }, { cfg: 0, fps: 24 });
    const own = log({ runtimeTaskId: "source", prompt: "historical log prompt", references: [{ file: "old.png" }] });
    const detail = await json("/api/runs/task:source");
    assert.equal(detail.prompt, "historical log prompt"); // existing summary contract
    assert.equal(detail.taskPrompt, "actual task prompt");
    assert.equal(detail.logs[0].id, own.id);
    assert.deepEqual(detail.submittedReferences, [
        { fieldId: "refs:2", type: "image", name: "参考图 2", options: { size: "1mp", window: "w0..2,4", prompt_only: false } },
        { fieldId: "audios:1", type: "audio", name: "参考音频 1" }
    ]);
    assert.deepEqual(detail.requestParameters, { prompt: "actual task prompt", "prompt-neg": "mist", seconds: 2.5, steps: 6, seed: 0,
        model: "chosen", options: ["lora=none", "lora=hat.safetensors:0.4:branch"] });
    assert.doesNotMatch(JSON.stringify(detail), /private-key|cmVhZC1ub25l|XXXXX/);
    e.tasks.create("broken", "tela:video", { submittedReferences: "corrupt", requestParameters: "bad" }, { cfg: 0 });
    log({ runtimeTaskId: "broken", prompt: "never label this as the task input" });
    const legacy = await json("/api/runs/task:broken");
    assert.equal(legacy.taskPrompt, null);
    assert.equal(legacy.submittedReferences, undefined);
    assert.equal(legacy.requestParameters, undefined);
    assert.deepEqual(legacy.taskParameters, { cfg: 0 });
    const page = await json("/api/runs");
    assert.ok(page.data.every((row: object) => !Object.hasOwn(row, "requestParameters") && !Object.hasOwn(row, "taskPrompt")));
});

test("run detail returns separate resolution evidence from this exact log, output and Tela request",async t=>{
    const {engine:e,json,log}=await boot(t);
    const p=e.media.store(Buffer.from("test-media"),{category:"output",mimeType:"video/mp4",width:864,height:480});
    const x=log({workflow:"H3",taskMode:"video",params:{resolutionSnapshot:{requestedTier:"1080P",submittedSize:"1600x896",aspectRatio:"16:9"}},outputs:[{storageKey:p.storageKey,mimeType:p.mimeType}]});
    const r=await json("/api/runs/log:"+x.id);
    assert.deepEqual(r.logs[0].resolution,{requestedTier:"1080P",submittedSize:"1600x896",aspectRatio:"16:9"});
    assert.equal(r.outputs[0].width,864);assert.equal(r.outputs[0].height,480);
    const hist=log({workflow:"old",params:{fields:{aspect_ratio:"16:9 (Widescreen)"}}});
    assert.deepEqual((await json("/api/runs/log:"+hist.id)).logs[0].resolution,{aspectRatio:"16:9"});
    e.tasks.create("size-tela","tela:video",{requestParameters:{size:"720x1280"},resolutionSnapshot:{requestedTier:"900P"}},{size:"720x1280"});
    assert.deepEqual((await json("/api/runs/task:size-tela")).taskResolution,{requestedTier:"900P",submittedSize:"720x1280"});
});

test("run detail exposes an allowlisted continuation summary without media or credentials",async t=>{
    const {engine:e,json}=await boot(t);
    const data="data:video/mp4;base64,"+"A".repeat(400);
    e.tasks.create("tela-continuation","tela:video",{requestParameters:{options:[`extend=${data}:39:tail`]},resolutionSnapshot:{}},{
        telaVideoContinuation:{mode:"video",requestedMode:"auto",sourceSha256:"309eba88fe2c4e75d04add7b560efd605027b9eebacae77600a6912f7f5c60a0",
            prefixFrames:39,generatedFrames:119,audio:"generate",token:"hidden",source_video:data},
        token:"hidden",
    });
    const tela=await json("/api/runs/task:tela-continuation");
    assert.equal(tela.continuation.mode,"video");
    assert.equal(tela.continuation.requestedMode,"auto");
    assert.equal(tela.continuation.prefixFrames,39);
    assert.equal(tela.continuation.generatedFrames,119);
    assert.equal(tela.continuation.source_video,undefined);
    assert.doesNotMatch(JSON.stringify(tela),/hidden|AAAA/);
    e.tasks.create("comfyui-continuation","workflow",{},{engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),
        resolvedMode:"latent",requestedMode:"auto",consecutive:true,latentSource:"earlier",sourceTaskId:"earlier",loaded:true,saved:true,token:"hidden"}});
    const comfy=await json("/api/runs/task:comfyui-continuation");
    assert.equal(comfy.continuation.resolvedMode,"latent");
    assert.equal(comfy.continuation.consecutive,true);
    assert.equal(comfy.continuation.latentSource,"earlier");
    assert.doesNotMatch(JSON.stringify(comfy),/hidden/);
    assert.equal((await json("/api/runs")).data.some((row: object) => Object.hasOwn(row,"continuation")),false);
    e.tasks.create("stream-evidence","tela:video",{},{canvasVideoStream:{consecutive:false,mode:"video"},token:"hidden"});
    const stream=await json("/api/runs/task:stream-evidence");
    assert.deepEqual(stream.canvasVideoStream,{consecutive:false,mode:"video"});
    assert.doesNotMatch(JSON.stringify(stream),/hidden/);
});

test("one persisted lifecycle projection across list and detail; cancelled/never submitted tasks are not recoverable",async t=>{
    const {engine:e,json,call}=await boot(t);
    const row=(id:string)=>json("/api/runs/task:"+id);
    const id="waiting";
    e.tasks.create(id,"tela:video",{prompt:"subject_definitions"},{});
    const event=(type:string,payload:Record<string,unknown>={})=>e.tasks.addEvent(id,type,payload);
    event("engine_handoff_wait",{reason:"peer_work"});
    assert.equal((await row(id)).lifecyclePhase,"waiting_resource");
    assert.equal((await json("/api/runs?status=active")).data[0].lifecyclePhase,"waiting_resource");
    event("engine_handoff_wait",{reason:"startup_protection"});
    assert.equal((await row(id)).lifecyclePhase,"startup_protection");
    event("engine_autostart");assert.equal((await row(id)).lifecyclePhase,"starting_engine");
    event("engine_ready");assert.equal((await row(id)).lifecyclePhase,"submitting");
    event("submitted",{provider:"tela",taskId:"exact",origin:"http://fixture"});assert.equal((await row(id)).lifecyclePhase,"accepted");
    e.tasks.update(id,{status:"running"});
    event("tela.progress");assert.equal((await row(id)).lifecyclePhase,"executing");
    event("tela.output_ready",{taskId:"exact",origin:"http://fixture"});assert.equal((await row(id)).lifecyclePhase,"archiving");
    e.tasks.update(id,{status:"failed",error:"download failed"});assert.equal((await row(id)).lifecyclePhase,"archive_failed");assert.equal((await row(id)).canReclaim,true);
    e.tasks.create("cancelled","workflow",{},{});e.tasks.addEvent("cancelled","submitted",{promptId:"old"});
    e.tasks.update("cancelled",{status:"cancelled"});assert.equal((await row("cancelled")).canReclaim,false);
    assert.equal((await (await call("/api/tasks/cancelled/reclaim",{method:"POST"})).json()).reclaim.status,"noop");
    e.tasks.create("never","workflow",{},{});e.tasks.update("never",{status:"failed",result:{submission:{version:1,outcome:"not_submitted",retryClass:"correct_input",intentAt:1}}});
    assert.equal((await row("never")).canReclaim,false);
    e.tasks.create("unknown","workflow",{},{});e.tasks.addEvent("unknown","submission_unknown",{});e.tasks.update("unknown",{status:"failed"});
    assert.equal((await row("unknown")).lifecyclePhase,"reconciling");assert.equal((await row("unknown")).canReclaim,true);
    e.tasks.update("unknown",{result:{submission:{version:1,outcome:"unknown",retryClass:"reconcile_submission",intentAt:1}}});
    assert.deepEqual(await json("/api/runs/counts"),{running:0,queued:0,reconciling:1,archiveFailed:1,failed:1});
});

test("Comfy archive lifecycle requires exact latest completed submission; excludes overwritten and long parent receipts", async t => {
    const {engine:e,json}=await boot(t);
    const row=(id:string)=>json("/api/runs/task:"+id);
    const ready=(id:string, input={}, params={}, kind="workflow")=>{
        e.tasks.create(id,kind,input,params);
        e.tasks.addEvent(id,"submitted",{promptId:"exact",comfyUrl:"http://127.0.0.1:8188"});
        e.tasks.addEvent(id,"comfy.output_ready",{promptId:"exact",comfyUrl:"http://127.0.0.1:8188",files:[{filename:"x.mp4",type:"output"}]});
        e.tasks.update(id,{status:"failed",error:"download failed"});
    };
    ready("archive");
    assert.equal((await row("archive")).lifecyclePhase,"archive_failed");
    assert.equal((await row("archive")).canReclaim,true);
    assert.equal((await json("/v1/videos/archive")).error.code,"generation_archive_pending");
    ready("stale");e.tasks.addEvent("stale","comfy.submit_intent",{});
    assert.notEqual((await row("stale")).lifecyclePhase,"archive_failed");
    assert.equal((await json("/v1/videos/stale")).error.code,"generation_failed");
    ready("mismatch");e.tasks.addEvent("mismatch","submitted",{promptId:"new",comfyUrl:"http://127.0.0.1:8188"});
    assert.notEqual((await row("mismatch")).lifecyclePhase,"archive_failed");
    ready("parent",{longVideo:{segments:[]}},{longVideo:{segments:[]}});
    ready("child",{},{parentTaskId:"parent"});
    ready("split",{},{autoSplit:true},"comfyui:minimax-h3");
    for(const id of ["parent","child","split"])assert.notEqual((await row(id)).lifecyclePhase,"archive_failed");
    ready("stopped");e.tasks.addEvent("stopped","local_engine.manual_stop",{});
    assert.notEqual((await row("stopped")).lifecyclePhase,"archive_failed");
    const counts=await json("/api/runs/counts");assert.equal(counts.archiveFailed,1);
});

test("RunningHub confirmed completion is distinct from execution failure and unknown receipts",async t=>{
    const {engine:e,json}=await boot(t);
    for(const id of ["rh-exact","rh-stale","rh-no-account","rh-stopped","rh-new-intent","rh-new-provider"]){
        e.tasks.create(id,"runninghub:image",{},{});
        e.tasks.addEvent(id,"submitted",{backend:"runninghub",taskId:"remote-1",config:{baseUrl:"https://example.invalid"},...(id==="rh-no-account"?{}:{credentialFingerprint:"fixture-hash"})});
        e.tasks.addEvent(id,"runninghub.output_ready",{taskId:"remote-1"});
        if(id==="rh-stale")e.tasks.addEvent(id,"submitted",{backend:"runninghub",taskId:"remote-2",config:{baseUrl:"https://example.invalid"},credentialFingerprint:"fixture-hash"});
        if(id==="rh-stopped")e.tasks.addEvent(id,"local_engine.manual_stop",{});
        if(id==="rh-new-intent")e.tasks.addEvent(id,"submission_intent",{});
        if(id==="rh-new-provider")e.tasks.addEvent(id,"submitted",{backend:"other",taskId:"remote-2"});
        e.tasks.update(id,{status:"failed",error:"archive failed"});
    }
    assert.equal((await json("/api/runs/task:rh-exact")).lifecyclePhase,"archive_failed");
    assert.equal((await json("/api/runs/task:rh-exact")).canReclaim,true);
    for(const id of ["rh-stale","rh-no-account","rh-stopped","rh-new-intent","rh-new-provider"])assert.notEqual((await json("/api/runs/task:"+id)).lifecyclePhase,"archive_failed");
    assert.deepEqual(await json("/api/runs/counts"),{running:0,queued:0,reconciling:0,archiveFailed:1,failed:5});
});

test("runtime overview filters exactly match their persisted recovery categories",async t=>{
    const {engine:e,json}=await boot(t);
    e.tasks.create("unknown-event","workflow",{},{});e.tasks.addEvent("unknown-event","submission_unknown",{});e.tasks.update("unknown-event",{status:"failed"});
    e.tasks.create("unknown-result","workflow",{},{});e.tasks.update("unknown-result",{status:"failed",result:{submission:{outcome:"unknown"}}});
    e.tasks.create("broken","workflow",{},{});e.tasks.update("broken",{status:"failed",error:"missing model"});
    e.tasks.create("archive","tela:video",{},{});e.tasks.addEvent("archive","submitted",{provider:"tela",taskId:"original",origin:"http://fixture"});
    e.tasks.addEvent("archive","tela.output_ready",{taskId:"original",origin:"http://fixture"});e.tasks.update("archive",{status:"failed",error:"download failed"});
    const counts=await json("/api/runs/counts");
    for(const [status,count,ids] of [["reconciling",counts.reconciling,["unknown-event","unknown-result"]],["archive_failed",counts.archiveFailed,["archive"]],["execution_failed",counts.failed,["broken"]]] as const){
        const list=await json("/api/runs?status="+status);
        assert.equal(list.total,count);assert.deepEqual(list.data.map((r:any)=>r.taskId).sort(),[...ids].sort());
    }
    assert.equal((await json("/api/runs?status=failed")).total,4);
});
