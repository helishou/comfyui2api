import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

const listen = (s: http.Server) => new Promise<string>((done, fail) => s.once("error", fail).listen(0,"127.0.0.1",
    () => done("http://127.0.0.1:" + (s.address() as {port:number}).port)));
const close = (s: http.Server) => new Promise<void>(done => { s.close(() => done()); s.closeAllConnections(); });
async function freeUrl() { const s = http.createServer(); const url = await listen(s); await close(s); return url; }
async function wait<T>(sample: () => Promise<T | false | undefined>, label: string, timeout = 6500) {
    const end = Date.now()+timeout;
    do { const value = await sample(); if(value) return value; await sleep(10); } while(Date.now() < end);
    throw new Error("Timed out: "+label);
}
// Real timers, real HTTP and temporary SQLite. Only policy durations are shortened.
const policy = {pollMs:25,statusTimeoutMs:180,firstRetryMs:35,retryMs:35,minUnavailableMs:460,
    stallWarnMs:120,stallLimitMs:850,probeMs:100,lateDelaysMs:[100,200,500]};
async function client(t: TestContext, upstream:string, timing = policy, dir?: string) {
    const root = dir ?? await fs.mkdtemp(path.join(os.tmpdir(),"tela-watch-http-"));
    const options = {dirs:{dataDir:root},comfyUrl:await freeUrl(),tela:{url:upstream,observation:timing}};
    let engine = createEngine(options), server = createEngineServer(engine,{token:"fixture-only"}), base = await listen(server);
    const reopen = async () => {
        await close(server); engine.close(); engine = createEngine(options);
        server = createEngineServer(engine,{token:"fixture-only"}); base = await listen(server); engine.tela!.recover();
    };
    t.after(async () => { await close(server); engine.close(); if (!dir) await fs.rm(root,{recursive:true,force:true}); });
    const api = async (route:string, json?:unknown) => {
        const res = await fetch(base+route,{method:json===undefined?"GET":"POST",headers:{authorization:"Bearer fixture-only","content-type":"application/json"},
            ...(json!==undefined?{body:JSON.stringify(json)}:{}),signal:AbortSignal.timeout(5000)});
        const data = await res.json(); assert.ok(res.ok, route+": "+res.status+" "+JSON.stringify(data)); return data;
    };
    const submit = async (prompt:string) => (await api("/v1/videos",{model:"tela-h3",prompt,preview:true})).id as string;
    const video = (id:string) => api("/v1/videos/"+id);
    const run = (id:string) => api("/api/runs/"+encodeURIComponent("task:"+id));
    const events = (id:string, type:string) => engine.tasks.events(id).filter(e => e.type===type);
    return {engine,dbTask:(id:string)=>engine.tasks.get(id),reopen,api,submit,video,run,events};
}

