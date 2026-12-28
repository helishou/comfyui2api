import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
const listen=(s:http.Server)=>new Promise<string>(resolve=>s.listen(0,"127.0.0.1",()=>resolve("http://127.0.0.1:"+(s.address() as {port:number}).port)));
const close=(s:http.Server)=>new Promise<void>(resolve=>{s.close(()=>resolve());s.closeAllConnections();});
const png=Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489","hex");
const wait=async(fn:()=>boolean)=>{const end=Date.now()+5000;do{if(fn())return;await sleep(10);}while(Date.now()<end);throw Error("timeout");};
test("RunningHub completion without archived output is recoverable, and a changed account cannot read the prior receipt",async t=>{
    const id="local-original",remote="opaque-original",wire:string[]=[];
    let denied=true,base="",badId=false;
    const upstream=http.createServer(async(req,res)=>{
        wire.push(req.method+" "+req.url);
        if(req.url==="/openapi/v2/query"){
            let body="";for await(const c of req)body+=c;
            assert.equal(JSON.parse(body).taskId,remote);
            assert.equal(JSON.parse(body).apiKey,"fixture-key");
            res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({code:0,taskId:badId?"other":remote,status:"SUCCESS",results:[{nodeId:"1",url:base+"/file.png"}]}));
        }else if(req.url==="/file.png")res.writeHead(denied?403:200,{"content-type":"image/png"}).end(denied?"denied":png);
        else res.writeHead(400).end();
    });
    base=await listen(upstream); const dir=await fs.mkdtemp(path.join(os.tmpdir(),"rh-archive-"));
    const engine=createEngine({dirs:{dataDir:dir},comfyUrl:base});
    const api=createEngineServer(engine,{token:"fixture"}),endpoint=await listen(api);
    t.after(async()=>{await close(api);engine.close();await close(upstream);await fs.rm(dir,{recursive:true,force:true});});
    engine.runningHub.setConfig({baseUrl:base,apiKey:"fixture-key"});
    engine.tasks.create(id,"runninghub:h3",{},{});
    engine.tasks.update(id,{status:"running"});
    const fingerprint=createHash("sha256").update("fixture-key").digest("hex");
    engine.tasks.addEvent(id,"submitted",{backend:"runninghub",taskId:remote,config:{baseUrl:base},credentialFingerprint:fingerprint});
    engine.runningHub.resume(id);await wait(()=>engine.tasks.get(id)?.status==="failed");
    assert.equal(engine.tasks.events(id).filter(e=>e.type==="runninghub.output_ready").length,1);
    const reclaim=async()=>{const res=await fetch(endpoint+"/api/tasks/"+id+"/reclaim",{method:"POST",headers:{authorization:"Bearer fixture"}});assert.equal(res.status,200);return res.json();};
    engine.runningHub.setConfig({apiKey:"other-account"});
    const pre=wire.length;assert.equal((await reclaim()).reclaim.status,"noop");assert.equal(wire.length,pre);
    engine.runningHub.setConfig({apiKey:"fixture-key"});
    denied=false;badId=true;
    assert.equal((await reclaim()).reclaim.status,"running");await wait(()=>engine.tasks.get(id)?.status==="failed");
    const prior=wire.filter(w=>w==="GET /file.png").length;
    badId=false;
    assert.equal((await reclaim()).reclaim.status,"running");await wait(()=>engine.tasks.get(id)?.status==="succeeded");
    assert.equal(wire.filter(w=>w==="GET /file.png").length,prior+1);
    assert.equal(engine.tasks.get(id)?.result?.taskId,remote);
    assert.deepEqual(await engine.media.read((engine.tasks.get(id)?.result?.media as any[])[0].storageKey),png);
    assert.ok(wire.every(w=>w==="POST /openapi/v2/query"||w==="GET /file.png"));
});

