import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtempSync,rmSync} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {setTimeout as sleep} from "node:timers/promises";
import {createEngine} from "./engine.js";
import {advance,nativeCancelled,observationPolicy} from "../runtime/tela-observation.js";

test("a long verified original keeps progressing past 60 minutes; elapsed time and regressions cannot extend the watch",()=>{
    const old={at:1000,stage:"queued",percent:0,preview:-1};
    const running=advance(old,{status:"in_progress",progress:0},70000);
    assert.equal(running.at,70000);
    let watch=running;
    for(let step=1;step<=24;step++)watch=advance(watch,{status:"in_progress",progress:step*2},70000+step*3*60_000);
    assert.ok(watch.at>3600_000);
    assert.equal(advance(watch,{status:"queued",progress:1},watch.at+900000).at,watch.at);
    assert.equal(advance(watch,{status:"in_progress",progress:48,preview_seq:17},watch.at+50000).at,watch.at+50000);
    assert.ok(nativeCancelled({status:"failed",error:{message:"cancelled"}}));
    assert.ok(!nativeCancelled({status:"failed",error:{message:"checkpoint cancelled.bin missing"}}));
    assert.equal(observationPolicy({stallLimitMs:10,stallWarnMs:15}).stallLimitMs,15);
});

test("SQLite restart retains a plateau, automatically revisits legacy hour timeouts, and never refills a spent read budget",async t=>{
    const dir=mkdtempSync(path.join(os.tmpdir(),"tela-durable-watch-"));
    const seen:string[]=[];
    let late="missing";
    const mp4=Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex");
    const server=http.createServer((req,res)=>{
        seen.push(req.method+" "+req.url);
        const send=(code:number,x:unknown)=>res.writeHead(code,{"content-type":"application/json"}).end(JSON.stringify(x));
        if(req.url==="/health")return send(200,{ok:true,ready:true,jobs_queued:0,jobs_in_progress:2});
        const id=req.url?.split("/")[3];
        if(!id||req.method!=="GET")return send(405,{});
        if(req.url?.endsWith("/content")){if(id==="legacy" && late==="done")return res.writeHead(200,{"content-type":"video/mp4"}).end(mp4);return send(404,{});}
        if(id==="legacy")return send(404,{});
        return send(200,{id,status:"in_progress",progress:49});
    });
    server.listen(0,"127.0.0.1");await once(server,"listening");
    const url="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const opts={dirs:{dataDir:dir},tela:{url,observation:{pollMs:10,stallWarnMs:100,stallLimitMs:10*60_000,lateDelaysMs:[60,100]}}};
    let e=createEngine(opts);
    t.after(async()=>{e.close();server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(dir,{recursive:true,force:true});});
    const seed=(id:string,state:"failed"|"running",error?:string)=>{
        e.tasks.create(id,"tela:video",{},{});
        e.tasks.addEvent(id,"submitted",{provider:"tela",taskId:id,origin:url+"/v1/videos"});
        e.tasks.update(id,{status:state,progress:.49,error,result:state==="running"?{telaReceiptWatch:{at:Date.now()-70*60_000,stage:"in_progress",percent:49,preview:-1}}:null});
    };
    seed("plateau","running"); seed("legacy","failed","Tela 等待超时；原任务 legacy 可能仍在执行，请先检查 Tela 队列");
    seed("real-failure","failed","Tela 生成失败：GPU 初始化失败");
    const until=async(check:()=>boolean)=>{for(let i=0;i<220;i++){if(check())return;await sleep(12);}assert.fail("timed out");};
    e.close();e=createEngine(opts);late="done";e.tela!.recover();
    await until(()=>e.tasks.get("legacy")!.status==="succeeded");
    await until(()=>e.tasks.get("plateau")!.result?.telaObservationArchived===true);
    await until(()=>(e.tasks.get("plateau")!.result?.telaRecovery as any)?.attempts===2
        && seen.filter(x=>x.includes("/plateau")).length>=3);
    assert.ok(!seen.some(x=>x.includes("real-failure")||x.startsWith("POST ")));
    e.close();e=createEngine(opts);
    const before=seen.filter(x=>x.includes("/plateau")).length;
    e.tela!.recover();await sleep(220);
    assert.equal(seen.filter(x=>x.includes("/plateau")).length,before);
    assert.equal(e.tasks.get("legacy")!.result?.remoteTaskId,"legacy");
    assert.equal(e.tasks.get("real-failure")!.error,"Tela 生成失败：GPU 初始化失败");
});