const sample = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex");
type Mode = "steady" | "slow-status" | "preview" | "done" | "failed" | "cancelled" | "native-cancel" | "outage" | "missing" | "late" | "wrong-id" | "done-bad-content" | "failed-content";
async function fixture(t:TestContext, timing = policy) {
    const wire: Array<{method:string;route:string;mode:Mode;at:number}> = [];
    const remote = "original-opaque-uid";
    let mode:Mode="steady", sequence=1, elapsed=0;
    const upstream = http.createServer((req,res) => {
        const method=String(req.method),route=String(req.url).split("?")[0];
        wire.push({method,route,mode,at:Date.now()}); req.resume();
        const json=(code:number,value:unknown)=>res.writeHead(code,{"content-type":"application/json"}).end(JSON.stringify(value));
        if(route==="/health")return json(mode==="outage"?503:200,{ok:true,ready:true,jobs_queued:0,jobs_in_progress:mode==="missing"?0:1});
        if(route==="/v1/videos"&&method==="POST")return json(202,{id:remote,status:"queued"});
        if(route==="/v1/videos")return json(200,{object:"list",data:[{id:remote,status:"in_progress"}],has_more:false});
        if(route==="/v1/videos/"+remote+"/content"){
            if(mode==="done-bad-content")return json(403,{error:"fixture archive denied"});
            if(mode==="done"||mode==="late"||mode==="failed-content")return res.writeHead(200,{"content-type":"video/mp4"}).end(sample);
            return json(mode==="outage"?503:404,{});
        }
        if(route!=="/v1/videos/"+remote)return json(404,{});
        if(mode==="outage")return json(503,{});
        if(mode==="missing"||mode==="late")return json(404,{});
        if(mode==="slow-status"){
            const handle=setTimeout(()=>{if(!res.destroyed)json(200,{id:remote,status:"in_progress",progress:65});},260);
            res.once("close",()=>clearTimeout(handle));return;
        }
        const status=mode==="done"||mode==="wrong-id"||mode==="done-bad-content"?"completed":mode==="failed-content"?"failed":mode==="native-cancel"?"failed":mode==="failed"||mode==="cancelled"?mode:"in_progress";
        return json(200,{id:mode==="wrong-id"?"not-ours":remote,status,progress:42,elapsed_s:++elapsed,preview_seq:mode==="preview"?++sequence:sequence,
            ...(mode==="failed"?{error:{message:"fixture checkpoint unavailable"}}:mode==="native-cancel"?{error:{code:"server_error",message:"cancelled"}}:{})});
    });
    const base = await listen(upstream);
    t.after(()=>close(upstream));
    const x = await client(t,base,timing);
    const set = (next:Mode) => {mode=next;};
    const checks=(m:Mode)=>wire.filter(w=>w.route==="/v1/videos/"+remote&&w.mode===m);
    const onePost=()=>assert.deepEqual(wire.filter(w=>w.method==="POST").map(w=>w.route),["/v1/videos"]);
    return {...x,set,wire,remote,checks,onePost};
}

test("Tela with a flat percentage can emit a warning and finish normally; preview sequence advances keep a real slow render alive",async t=>{
    const x=await fixture(t);
    const id=await x.submit("slow sampler");
    await wait(async()=>x.events(id,"tela.status_stalled")[0],"soft stall warning");
    assert.equal((await x.video(id)).status,"in_progress");
    assert.equal((await x.run(id)).status,"running");
    x.set("preview");
    await wait(async()=>{const seen=x.checks("preview");return seen.length>1&&seen.at(-1)!.at-seen[0].at>policy.stallLimitMs+200;},"fresh samples for longer than hard deadline");
    assert.equal((await x.video(id)).status,"in_progress"); assert.equal(x.events(id,"tela.observation_archived").length,0);
    x.set("done"); await wait(async()=>(await x.video(id)).status==="completed","successful original output");
    assert.equal(x.events(id,"tela.output_ready")[0].payload.taskId,x.remote); x.onePost();
});

test("transient missing record, wrong job and transport errors recover by the same receipt without downloading a different result",async t=>{
    const x=await fixture(t,{...policy,minUnavailableMs:1500,stallLimitMs:3000});
    const id=await x.submit("recover after read outage");
    await wait(async()=>x.checks("steady").length>=1,"first progress");
    for(const mode of ["missing","outage","wrong-id"] as const) {
        x.set(mode); await wait(async()=>x.checks(mode).length>=1,mode+" read");
        assert.equal((await x.video(id)).status,"in_progress");
        x.set("steady"); const n=x.checks("steady").length;
        await wait(async()=>x.checks("steady").length>n,"original task visible again");
    }
    assert.equal(x.wire.filter(r=>r.mode==="wrong-id"&&r.route.endsWith("/content")).length,0);
    x.set("done"); await wait(async()=>(await x.video(id)).status==="completed","original video");
    assert.ok(x.events(id,"tela.status_reachable").length>0);
    assert.equal(x.events(id,"tela.observation_archived").length,0); x.onePost();
});