test("automatic archive recovery resumes persisted due times and finite attempts across restart without creating jobs", async t => {
    const id="auto-original", remote="rh-existing", wire:string[]=[];
    let base="", denied=true, expectedRemote=remote;
    const upstream=http.createServer(async(req,res)=>{
        wire.push(req.method+" "+req.url);
        if(req.url==="/openapi/v2/query"){
            let body="";for await(const c of req)body+=c;
            assert.equal(JSON.parse(body).taskId,expectedRemote);
            assert.equal(JSON.parse(body).apiKey,"fixture-key");
            res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({code:0,taskId:expectedRemote,status:"SUCCESS",results:[{nodeId:"1",url:base+"/file.png"}]}));
        } else if(req.url==="/file.png")res.writeHead(denied?403:200,{"content-type":"image/png"}).end(denied?"denied":png);
        else res.writeHead(400).end();
    });
    base=await listen(upstream);
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),"rh-auto-archive-"));
    const options={dirs:{dataDir:dir},databaseFile:path.join(dir,"test.sqlite"),comfyUrl:base};
    let engine=createEngine(options);
    t.after(async()=>{engine.close();await close(upstream);await fs.rm(dir,{recursive:true,force:true});});
    engine.runningHub.setConfig({baseUrl:base,apiKey:"fixture-key"});
    engine.tasks.create(id,"runninghub:h3",{},{});
    engine.tasks.update(id,{status:"running"});
    const fingerprint=createHash("sha256").update("fixture-key").digest("hex");
    engine.tasks.addEvent(id,"submitted",{backend:"runninghub",taskId:remote,config:{baseUrl:base},credentialFingerprint:fingerprint});
    const recovery=()=> engine.tasks.get(id)?.result?.runningHubArchiveRecovery as {attempts:number;nextAt:number|null}|undefined;
    engine.runningHub.resume(id);
    await wait(()=>typeof recovery()?.nextAt==="number");
    assert.equal(recovery()?.attempts,0);
    assert.ok(recovery()!.nextAt!>Date.now()+20_000);
    // Simulate a restart shortly before the scheduled fourth attempt.
    engine.tasks.update(id,{result:{...engine.tasks.get(id)?.result,runningHubArchiveRecovery:{attempts:3,nextAt:Date.now()+80}}});
    engine.close();
    engine=createEngine(options);
    engine.runningHub.recover();
    await wait(()=>engine.tasks.get(id)?.status==="failed"&&recovery()?.attempts===4);
    assert.equal(recovery()?.nextAt,null);
    const count=wire.length;
    engine.close();engine=createEngine(options);
    engine.runningHub.recover();
    await sleep(100);assert.equal(wire.length,count,"exhausted budget is not reset by restart");
    // Crash after the last attempt was durably consumed, before download completed.
    engine.tasks.update(id,{status:"running"});
    engine.close();engine=createEngine(options);
    engine.runningHub.recover();
    await sleep(100);assert.equal(wire.length,count,"in-flight archive recovery must not restart an exhausted attempt");
    assert.equal(engine.tasks.get(id)?.status,"failed");
    denied=false;
    assert.equal(engine.runningHub.recoverArchive(id).status,"running");
    await wait(()=>engine.tasks.get(id)?.status==="succeeded");
    assert.equal(engine.tasks.get(id)?.result?.taskId,remote);
    assert.equal(wire.filter(w=>w==="GET /file.png").length,3);
    // A different receipt with budget remaining automatically recovers after the provider is back.
    const id2 = "auto-success";
    expectedRemote = "rh-second";
    engine.tasks.create(id2,"runninghub:h3",{},{});
    engine.tasks.addEvent(id2,"submitted",{backend:"runninghub",taskId:expectedRemote,config:{baseUrl:base},credentialFingerprint:fingerprint});
    engine.tasks.addEvent(id2,"runninghub.output_ready",{taskId:expectedRemote});
    engine.tasks.update(id2,{status:"failed",result:{runningHubArchiveRecovery:{attempts:1,nextAt:Date.now()+50}}});
    engine.runningHub.recover();
    await wait(()=>engine.tasks.get(id2)?.status==="succeeded");
    assert.equal(wire.filter(w=>w==="GET /file.png").length,4);
    assert.ok(wire.every(w=>w==="POST /openapi/v2/query"||w==="GET /file.png"));
});

