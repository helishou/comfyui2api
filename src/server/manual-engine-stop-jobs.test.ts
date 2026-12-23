import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { beginManualJobStop } from "./manual-engine-stop-jobs.js";
import { captureManualStopFence, pinLocalTask } from "../runtime/manual-stop-fence.js";

test("local manual shutdown commits exactly its scoped live rows and logs, not another server or an old instance", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "manual-stop-ledger-"));
    const opts = {dirs: {dataDir, mediaDir:path.join(dataDir, "media")}, databaseFile:path.join(dataDir, "test.sqlite")};
    const e = createEngine(opts);
    const local = "http://127.0.0.1:8188", other = "http://127.0.0.1:9999";
    try {
        for(let i=0;i<106;i++) {
            const id = "selected-"+i; e.tasks.create(id, "workflow", {}, {}); pinLocalTask(e.tasks,id,"comfyui",local);
        }
        for (const [id, kind] of [["old","tela:video"],["external","workflow"],["unattributed","workflow"],["paid","runninghub:workflow"],["legitimate","tela:video"],["done","workflow"],["race","workflow"]]) {
            e.tasks.create(id,kind,{},{});e.tasks.update(id,{status:"running"});
        }
        pinLocalTask(e.tasks,"old","tela","http://127.0.0.1:8765","earlier");
        pinLocalTask(e.tasks,"legitimate","tela","http://127.0.0.1:8765","current");
        e.tasks.addEvent("external","submitted",{promptId:"p",comfyUrl:other});
        e.tasks.addEvent("done","h3_queued",{provider:"local",comfyUrl:local}); e.tasks.update("done",{status:"succeeded"});
        e.tasks.addEvent("race","submitted",{promptId:"p",comfyUrl:local});
        e.persistence.createGenerationLog({runtimeTaskId:"selected-13",status:"running",platform:"workflow",projectId:"test",durationMs:0,references:[],inputCounts:{},outputs:[],params:{},startedAt:new Date().toISOString()});
        const prior = captureManualStopFence(e.tasks,"comfyui",local);
        const ticket = beginManualJobStop(e,"comfyui","http://localhost:8188");
        assert.throws(prior,/关闭/);
        e.tasks.update("race",{status:"succeeded",result:{kept:true}});
        assert.equal(ticket.onStopped(),106);assert.equal(ticket.onStopped(),0);assert.throws(prior,/关闭/);
        captureManualStopFence(e.tasks,"comfyui",local)();
        const independent = beginManualJobStop(e,"tela","http://127.0.0.1:8765","current");
        // Process watcher retires the same original receipt between signal and exit proof.
        e.tasks.update("legitimate",{status:"failed",result:{remoteTaskId:"original",telaObservationArchived:true,telaRecovery:{nextAt:1234}}});
        assert.equal(independent.onStopped(),1);
        assert.equal(e.tasks.get("legitimate")?.result?.remoteTaskId,"original");
        assert.equal(e.tasks.get("legitimate")?.result?.telaRecovery,null);
        assert.equal(e.tasks.get("legitimate")?.status,"cancelled");
        assert.equal(e.persistence.listGenerationLogs({runtimeTaskId:"selected-13",limit:1})[0].status,"cancelled");
        assert.deepEqual(e.tasks.get("race")?.result,{kept:true});
        for (const id of ["paid","external","old","unattributed"]) assert.equal(e.tasks.get(id)?.status,"running",id);
        assert.equal(e.tasks.get("done")?.status,"succeeded");
        assert.equal(e.tasks.events("selected-13").filter(evt=>evt.type==="local_engine.manual_stop").length,1);
        const old = captureManualStopFence(e.tasks,"comfyui",local);
        const failed = beginManualJobStop(e,"comfyui",local); failed.abort(); old();
    } finally {e.close();}
    const reopened=createEngine(opts);
    try {
        assert.equal(reopened.tasks.update("selected-13",{status:"succeeded",result:{late:true}}).status,"cancelled");
        assert.equal(reopened.tasks.get("selected-13")?.result,null);
    } finally {reopened.close();fs.rmSync(dataDir,{force:true,recursive:true});}
});

test("stopping a real pending Tela submission detaches it without provider DELETE or a second POST; new request runs",async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"manual-stop-tela-"));
    let posts=0,deletes=0;
    let ack!:()=>void;
    const accepted=new Promise<void>(resolve=>{ack=resolve;});
    let release!:()=>void;
    const delayed=new Promise<void>(resolve=>{release=resolve;});
    const server=http.createServer(async(req,res)=>{
        res.setHeader("content-type","application/json");
        if(req.method==="POST") {
            const n=++posts;await new Promise<void>(r=>{req.resume();req.on("end",r);});
            if(n===1){ack();await delayed;}
            res.end(JSON.stringify({id:"v-"+n,status:"queued"})); return;
        }
        if(req.method==="DELETE")deletes++;
        res.end(JSON.stringify({id:"v-2",status:"failed",error:"test-complete"}));
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const base="http://127.0.0.1:"+(server.address() as import("node:net").AddressInfo).port;
    const e=createEngine({dirs:{dataDir,mediaDir:path.join(dataDir,"media")},databaseFile:":memory:",tela:{url:base}});
    try{
        const t=e.tela!.run({prompt:"sample"});await accepted;
        const ticket=beginManualJobStop(e,"tela",base);
        assert.throws(()=>e.tela!.run({prompt:"during stop"}),/关闭/);
        assert.equal(ticket.onStopped(),1);
        release();await sleep(30);
        assert.equal(e.tasks.get(t.id)?.status,"cancelled");
        assert.equal(posts,1);assert.equal(deletes,0);
        e.tela!.recover();await sleep(15);assert.equal(posts,1);
        const next=e.tela!.run({prompt:"new user request"});
        for(let i=0;i<100&&e.tasks.get(next.id)?.status!=="failed";i++)await sleep(10);
        assert.equal(e.tasks.get(next.id)?.status,"failed");assert.equal(posts,2);
        assert.equal(e.tasks.get(t.id)?.status,"cancelled");
    }finally{release();e.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));fs.rmSync(dataDir,{force:true,recursive:true});}
});

test("ComfyUI close during creation releases the exact old task before it can reach /prompt", async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"manual-stop-comfy-"));
    let posts=0;
    const server=http.createServer((req,res)=>{if(req.method==="POST")posts++;res.writeHead(500);res.end();});
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const base="http://127.0.0.1:"+(server.address() as import("node:net").AddressInfo).port;
    const engine=createEngine({dirs:{dataDir,mediaDir:path.join(dataDir,"media")},databaseFile:":memory:",comfyUrl:base});
    let wake!:()=>void;
    const release=new Promise<void>(r=>{wake=r;});
    try{
        const old=engine.bridge.run("z-image",{prompt:"test"},{},base,"before-close",()=>release);
        assert.equal(engine.tasks.get("before-close")?.status,"queued");
        assert.equal(beginManualJobStop(engine,"comfyui",base).onStopped(),1);
        wake();await assert.rejects(old,/关闭/);
        assert.equal(engine.tasks.get("before-close")?.status,"cancelled");
        assert.equal((await engine.bridge.reclaim("before-close")).status,"noop");
        assert.equal(posts,0);
    }finally{wake();engine.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));fs.rmSync(dataDir,{recursive:true,force:true});}
});