test("continued missing record and missing output archive observation only; a later exact MP4 is recovered without a POST",async t=>{
    const x=await fixture(t);
    const id=await x.submit("late MP4 after upstream eviction");
    await wait(async()=>x.checks("steady").length>0,"initial original progress");
    x.set("missing"); await wait(async()=>x.checks("missing").length>0,"first 404");
    assert.equal((await x.video(id)).status,"in_progress","one missing status+content pair is not terminal");
    const archived=await wait(async()=>{const row=await x.video(id);return row.error?.code==="tela_observation_archived"&&row;},"bounded unknown-remote archive");
    assert.equal(archived.status,"failed"); assert.ok(x.checks("missing").length>=3);
    assert.equal(x.events(id,"tela.observation_archived").length,1);
    assert.equal(x.engine.tasks.get(id)?.result?.remoteTaskId,x.remote);
    x.set("late"); await wait(async()=>x.dbTask(id)?.status==="succeeded","exact late MP4 without a client polling");
    assert.equal(x.engine.tasks.get(id)?.status,"succeeded");
    assert.ok(x.wire.some(r=>r.mode==="late"&&r.route==="/v1/videos/"+x.remote+"/content"));
    x.onePost();
});

for(const wireState of ["failed","cancelled","native-cancel"] as const){
    const state=wireState==="native-cancel"?"cancelled":wireState;
    test("explicit "+wireState+" from original task remains terminal, distinct from lost observation",async t=>{
        const x=await fixture(t); const id=await x.submit("actual terminal receipt");
        await wait(async()=>x.checks("steady").length>0,"original status");
        x.set(wireState);
        await wait(async()=>x.engine.tasks.get(id)?.status===state,"stored "+state);
        const video=await x.video(id); assert.equal(video.status,"failed"); assert.notEqual(video.error?.code,"tela_observation_archived");
        if(state==="failed")assert.match(video.error.message,/fixture checkpoint unavailable/);
        assert.equal((await x.run(id)).status,state); assert.equal(x.events(id,"tela.observation_archived").length,0);
        assert.ok(x.wire.every(w=>!w.route.endsWith("/content"))); x.onePost();
    });
}

test("elapsed wall time alone is not sampler progress: stalled job becomes locally unknown without cancelling upstream",async t=>{
    const x=await fixture(t); const id=await x.submit("elapsed increases but sampler stays fixed");
    await wait(async()=>x.events(id,"tela.status_stalled").length>0,"warning");
    assert.equal((await x.run(id)).status,"running");
    const archived=await wait(async()=>{const row=await x.video(id);return row.error?.code==="tela_observation_archived"&&row;},
        "no-evidence observer retirement");
    assert.equal(archived.status,"failed");
    assert.equal(x.engine.tasks.get(id)?.result?.remoteTaskId,x.remote);
    assert.ok(x.wire.every(w=>w.method!=="DELETE")); x.onePost();
});

const fakeProcess = String.raw`const fs=require("node:fs"),http=require("node:http");
const emit=(event,extra={})=>fs.appendFileSync("trace",JSON.stringify({event,pid:process.pid,...extra})+"\n");
const key=process.env.TELA_API_KEY,originalId="adapter-restarts-id-at-one";
let prompt,status="in_progress";
const server=http.createServer(async(req,res)=>{
    const json=(code,v)=>res.writeHead(code,{"content-type":"application/json"}).end(JSON.stringify(v)),route=String(req.url).split("?")[0];
    if(route==="/health")return json(200,{ok:true,ready:true,jobs_queued:0,jobs_in_progress:prompt?1:0});
    if(key&&req.headers.authorization!=="Bearer "+key)return json(401,{});
    if(route==="/v1/videos"&&req.method==="POST"){let data="";for await(const c of req)data+=c;prompt=JSON.parse(data).prompt;
        emit("post",{prompt});return json(202,{id:originalId,status:"queued"});}
    if(route==="/v1/videos")return json(200,{object:"list",data:prompt?[{id:originalId,status}]:[],has_more:false});
    if(!prompt)return json(404,{});
    if(route==="/v1/videos/"+originalId+"/content"){
        emit("content",{prompt}); if(prompt!=="successor")return json(404,{});
        return res.writeHead(200,{"content-type":"video/mp4"}).end(Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex"));}
    if(route!=="/v1/videos/"+originalId)return json(404,{});
    emit("get",{prompt});return json(200,{id:originalId,status:prompt==="successor"?"completed":status,progress:61});
});
server.listen(Number(process.argv[process.argv.indexOf("--listen")+1].split(":").at(-1)),"127.0.0.1",()=>emit("ready"));
setInterval(()=>{if(fs.existsSync("stop-fixture"))process.exit(0); if(prompt==="original"&&fs.existsSync("crash")){emit("crash");process.exit(63);}},10);
setTimeout(()=>process.exit(70),30000).unref();`;