test("automatic archive recovery ignores revoked accounts, stale submission intents and manual stops",async t=>{
    let requests=0;
    const upstream=http.createServer((_req,res)=>{requests++;res.writeHead(500).end();});
    const base=await listen(upstream),dir=await fs.mkdtemp(path.join(os.tmpdir(),"rh-archive-guard-"));
    const engine=createEngine({dirs:{dataDir:dir},comfyUrl:base});
    t.after(async()=>{engine.close();await close(upstream);await fs.rm(dir,{recursive:true,force:true});});
    const fp=createHash("sha256").update("fixture-key").digest("hex");
    engine.runningHub.setConfig({baseUrl:base,apiKey:"fixture-key"});
    for(const id of ["stopped","stale","changed-account","new-submission","cancelled"]){
        engine.tasks.create(id,"runninghub:h3",{},{});
        engine.tasks.addEvent(id,"submitted",{backend:"runninghub",taskId:"original",config:{baseUrl:base},credentialFingerprint:fp});
        engine.tasks.addEvent(id,"runninghub.output_ready",{taskId:"original"});
        if(id==="stopped")engine.tasks.addEvent(id,"local_engine.manual_stop",{});
        if(id==="stale")engine.tasks.addEvent(id,"submission_intent",{provider:"runninghub",outcome:"unknown"});
        if(id==="new-submission")engine.tasks.addEvent(id,"submitted",{backend:"runninghub",taskId:"different",config:{baseUrl:base},credentialFingerprint:fp});
        engine.tasks.update(id,{status:id==="cancelled"?"cancelled":"failed",result:{runningHubArchiveRecovery:{attempts:0,nextAt:Date.now()+150}}});
    }
    for(const id of ["stopped","stale","new-submission","cancelled"])assert.equal(engine.runningHub.recoverArchive(id).status,"noop");
    engine.runningHub.recover();
    engine.runningHub.setConfig({apiKey:"changed-key"});
    await sleep(300);
    assert.equal(requests,0);
    assert.equal((engine.tasks.get("changed-account")?.result?.runningHubArchiveRecovery as any).attempts,0);
});

test("cancel during original archive download must not cancel the remote render or publish late media",async t=>{
    let base="", started=false, release!:()=>void;
    const hold=new Promise<void>(r=>release=r),wire:string[]=[];
    const upstream=http.createServer(async(req,res)=>{
        wire.push(req.method+" "+req.url);
        if(req.url==="/openapi/v2/query")res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({code:0,taskId:"original",status:"SUCCESS",results:[{nodeId:"1",url:base+"/file.png"}]}));
        else if(req.url==="/file.png"){started=true;await hold;res.writeHead(200,{"content-type":"image/png"}).end(png);}
        else res.writeHead(400).end();
    });
    base=await listen(upstream);const dir=await fs.mkdtemp(path.join(os.tmpdir(),"rh-archive-cancel-"));
    const engine=createEngine({dirs:{dataDir:dir},comfyUrl:base});
    t.after(async()=>{release();engine.close();await close(upstream);await fs.rm(dir,{recursive:true,force:true});});
    engine.runningHub.setConfig({baseUrl:base,apiKey:"fixture-key"});
    engine.tasks.create("old","runninghub:h3",{},{});
    engine.tasks.addEvent("old","submitted",{backend:"runninghub",taskId:"original",config:{baseUrl:base},credentialFingerprint:createHash("sha256").update("fixture-key").digest("hex")});
    engine.tasks.addEvent("old","runninghub.output_ready",{taskId:"original"});
    engine.tasks.update("old",{status:"failed",result:{runningHubArchiveRecovery:{attempts:0,nextAt:Date.now()+10}}});
    engine.runningHub.recover();
    await wait(()=>started);
    engine.runningHub.cancel("old");release();
    await wait(()=>!engine.runningHub.owns("old"));
    assert.equal(engine.tasks.get("old")?.status,"cancelled");
    assert.equal(engine.tasks.events("old").some(e=>e.type==="result"),false);
    assert.ok(wire.every(w=>w==="POST /openapi/v2/query"||w==="GET /file.png"));
});
