import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { collectPromptResult } from "../comfyui/prompt-result.js";
import { readSubmission, writeSubmission } from "../runtime/submission-outcome.js";

const png=Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489","hex");
const listen=(s:http.Server)=>new Promise<string>(resolve=>s.listen(0,"127.0.0.1",()=>resolve("http://127.0.0.1:"+(s.address() as {port:number}).port)));
const close=(s:http.Server)=>new Promise<void>(resolve=>{s.close(()=>resolve());s.closeAllConnections();});
async function until(fn:()=>boolean,label:string){
    const end=Date.now()+8000;do{if(fn())return;await sleep(10);}while(Date.now()<end);throw new Error("timeout "+label);
}

test("durable Comfy completion survives archive failure, restart, stale or missing history; manual reclaim never generates",async t=>{
    let badContent=true, wrongOutput=false, missingHistory=false;
    const wire:string[]=[]; const id="original", promptId="exact";
    const outputs={save:{images:[{filename:"original.png",type:"output"}]}};
    const upstream=http.createServer((req,res)=>{
        const url=new URL(req.url!,"http://localhost");wire.push(req.method+" "+url.pathname);
        const json=(value:unknown)=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(value));
        if(url.pathname==="/queue")return json({queue_pending:[],queue_running:[]});
        if(url.pathname.startsWith("/history"))return json(missingHistory?{}:{[promptId]:{prompt:[1,promptId,{}, {client_id:id}],
            status:{status_str:"success",completed:true},outputs:wrongOutput?{save:{images:[{filename:"not-ours.png"}]}}:outputs}});
        if(url.pathname==="/view"&&url.searchParams.get("filename")==="original.png")return res.writeHead(badContent?403:200).end(badContent?"archive denied":png);
        res.writeHead(400).end();
    });
    const endpoint=await listen(upstream);
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),"comfy-archive-http-"));
    let engine=createEngine({dirs:{dataDir:dir},comfyUrl:endpoint});
    let api=createEngineServer(engine,{token:"fixture"}), base=await listen(api);
    t.after(async()=>{await close(api);engine.close();await close(upstream);await fs.rm(dir,{recursive:true,force:true});});
    engine.tasks.create(id,"workflow",{},{});engine.tasks.update(id,{status:"running"});
    engine.tasks.addEvent(id,"submitted",{promptId,comfyUrl:endpoint,outputNodes:["save"]});
    // Exercise the real output ingestion path and actual HTTP archive failure.
    await assert.rejects(collectPromptResult({taskId:id,comfyUrl:endpoint,signal:new AbortController().signal,
        outputNodes:["save"],media:engine.media,tasks:engine.tasks},promptId,{source:"history",outputs,status:{status_str:"success",completed:true}},false),/归档失败/);
    engine.tasks.update(id,{status:"failed",error:"archive failed"});
    assert.equal(engine.tasks.events(id).filter(e=>e.type==="comfy.output_ready").length,1);
    await close(api);engine.close();
    // Config changed: recovery may only use the original endpoint.
    engine=createEngine({dirs:{dataDir:dir},comfyUrl:"http://127.0.0.1:1"});
    api=createEngineServer(engine,{token:"fixture"});base=await listen(api);
    await engine.bridge.reapOrphanTasks(true);
    async function reclaim(){
        const res=await fetch(base+"/api/tasks/"+id+"/reclaim",{method:"POST",headers:{authorization:"Bearer fixture"}});
        assert.equal(res.status,200); return await res.json();
    }
    badContent=false;wrongOutput=true;
    assert.equal((await reclaim()).reclaim.status,"running");await until(()=>engine.tasks.get(id)?.status==="failed","wrong descriptor withheld");
    const reads=wire.filter(w=>w==="GET /view").length;
    wrongOutput=false;missingHistory=true;
    assert.equal((await reclaim()).reclaim.status,"running");await until(()=>engine.tasks.get(id)?.status==="failed","evicted history withheld");
    assert.equal(wire.filter(w=>w==="GET /view").length,reads);
    missingHistory=false;
    assert.equal((await reclaim()).reclaim.status,"running");await until(()=>engine.tasks.get(id)?.status==="succeeded","original archived");
    assert.equal(engine.tasks.get(id)?.result?.promptId,promptId);
    assert.deepEqual(await engine.media.read((engine.tasks.get(id)?.result?.media as any[])[0].storageKey),png);
    assert.ok(wire.every(w=>w.startsWith("GET ")),wire.join(","));
    assert.equal((await reclaim()).reclaim.status,"noop");
});

test("unknown submission older than history window cannot become not_submitted",async t=>{
    const upstream=http.createServer((req,res)=>{
        const data=req.url==="/queue"?{queue_pending:[],queue_running:[]}:{};
        res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(data));
    });
    const endpoint=await listen(upstream),dir=await fs.mkdtemp(path.join(os.tmpdir(),"comfy-unknown-http-"));
    const engine=createEngine({dirs:{dataDir:dir},comfyUrl:endpoint});
    t.after(async()=>{engine.close();await close(upstream);await fs.rm(dir,{recursive:true,force:true});});
    const id="uncertain";
    engine.tasks.create(id,"comfyui:z-image",{},{});
    engine.tasks.update(id,{status:"running"});
    engine.tasks.addEvent(id,"comfy.submit_intent",{comfyUrl:endpoint});
    writeSubmission(engine.tasks,id,{outcome:"unknown",retryClass:"reconcile_submission",provider:"local"});
    const task=engine.tasks.get(id)!;
    engine.tasks.update(id,{result:{...task.result,submission:{...readSubmission(task)!.record,intentAt:Date.now()-120_000}}});
    engine.bridge.resume(id);
    await until(()=>!!engine.tasks.get(id)?.error,"unknown diagnosis");
    assert.equal(readSubmission(engine.tasks.get(id))?.record.outcome,"unknown");
    assert.equal(engine.tasks.get(id)?.status,"running");
    assert.match(engine.tasks.get(id)?.error??"",/禁止重复提交/);
});