test("a real managed child exit releases only its original observer; replacement reusing the native ID cannot fill the old task",
    {skip:process.platform==="win32"?"POSIX managed-process fixture; Windows is not verified":false},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"tela-watch-crash-")), upstream=await freeUrl(), exe=path.join(root,"tela");
    await fs.symlink(process.execPath,exe); await fs.writeFile(path.join(root,"serve"),fakeProcess);
    const trace=async():(Promise<Array<{event:string;pid:number;prompt?:string}>>) =>
        (await fs.readFile(path.join(root,"trace"),"utf8").catch(()=>"")).split("\n").filter(Boolean).map(l=>JSON.parse(l));
    const env:Record<string,string|undefined>={COMFYUI2API_LAUNCH_TELA_EXE:exe, COMFYUI2API_LAUNCH_ON_DEMAND:"1",COMFYUI2API_LAUNCH_TIMEOUT_MS:"6000",
        COMFYUI2API_LAUNCH_TELA_ARGS:undefined,COMFYUI2API_TELA_SHARED:undefined,COMFYUI2API_TELA_API_KEY:undefined,TELA_API_KEY:undefined};
    const originals=Object.keys(env).map(k=>[k,process.env[k]] as const);
    for(const [k,v] of Object.entries(env)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    t.after(async()=>{
        await fs.writeFile(path.join(root,"stop-fixture"),"ok");
        await wait(async()=>(await trace()).filter(e=>e.event==="ready").every(e=>{try{process.kill(e.pid,0);return false;}catch{return true;}}),"fixture cleanup");
        for(const [k,v]of originals){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    });
    // Exit evidence must finish promptly even when normal missing-observation timeouts are deliberately very long.
    const x=await client(t,upstream,{...policy,minUnavailableMs:120000,stallWarnMs:120000,stallLimitMs:240000},root);
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const old=await x.submit("original");
    await wait(async()=>(await trace()).some(e=>e.event==="get"&&e.prompt==="original"),"original job status");
    const nativeId=x.events(old,"submitted")[0]?.payload.taskId;
    assert.equal(nativeId,"adapter-restarts-id-at-one");
    await fs.writeFile(path.join(root,"crash"),"1");
    const archived=await wait(async()=>{const row=await x.video(old);return row.error?.code==="tela_observation_archived"&&row;},
        "proven original child exit",3500);
    assert.equal(archived.status,"failed");assert.equal(x.engine.tasks.get(old)?.result?.remoteTaskId,nativeId);
    const next=await x.submit("successor");
    assert.notEqual(next,old);await wait(async()=>(await x.video(next)).status==="completed","successor artifact");
    assert.equal(x.events(next,"submitted")[0]?.payload.taskId,nativeId);
    await sleep(1000);
    assert.equal((await x.video(old)).error?.code,"tela_observation_archived");
    assert.equal(x.engine.tasks.get(old)?.result?.media,undefined);
    assert.equal((await x.run(old)).canReclaim,false);
    assert.equal((await x.api("/api/tasks/"+old+"/reclaim",{})).reclaim.status,"noop");
    const tr=await trace(), posts=tr.filter(e=>e.event==="post");
    assert.deepEqual(posts.map(e=>e.prompt),["original","successor"]);assert.notEqual(posts[0].pid,posts[1].pid);
    assert.equal(tr.filter(e=>e.event==="content"&&e.pid===posts[1].pid).length,1,"only successor downloaded from replacement");
});

test("gateway restart resumes a bounded archived-receipt check without any client read or fresh generation",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[350,500]});
    const id=await x.submit("recover archived work across gateway restart");
    await wait(async()=>x.checks("steady").length>0,"initial progress"); x.set("missing");
    await wait(async()=>x.dbTask(id)?.result?.telaObservationArchived===true,"persisted archive");
    const saved=x.dbTask(id)?.result?.telaRecovery as {nextAt:number;attempts:number};
    assert.ok(saved.nextAt>0);assert.equal(saved.attempts,0);
    await x.reopen(); x.set("late");
    await wait(async()=>x.dbTask(id)?.status==="succeeded","automatic recovery after reopen");
    assert.equal((await x.video(id)).status,"completed");
    assert.equal(x.dbTask(id)?.result?.remoteTaskId,x.remote);x.onePost();
});


test("confirmed completion with inaccessible content survives gateway restart and stale failure without another generation",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[500,800]});
    const id=await x.submit("completed but archive denied");
    await wait(async()=>x.checks("steady").length>0,"original status");
    x.set("done-bad-content");
    await wait(async()=>x.dbTask(id)?.result?.telaOutputReady===true,"durable completed archive failure");
    assert.equal(x.dbTask(id)?.status,"failed");
    assert.equal(x.events(id,"tela.output_ready").length,1);
    const video=await x.video(id);
    assert.equal(video.error.code,"generation_archive_pending");
    assert.match(video.error.message,/已确认生成成功/);
    assert.match(video.error.message,/HTTP 403.*需要 MP4/);
    await x.reopen(); x.set("failed-content");
    await wait(async()=>x.dbTask(id)?.status==="succeeded","original MP4 recovered despite stale failed status");
    assert.equal(x.checks("failed-content").length,0,"known completion probes content only");
    assert.equal(x.dbTask(id)?.result?.remoteTaskId,x.remote);
    assert.equal(x.dbTask(id)?.result?.telaObservationArchived,undefined);
    assert.equal((await x.video(id)).status,"completed");x.onePost();
});

test("legacy normal failed row with recorded provider completion is recovered on startup without new inference",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[300,800]});
    const id=await x.submit("legacy archive failure");
    await wait(async()=>x.checks("steady").length>0,"original status");
    x.set("done-bad-content");
    await wait(async()=>x.dbTask(id)?.result?.telaOutputReady===true,"confirmed completion");
    // An older build persisted a generic generation failure, no recovery flags.
    x.engine.tasks.update(id,{status:"failed",error:"legacy archive failure",result:null});
    x.set("done");
    await x.reopen();
    await wait(async()=>x.dbTask(id)?.status==="succeeded","legacy archive recovered on startup");
    assert.equal(x.events(id,"tela.output_ready").length,1);
    assert.equal(x.dbTask(id)?.result?.remoteTaskId,x.remote);x.onePost();
});

test("local archive write failure only retries downloading the original completed movie",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[250,500]});
    const original=x.engine.media.storeStream.bind(x.engine.media);
    let localWrites=0;
    x.engine.media.storeStream=async (...args)=>{
        localWrites++;
        if(localWrites===1) {
            args[0].destroy();
            throw new Error("fixture disk full");
        }
        return original(...args);
    };
    const id=await x.submit("disk was briefly full");
    await wait(async()=>x.checks("steady").length>0,"original progress");
    x.set("done");
    await wait(async()=>x.dbTask(id)?.result?.telaOutputReady===true,"local archive failure stored");
    assert.match(x.dbTask(id)?.error??"",/已确认生成成功/);
    await wait(async()=>x.dbTask(id)?.status==="succeeded","local archive recovered");
    assert.ok(localWrites>=2);
    assert.equal(x.dbTask(id)?.result?.remoteTaskId,x.remote);
    x.onePost();
});

test("manual reclaim after exhausted archive horizon uses exact completed receipt only",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[75]});
    const id=await x.submit("archive remains temporarily unavailable");
    await wait(async()=>x.checks("steady").length>0,"initial progress");
    x.set("done-bad-content");
    await wait(async()=>{const r=x.dbTask(id)?.result?.telaRecovery as any;return r?.attempts===1&&r?.nextAt===null;},"bounded archive recovery exhausted");
    // Wait until the single pending GET completes, then explicitly recheck.
    await wait(async()=>x.wire.filter(r=>r.mode==="done-bad-content"&&r.route.endsWith("/content")).length>=2,"automatic content recheck");
    await sleep(100);
    const exhausted=x.dbTask(id)?.result?.telaRecovery;
    x.set("failed-content");
    const reclaim=await x.api("/api/tasks/"+id+"/reclaim",{});
    assert.deepEqual(reclaim.reclaim,{status:"running",remoteTaskId:x.remote});
    await wait(async()=>x.dbTask(id)?.status==="succeeded","manually reclaimed completed output");
    assert.ok(exhausted && (exhausted as any).attempts===1);
    assert.equal(x.checks("failed-content").length,0);
    assert.equal((await x.api("/api/tasks/"+id+"/reclaim",{})).reclaim.status,"noop");
    x.onePost();
});

test("manual Tela reclaim cannot retrieve cancelled or provider-failed work without completion evidence",async t=>{
    const x=await fixture(t);
    const id=await x.submit("provider failed");
    await wait(async()=>x.checks("steady").length>0,"initial status");x.set("failed");
    await wait(async()=>x.dbTask(id)?.status==="failed","provider failure");
    assert.equal((await x.api("/api/tasks/"+id+"/reclaim",{})).reclaim.status,"noop");
    x.engine.tasks.cancel(id);
    assert.equal((await x.api("/api/tasks/"+id+"/reclaim",{})).reclaim.status,"noop");
    assert.ok(x.wire.every(r=>!r.route.endsWith("/content")));x.onePost();
});

test("slow status responses recover with a bounded adaptive read deadline without retiring the original",async t=>{
    const x=await fixture(t,{...policy,minUnavailableMs:1200,stallLimitMs:3000});
    const id=await x.submit("busy HTTP event loop");
    await wait(async()=>x.checks("steady").length>0,"initial original status");
    x.set("slow-status");
    await wait(async()=>x.dbTask(id)?.progress===.65,"slow progress received after the initial short deadline");
    assert.ok(x.events(id,"tela.status_unreachable").length>0);
    assert.ok(x.events(id,"tela.status_reachable").length>0);
    const checks=x.checks("slow-status").length;
    await wait(async()=>x.checks("slow-status").length>=checks+2,"stable slow polling");
    assert.equal(x.events(id,"tela.status_unreachable").length,1,"avoid repeatedly timing out a consistently busy listener");
    assert.equal(x.events(id,"tela.observation_archived").length,0);
    x.set("done");await wait(async()=>x.dbTask(id)?.status==="succeeded","original finished");x.onePost();
});

test("exhausted unknown receipt exposes manual recheck and recovers original completion without new inference",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[75]});
    const id=await x.submit("temporary disconnected listener");
    await wait(async()=>x.dbTask(id)?.progress===.42,"initial original progress");
    x.set("outage");
    await wait(async()=>{const w=x.dbTask(id)?.result?.telaRecovery as any;return w?.attempts===1&&w.nextAt===null;},"exhaustion");
    await sleep(100);
    assert.equal((await x.run(id)).canReclaim,true);
    x.set("done");
    assert.equal((await x.api("/api/tasks/"+id+"/reclaim",{})).reclaim.status,"running");
    await wait(async()=>x.dbTask(id)?.status==="succeeded","recovered old video");
    assert.equal(x.events(id,"tela.output_ready").length,1);x.onePost();
});

test("verified new progress during late review reactivates original observer and only posts once",async t=>{
    const x=await fixture(t,{...policy,lateDelaysMs:[200,500],stallLimitMs:1200});
    const id=await x.submit("resume old progress");
    await wait(async()=>x.dbTask(id)?.progress===.42,"initial original status");
    x.set("outage");
    await wait(async()=>x.dbTask(id)?.result?.telaObservationArchived===true,"bounded offline observer");
    x.set("preview");
    await wait(async()=>x.events(id,"tela.observation_resumed").length===1,"same receipt fresh preview");
    assert.equal(x.dbTask(id)?.status,"running");
    assert.equal(x.dbTask(id)?.result?.telaObservationArchived,false);
    x.set("done");await wait(async()=>x.dbTask(id)?.status==="succeeded","original finished after resume");x.onePost();
});
