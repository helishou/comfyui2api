import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after } from "node:test";
import { localEngineApi } from "./local-engines.js";
import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

const listen = (server: http.Server) => new Promise<string>(done => server.listen(0, "127.0.0.1",
    () => done("http://127.0.0.1:" + (server.address() as { port: number }).port)));
const close = (server: http.Server) => new Promise<void>(done => server.close(() => done()));
async function freeAddress() { const s = http.createServer(); const url = await listen(s); await close(s); return url; }
async function waitFor<T>(fn: () => Promise<T>) {
    for (let attempt=0; attempt < 160; attempt++) {
        const result=await fn();
        if (result) return result;
        await sleep(25);
    }
    throw Error("fixture did not settle");
}

const processCode = String.raw`
const http = require("node:http");
const fs = require("node:fs");
const tela = require("node:path").basename(process.argv[1]) === "serve";
const name = tela ? "tela" : "comfyui", args=process.argv.slice(2), opt=k=>args[args.indexOf(k)+1];
const port=Number(tela ? opt("--listen").split(":").at(-1) : opt("--port"));
const exists=k=>fs.existsSync(name+"."+k), log=k=>fs.appendFileSync(name+"."+k,"1\n");
const peer=name==="comfyui"?"tela":"comfyui";
if(fs.existsSync(peer+".pid")) try { process.kill(Number(fs.readFileSync(peer+".pid","utf8")),0); log("overlap"); } catch {}
fs.writeFileSync(name+".pid",String(process.pid));
log("starts");
const server=http.createServer((req,res)=>{
    const json=body=>res.end(JSON.stringify(body)), ready=exists("ready"), busy=exists("busy"), unknown=exists("unknown");
    if(req.url==="/system_stats") return ready?json({system:{},devices:[]}):res.writeHead(503).end();
    if(req.url==="/health") { log("health"); return json({ok:true,ready,...(unknown?{}:{jobs_queued:busy?1:0,jobs_in_progress:0})}); }
    if(req.url==="/queue") {
        log("queue-seen");
        return setTimeout(()=>json(unknown?{}:{queue_pending:busy?[[]]:[],queue_running:[]}),exists("delay")?350:0);
    }
    if(req.method==="POST" && (req.url==="/v1/videos" || req.url==="/prompt")) {
        log("submit");req.resume();return json(tela?{id:"v1"}:{prompt_id:"p1"});
    }
    if(tela) return json({status:"in_progress"});
    return json({});
});
if(exists("delayexit")) process.once("SIGTERM",()=>{log("term");server.close();setTimeout(()=>process.exit(0),500);});
if(exists("slowbind")) setTimeout(()=>server.listen(port,"127.0.0.1"),1500); else server.listen(port,"127.0.0.1");
setTimeout(()=>process.exit(0),30_000).unref();
`;

const roots: string[] = [];
// 统一在全部用例结束后清理：各用例可能另外创建引擎，必须在它们的 t.after 关闭之后
// 才能删除目录；Windows 上删除仍被 SQLite 打开的文件只会 EBUSY 重试。
after(async () => { for (const root of roots) await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
async function setup(t: import("node:test").TestContext, onDemand = false, passwordless = false, freshGuardMs = 0) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"local-engine-controls-")); roots.push(root);
    const comfy=await freeAddress(), tela=await freeAddress();
    const exe=path.join(root,process.platform==="win32"?"tela.exe":"tela");
    if(process.platform==="win32") await fs.copyFile(process.execPath,exe); else await fs.symlink(process.execPath,exe);
    for(const file of ["main.py","serve"]) await fs.writeFile(path.join(root,file),processCode);
    const env={COMFYUI2API_LAUNCH_ON_DEMAND:onDemand?"1":"0",COMFYUI2API_LAUNCH_TIMEOUT_MS:"6000",COMFYUI2API_FRESH_ENGINE_GUARD_MS:String(freshGuardMs),
        COMFYUI2API_LAUNCH_TELA_EXE:exe,COMFYUI2API_LAUNCH_COMFYUI_ROOT:root,COMFYUI2API_LAUNCH_COMFYUI_EXE:process.execPath};
    const prev=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]])); Object.assign(process.env,env);
    const engine=createEngine({dirs:{dataDir:root},comfyUrl:comfy,tela:{url:tela}});
    const server=createEngineServer(engine,passwordless ? {allowLocalEngineControl:true} : {token:"secret"});const url=await listen(server);
    const call=(route:string, data?:unknown, auth=passwordless?"":"Bearer secret", overrides: Record<string,string>={})=>fetch(url+route, {method:data===undefined?"GET":"POST",
        headers:{authorization:auth,"content-type":"application/json",...(passwordless?{"x-comfyui2api-local-engine":"1"}:{}),...overrides}, ...(data===undefined?{}:{body:JSON.stringify(data)})});
    const local=(driver:string, action:string, input:unknown={})=>call("/api/local-engines/"+driver+"/"+action,input);
    const read=(file:string)=>fs.readFile(path.join(root,file),"utf8").catch(()=>"");
    const status=async(driver:string)=>(await (await call("/api/local-engines")).json()).data.find((row: {driver:string})=>row.driver===driver);
    const flag=(name:string)=>fs.writeFile(path.join(root,name),"");
    const clear=(name:string)=>fs.rm(path.join(root,name),{force:true});
    t.after(async()=>{
        engine.close();
        for(const name of ["comfyui","tela"]){const pid=Number(await read(name+".pid"));if(pid>0)try{process.kill(pid)}catch{/* fixture gone */}}
        await close(server);
        for(const [k,v] of Object.entries(prev)){if(v===undefined) delete process.env[k];else process.env[k]=v;}
    });
    await fs.mkdir(path.join(root,"workflows"),{recursive:true});
    await fs.writeFile(path.join(root,"workflows","pipe.json"),'{"1":{"class_type":"SaveImage","inputs":{"filename_prefix":"x"}}}');
    createModel(engine, {name:"pipe.json",workflows:["pipe.json"]});
    return {engine,call,local,read,status,flag,clear,comfy,tela,url,root};
}

test("only exact managed child may stop; browser token and request shape unchanged",async t=>{
    const {engine,call,local,status,flag,comfy}=await setup(t);
    const independent=http.createServer((req,res)=>res.end(JSON.stringify(req.url==="/queue"
        ?{queue_pending:[],queue_running:[]}:{system:{},devices:[]})));
    const external=await listen(independent);t.after(()=>close(independent));
    engine.bridge.setUrl(external);
    const ext=await status("comfyui"); assert.equal(ext.phase,"online");assert.equal(ext.managed,false);
    assert.equal((await local("comfyui","stop",{instanceId:"external"})).status,409);
    assert.equal((await fetch(external+"/system_stats")).status,200);
    engine.bridge.setUrl(comfy);
    await flag("comfyui.ready");
    assert.equal((await local("comfyui","start")).status,200);
    const row=await waitFor(async()=>{const x=await status("comfyui");return x?.phase==="online"&&x});
    assert.equal(row.canStop,true);
    assert.equal((await call("/api/local-engines/comfyui/stop?token=secret",{instanceId:row.instanceId},"")).status,401);
    assert.equal((await local("comfyui","stop",{instanceId:row.instanceId,pid:1})).status,400);
    engine.bridge.setUrl(external);
    assert.equal((await local("comfyui","stop",{instanceId:row.instanceId})).status,409);
    assert.equal((await fetch(comfy+"/system_stats")).status,200);
    engine.bridge.setUrl(comfy);
    assert.equal((await local("comfyui","stop",{instanceId:row.instanceId})).status,200);
    await waitFor(async()=>(await status("comfyui")).phase==="offline");
    assert.equal((await local("comfyui","start")).status,200);
    const fresh=await waitFor(async()=>{const x=await status("comfyui");return x?.phase==="online"&&x});
    assert.notEqual(fresh.instanceId,row.instanceId);
    assert.equal((await local("comfyui","stop",{instanceId:row.instanceId})).status,409);
    assert.equal((await local("comfyui","stop",{instanceId:fresh.instanceId})).status,200);
});

test("a warming managed engine is not idle proof; real pending generation refuses ordinary stop",async t=>{
    const {engine,call,local,status,flag,clear,read}=await setup(t,true);
    await flag("tela.unknown");
    assert.equal((await local("tela","start")).status,200);
    const row=await waitFor(async()=>{const x=await status("tela");return x?.phase==="starting"&&x.managed&&x});
    assert.equal(row.canStop,false);
    const unknown=await local("tela","stop",{instanceId:row.instanceId});assert.equal(unknown.status,409);
    assert.equal((await unknown.json()).error.code,"local_engine_stop_unknown");
    await clear("tela.unknown");
    // /health during loading is not sufficient proof of drained engine resources,
    // even when queue counts are present. Only a ready engine is eligible.
    assert.equal((await status("tela")).canStop,false);
    await flag("tela.ready");
    await waitFor(async()=>(await status("tela")).canStop);
    await flag("tela.busy");
    const busy=await local("tela","stop",{instanceId:row.instanceId});assert.equal(busy.status,409);
    assert.equal((await busy.json()).error.code,"local_engine_stop_busy");
    await clear("tela.busy");
    await clear("tela.ready");
    const request=call("/v1/videos",{model:"tela-h3",prompt:"fixture"});
    await waitFor(async()=>(await status("tela")).stopReason?.includes("准备"));
    assert.equal((await local("tela","stop",{instanceId:row.instanceId})).status,409);
    assert.equal(await read("tela.submit"),"");
    await flag("tela.ready");
    assert.equal((await request).status,200);
    await waitFor(async()=>Boolean(await read("tela.submit")));
    assert.equal((await local("tela","stop",{instanceId:row.instanceId})).status,409);
    const task=engine.tasks.list()[0];
    engine.tasks.update(task.id,{status:"succeeded"});
    assert.equal((await local("tela","stop",{instanceId:row.instanceId})).status,200);
    await waitFor(async()=>(await status("tela")).phase==="offline");
    await clear("tela.ready");
    await local("tela","start");
    const again=await waitFor(async()=>{const x=await status("tela");return x.managed&&x.phase==="starting"&&x});
    assert.equal(again.canStop,false);
    await flag("tela.ready");
    await waitFor(async()=>(await status("tela")).canStop);
    assert.equal((await local("tela","stop",{instanceId:again.instanceId})).status,200);
    await waitFor(async()=>(await status("tela")).phase==="offline");
});

test("forced stop closes a busy or unknown-queue managed engine and settles its unfinished tasks",async t=>{
    const {engine,local,status,flag,clear}=await setup(t);
    await flag("tela.ready");await flag("tela.busy");
    assert.equal((await local("tela","start")).status,200);
    const row=await waitFor(async()=>{const x=await status("tela");return x.phase==="online"&&x});
    const task=engine.tasks.create("tela:video",{prompt:"fixture"},{seconds:5});
    engine.tasks.update(task.id,{status:"running",executor:"tela"});
    assert.equal((await status("tela")).canStop,false);
    assert.equal((await local("tela","stop",{instanceId:row.instanceId})).status,409);
    assert.equal((await local("tela","stop",{instanceId:row.instanceId,force:"yes"})).status,400);
    assert.equal((await local("tela","stop",{instanceId:row.instanceId,force:true})).status,200);
    await waitFor(async()=>(await status("tela")).phase==="offline");
    const settled=engine.tasks.get(task.id);
    assert.equal(settled?.status,"failed");
    assert.match(settled?.error??"",/强制关闭/);
    await clear("tela.busy");await flag("tela.unknown");
    assert.equal((await local("tela","start")).status,200);
    const again=await waitFor(async()=>{const x=await status("tela");return x.phase==="online"&&x});
    assert.equal((await local("tela","stop",{instanceId:again.instanceId})).status,409);
    assert.equal((await local("tela","stop",{instanceId:again.instanceId,force:true})).status,200);
    await waitFor(async()=>(await status("tela")).phase==="offline");
});

test("ordinary ComfyUI request cannot enter while managed stop is observing the queue",async t=>{
    const {call,local,status,flag,read}=await setup(t);
    await flag("comfyui.ready");
    await local("comfyui","start");
    const row=await waitFor(async()=>{const x=await status("comfyui");return x.phase==="online"&&x});
    await flag("comfyui.delay");
    const previous=await read("comfyui.queue-seen");
    const stopping=local("comfyui","stop",{instanceId:row.instanceId});
    await waitFor(async()=>(await read("comfyui.queue-seen")).length>previous.length);
    const generation=await call("/v1/videos",{model:"pipe.json",prompt:"fixture"});
    assert.equal(generation.status,409);
    assert.equal((await generation.json()).error.code,"local_engine_stopping");
    assert.equal((await stopping).status,200);
    assert.equal(await read("comfyui.submit"),"");
});

test("cancelling a managed launch during preflight does not spawn any process",async t=>{
    const {local,status,read}=await setup(t);
    const original=fs.mkdir;
    let hit=false;
    let unblock!: ()=>void;
    const hold=new Promise<void>(done=>{unblock=done});
    const mkdir=async (...args: Parameters<typeof fs.mkdir>)=>{
        if(String(args[0]).endsWith("engine-logs")){hit=true;await hold;}
        return original(...args);
    };
    fs.mkdir=mkdir as typeof fs.mkdir;
    const starting=local("comfyui","start");
    try {
        await waitFor(async()=>hit);
        const row=await status("comfyui"); assert.equal(row.phase,"starting");assert.equal(row.canStop,true);
        assert.equal((await local("comfyui","stop",{instanceId:row.instanceId})).status,200);
    } finally {
        fs.mkdir=original;unblock();
        assert.equal((await starting).status,200);
    }
    await waitFor(async()=>(await status("comfyui")).phase==="offline");
    assert.equal(await read("comfyui.pid"),"");
});

test("loopback console works without a token and starts only its own configured engines", async t => {
    const {call, local, status, flag, read, url} = await setup(t, true, true);
    const external = http.createServer((_req,res)=>res.end(JSON.stringify({ok:true,ready:true,jobs_queued:0,jobs_in_progress:0})));
    const externalUrl = await listen(external);
    t.after(()=>close(external));
    const name = "/api/local-engines";
    const start = name + "/comfyui/start";
    assert.equal((await fetch(url + name)).status, 200);
    assert.equal((await fetch(url + start, {method:"POST"})).status, 403);
    for (const headers of [{origin:externalUrl}, {"sec-fetch-site":"same-site"}, {"x-forwarded-for":"127.0.0.1"}] as Record<string,string>[]) {
        assert.equal((await call(start, {}, "", headers)).status, 403);
    }
    const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
        const req = http.request(url + start, {method:"POST", headers:{host:"other.example","x-comfyui2api-local-engine":"1"}},
            res=>{res.resume(); resolve(res.statusCode);});
        req.on("error",reject).end();
    });
    assert.equal(wrongHost,403);
    assert.equal(await read("comfyui.pid"), "");
    const preflight = await fetch(url+start,{method:"OPTIONS", headers:{origin:externalUrl,"access-control-request-headers":"x-comfyui2api-local-engine"}});
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    await flag("comfyui.ready");
    assert.equal((await call(start, {}, "", {origin:url,"sec-fetch-site":"same-origin"})).status, 200);
    const row = await waitFor(async()=>{const x=await status("comfyui");return x?.phase==="online"&&x});
    assert.equal(row.canStop,true);
    assert.equal((await local("comfyui","stop",{instanceId:row.instanceId})).status,200);
    await waitFor(async()=>(await status("comfyui")).phase==="offline");
    assert.equal((await call("/v1/videos",{model:"pipe.json",prompt:"fixture"})).status,202);
    await waitFor(async()=>Boolean(await read("comfyui.submit")));
});

test("wildcard listener cannot enable passwordless controls even from a local client", async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"local-engine-no-wildcard-"));
    const engine=createEngine({dirs:{dataDir:root}});
    const server=createEngineServer(engine,{allowLocalEngineControl:true});
    t.after(async()=>{await close(server);engine.close();await fs.rm(root,{recursive:true,force:true});});
    await new Promise<void>(done=>server.listen(0,"0.0.0.0",done));
    const port=(server.address() as {port:number}).port;
    const result=await fetch("http://127.0.0.1:"+port+"/api/local-engines");
    assert.equal(result.status,403);
});


test("a finished Tela batch waits for an in-flight ComfyUI lease and its later task terminal", async t => {
    const { engine, call, comfy, url } = await setup(t);
    const hits: string[] = [];
    const router = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const endpoint = await listen(router); t.after(() => close(router));
    const cfg = await fetch(url + "/api/local-engines/tela/settings", { method: "PUT",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ calls: { enabled: true, before: { url: endpoint + "/before" }, after: { url: endpoint + "/after" } } }),
    });
    assert.equal(cfg.status, 200);
    const gate = localEngineApi(engine);
    t.after(()=>gate.disposeCustomCalls());
    const release = gate.beginUse("comfyui", comfy);
    const pending = call("/v1/videos", { model: "tela-h3", prompt: "test" });
    await sleep(50);
    assert.deepEqual(hits, []); // No before hook or Tela job while a ComfyUI admission is real.
    const task = engine.tasks.create("workflow", {}, {});
    release();
    await sleep(50);
    assert.deepEqual(hits, []);
    engine.cancelTask(task.id);
    const result = await pending;
    assert.equal(result.status, 200);
    const id = (await result.json()).id;
    await waitFor(async () => engine.tasks.get(id)?.status === "failed");
    await waitFor(async () => hits.includes("/after"));
    assert.deepEqual(hits, ["/before", "/after"]);
});

test("managed Tela refusing an automatic stop never signals resource return until actual exit", async t => {
    const { engine, call, local, status, flag, clear, url, read } = await setup(t);
    const hits: string[] = [];
    const router = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const endpoint = await listen(router); t.after(() => close(router));
    const cfg = await fetch(url + "/api/local-engines/tela/settings", { method: "PUT",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ calls: { enabled: true, before: { url: endpoint + "/before" }, after: { url: endpoint + "/after" } } }),
    });
    assert.equal(cfg.status, 200);
    await flag("tela.ready"); await flag("tela.busy");
    assert.equal((await local("tela", "start")).status, 200);
    const row=await waitFor(async()=>{const r=await status("tela");return r.phase==="online"&&r});
    const generation = await call("/v1/videos", { model: "tela-h3", prompt: "test" });
    const id = (await generation.json()).id;
    await waitFor(async()=>Boolean(await read("tela.submit")));
    const done = engine.tasks.update(id, { status: "succeeded" });
    engine.bus.publish({ type: "task.updated", entityId: id, payload: done });
    engine.bus.publish({ type: "task.completed", entityId: id, payload: done });
    await sleep(80);
    assert.deepEqual(hits, ["/before"]);
    assert.equal((await status("tela")).canStop, false);
    await clear("tela.busy");
    assert.equal((await local("tela", "stop", { instanceId: row.instanceId })).status, 200);
    await waitFor(async () => hits.includes("/after"));
    assert.deepEqual(hits, ["/before", "/after"]);
    assert.equal((await status("tela")).phase, "offline");
});


test("the managed Tela control surface uses one health observation; stop always makes a fresh one", async t => {
    const { local, status, flag, read } = await setup(t);
    await flag("tela.ready"); await local("tela", "start");
    const row = await waitFor(async () => { const x = await status("tela"); return x.phase === "online" && x; });
    const count = async () => (await read("tela.health")).split("\n").filter(Boolean).length;
    const before = await count();
    for (let i = 0; i < 5; i++) assert.equal((await status("tela")).canStop, true);
    assert.equal((await count()) - before, 5);
    await flag("tela.busy");
    const denial = await local("tela", "stop", { instanceId: row.instanceId });
    assert.equal(denial.status, 409);
    assert.equal((await denial.json()).error.code, "local_engine_stop_busy");
    assert.equal((await count()) - before, 6);
});

test("a foreign listener acquiring the target while the before hook is held cannot be launched over", async t => {
    const { local, status, read, url, tela } = await setup(t);
    let entered!: () => void, release!: () => void;
    const seen = new Promise<void>(done => { entered = done; });
    const gate = new Promise<void>(done => { release = done; });
    const router = http.createServer(async (_req, res) => { entered(); await gate; res.end("{}"); });
    const endpoint = await listen(router); t.after(() => close(router));
    const cfg = await fetch(url + "/api/local-engines/tela/settings", { method: "PUT",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ calls: { enabled: true, before: { url: endpoint + "/before" } } }) });
    assert.equal(cfg.status, 200);
    const pending = local("tela", "start");
    const external = http.createServer((_req, res) => res.writeHead(404).end());
    t.after(() => close(external));
    try {
        await seen;
        await new Promise<void>(resolve => external.listen(Number(new URL(tela).port), "127.0.0.1", resolve));
    } finally { release(); }
    const result = await pending;
    assert.equal(result.status, 409);
    assert.match((await result.json()).error.message, /端口已被占用/);
    assert.equal((await status("tela")).managed, false);
    assert.equal(await read("tela.pid"), "");
});

test("interleaved real HTTP submissions wait for the whole job, upstream queue, then actual child exit in both directions", async t => {
    const {engine,call,read,status,flag,clear}=await setup(t,true);
    await flag("comfyui.ready"); await flag("tela.ready");
    if(process.platform!=="win32") { await flag("tela.delayexit"); await flag("comfyui.delayexit"); }
    const first=await call("/v1/videos",{model:"tela-h3",prompt:"first"});
    assert.equal(first.status,200);
    const firstId=(await first.json()).id;
    await waitFor(async()=>Boolean(await read("tela.submit")));
    await flag("tela.busy");
    const second=call("/v1/videos",{model:"pipe.json",prompt:"second"});
    await waitFor(async()=>(await status("comfyui")).resourceHandoff.waiting===1);
    const third=call("/v1/videos",{model:"tela-h3",prompt:"third"});
    await waitFor(async()=>(await status("tela")).resourceHandoff.waiting===1);
    assert.equal(await read("comfyui.pid"), "");
    engine.tasks.update(firstId,{status:"succeeded"});
    await sleep(260);
    assert.equal(await read("comfyui.pid"), ""); assert.equal(await read("tela.term"), "");
    await clear("tela.busy");
    if(process.platform!=="win32") {
        await waitFor(async()=>Boolean(await read("tela.term")));
        assert.equal(await read("comfyui.pid"),""); // listener is closed, but memory-owning child is alive
    }
    const response=await second; assert.equal(response.status,202);
    const secondId=(await response.json()).id;
    await waitFor(async()=>Boolean(await read("comfyui.submit")));
    assert.equal(await read("tela.starts"),"1\n");
    engine.cancelTask(secondId);
    const last=await third; assert.equal(last.status,200);
    await waitFor(async()=>(await read("tela.submit")).length===4);
    assert.equal(await read("tela.starts"),"1\n1\n");
    assert.equal(await read("tela.overlap"),""); assert.equal(await read("comfyui.overlap"),"");
});

test("aborting an HTTP request while waiting removes its turn and never submits or evicts later", async t => {
    const {local,url,engine,flag,status,read}=await setup(t,true);
    await flag("tela.ready"); await local("tela","start");
    const row=await waitFor(async()=>{const s=await status("tela"); return s.phase==="online" && s;});
    const live=engine.tasks.create("tela:video",{},{}); const cancel=new AbortController();
    const req=fetch(url+"/v1/videos",{method:"POST",signal:cancel.signal,headers:{"content-type":"application/json","authorization":"Bearer secret"},body:JSON.stringify({model:"pipe.json",prompt:"cancelled"})});
    await waitFor(async()=>(await status("comfyui")).resourceHandoff.waiting===1);
    cancel.abort(); await assert.rejects(req);
    await waitFor(async()=>(await status("comfyui")).resourceHandoff.waiting===0);
    engine.tasks.update(live.id,{status:"cancelled"});
    await sleep(250); assert.equal((await status("tela")).instanceId,row.instanceId);
    assert.equal(await read("comfyui.pid"),""); assert.equal(await read("comfyui.submit"),"");
});

test("a restarted gateway never adopts or kills an old managed child that is warming up with its port closed",async t=>{
    const {engine,local,comfy,tela,root,read,flag}=await setup(t,true);
    await flag("tela.slowbind");
    const first=await local("tela","start"); assert.equal(first.status,200);
    await waitFor(async()=>Boolean(await read("tela.pid")));
    assert.equal(await fetch(tela+"/health").then(()=>true,()=>false),false);
    const second=createEngine({dirs:{dataDir:root},comfyUrl:comfy,tela:{url:tela}});
    const api=localEngineApi(second); t.after(()=>{api.disposeCustomCalls();second.close();});
    const blocked=await api("POST","/api/local-engines/comfyui/start",async()=>({}));
    assert.equal(blocked.status,409); assert.equal((blocked.body as {error:{code:string}}).error.code,"local_engine_handoff_external");
    assert.equal(await read("comfyui.pid"),"");
    assert.equal(engine.tasks.list().length,0);
});

test("same driver can share leases but a later burst cannot starve the waiting opposite driver",async t=>{
    const {engine,comfy,tela}=await setup(t);
    const first=localEngineApi(engine), second=localEngineApi(engine);
    t.after(()=>{first.disposeCustomCalls();second.disposeCustomCalls();});
    const observed:string[]=[];
    const a=await first.acquire("comfyui",comfy,true);
    const a2=await second.acquire("comfyui",comfy,true); // not necessary to serialize the whole workload
    const peer=second.acquire("tela",tela,true).then(release=>{observed.push("tela");return release;});
    const burst=Array.from({length:24},(_,i)=>first.acquire("comfyui",comfy,true).then(release=>{observed.push("comfy"+i);release();}));
    a(); await sleep(100); assert.deepEqual(observed,[]); a2();
    const release=await peer; assert.deepEqual(observed,["tela"]);
    release(); await Promise.all(burst);
    assert.deepEqual(observed,["tela",...Array.from({length:24},(_,i)=>"comfy"+i)]);
});

test("unverifiable queue on a ready managed peer is actionable, bounded, and never evicted",async t=>{
    const {local,flag,status,read}=await setup(t,true);
    await flag("tela.ready"); await flag("tela.unknown");
    assert.equal((await local("tela","start")).status,200);
    const first=await waitFor(async()=>{const s=await status("tela");return s.phase==="online"&&s;});
    const blocked=await local("comfyui","start");
    assert.equal(blocked.status,409);assert.equal((await blocked.json()).error.code,"local_engine_handoff_queue_unknown");
    assert.equal((await status("tela")).instanceId,first.instanceId);assert.equal(await read("comfyui.pid"),"");
});

test("top-right manual close ends a busy managed worker, not just its display; a new request can start a fresh one",async t=>{
    const {call,local,status,flag,read}=await setup(t,true,true);
    await flag("tela.ready");
    await flag("tela.busy");
    assert.equal((await local("tela","start")).status,200);
    const first=await waitFor(async()=>{const row=await status("tela");return row.phase==="online"&&row});
    assert.equal(first.canStop,false); // The conservative automatic path still refuses a busy engine.
    assert.equal(first.manualStopAvailable,true);
    assert.equal((await local("tela","manual-stop-preview",{pid:1})).status,400);
    assert.equal((await call("/api/local-engines/tela/manual-stop-preview",{}, "",{"x-comfyui2api-local-engine":""})).status,403);
    const {confirmationId}=await (await local("tela","manual-stop-preview")).json();
    assert.equal(typeof confirmationId,"string");
    assert.equal((await status("tela")).phase,"online");
    const result=await local("tela","manual-stop",{confirmationId});
    assert.equal(result.status,200);assert.equal((await result.json()).stopped,true);
    await waitFor(async()=>(await status("tela")).phase==="offline");
    assert.equal((await local("tela","manual-stop",{confirmationId})).status,409);
    assert.equal(await read("tela.submit"),"");
    const next=await call("/v1/videos",{model:"tela-h3",prompt:"isolated fixture"});
    assert.equal(next.status,200);
    await waitFor(async()=>Boolean(await read("tela.submit")));
    assert.notEqual((await status("tela")).instanceId,first.instanceId);
    assert.equal((await read("tela.starts")).trim().split("\n").length,2);
    assert.equal((await read("tela.submit")).trim().split("\n").length,1);
});

test("closing a warming managed worker interrupts the old generation request instead of restarting it",async t=>{
    const {call,local,status,read}=await setup(t,true);
    const generation=call("/v1/videos",{model:"tela-h3",prompt:"wait for model"});
    const row=await waitFor(async()=>{const x=await status("tela");return x.phase==="starting"&&x.managed&&x});
    assert.equal(row.manualStopAvailable,true);
    const {confirmationId}=await (await local("tela","manual-stop-preview")).json();
    const stop=await local("tela","manual-stop",{confirmationId});
    assert.equal(stop.status,200);
    const stopped=await generation;
    assert.equal(stopped.status,409);
    assert.equal((await stopped.json()).error.code,"local_engine_manually_stopped");
    assert.equal(await read("tela.submit"),"");
    assert.equal((await status("tela")).phase,"offline");
});

test("a manual confirmation cannot stop a new instance or a process belonging to another engine",async t=>{
    const {local,status,flag}=await setup(t);
    await flag("comfyui.ready");
    await local("comfyui","start");
    await waitFor(async()=>(await status("comfyui")).phase==="online");
    const old=await (await local("comfyui","manual-stop-preview")).json();
    const first=await (await local("comfyui","manual-stop-preview")).json();
    assert.equal((await local("comfyui","manual-stop",{confirmationId:first.confirmationId})).status,200);
    await local("comfyui","start");
    await waitFor(async()=>(await status("comfyui")).phase==="online");
    assert.equal((await local("comfyui","manual-stop",{confirmationId:old.confirmationId})).status,409);
    assert.equal((await local("tela","manual-stop",{confirmationId:old.confirmationId})).status,409);
    assert.equal((await status("comfyui")).phase,"online");
});

test("confirmed busy external ComfyUI closes only its actual local listener through the control API", {skip:process.platform!=="linux"},async t=>{
    const {local,status,comfy,root}=await setup(t,true);
    const {spawn}=await import("node:child_process");
    const python="/usr/bin/python3";
    const previous=process.env.COMFYUI2API_LAUNCH_COMFYUI_EXE;
    process.env.COMFYUI2API_LAUNCH_COMFYUI_EXE=python;
    t.after(()=>{process.env.COMFYUI2API_LAUNCH_COMFYUI_EXE=previous;});
    await fs.mkdir(path.join(root,"comfy"),{recursive:true});
    await fs.writeFile(path.join(root,"folder_paths.py"),"# isolated fixture\n");
    await fs.writeFile(path.join(root,"comfy","model_management.py"),"# isolated fixture\n");
    await fs.writeFile(path.join(root,"main.py"),[
        "import json,sys", "from http.server import HTTPServer,BaseHTTPRequestHandler",
        "class H(BaseHTTPRequestHandler):",
        " def do_GET(self):",
        "  self.send_response(200); self.end_headers(); self.wfile.write(json.dumps({'system':{},'devices':[]} if self.path=='/system_stats' else {'queue_running':[[1]],'queue_pending':[[2]]}).encode())",
        "HTTPServer(('127.0.0.1',int(sys.argv[-1])),H).serve_forever()"].join("\n"));
    const child=spawn(python,[path.join(root,"main.py"),"--port",new URL(comfy).port],{cwd:root,stdio:"ignore"});
    t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill()});
    const row=await waitFor(async()=>{const x=await status("comfyui");return x.phase==="online"&&x});
    assert.equal(row.managed,false);assert.equal(row.manualStopAvailable,true);
    const preview=await local("comfyui","manual-stop-preview");
    assert.equal(preview.status,200);const receipt=await preview.json();
    assert.equal(receipt.managed,false);assert.equal(typeof receipt.confirmationId,"string");
    assert.equal((await fetch(comfy+"/system_stats")).status,200);
    const done=await local("comfyui","manual-stop",{confirmationId:receipt.confirmationId});
    assert.equal(done.status,200);assert.equal((await done.json()).stopped,true);
    await waitFor(async()=>child.exitCode!==null||child.signalCode!==null);
    await assert.rejects(fetch(comfy+"/system_stats"));
    assert.equal((await status("comfyui")).phase,"offline");
});

test("startup protection waits rather than falsely failing the next engine request", async t => {
    const {engine,call,local,flag,status,read}=await setup(t,true,false,1800);
    await flag("tela.ready"); await flag("comfyui.ready");
    assert.equal((await local("tela","start")).status,200);
    await waitFor(async()=>(await status("tela")).phase==="online");
    const pending=call("/v1/videos",{model:"pipe.json",prompt:"guarded"});
    const row=await waitFor(async()=>engine.tasks.list().find(row=>engine.tasks.events(row.id).some(ev=>ev.type==="engine_handoff_wait"&&ev.payload.reason==="startup_protection")));
    assert.equal(row.status,"queued");
    assert.equal(await read("comfyui.starts"),"");
    const result=await pending; assert.equal(result.status,202);
    await waitFor(async()=>Boolean(await read("comfyui.submit")));
    assert.equal(await read("comfyui.overlap"),"");
    assert.equal(await read("comfyui.starts"),"1\n");
});

test("cancelling a persisted wait never launches or submits it",async t=>{
    for (const peer of ["tela","comfyui"] as const) await t.test("cancel waiting opposite to "+peer,async t=>{
        const {engine,call,local,flag,status,read}=await setup(t,true);
        const driver = peer==="tela"?"comfyui":"tela";
        const model = driver==="tela"?"tela-h3":"pipe.json";
        await flag(peer+".ready"); await flag(driver+".ready"); await flag(peer+".busy");
        assert.equal((await local(peer,"start")).status,200);
        const instance=await waitFor(async()=>{const s=await status(peer);return s.phase==="online"&&s;});
        const pending=call("/v1/videos",{model,prompt:"cancel-me"});
        const row=await waitFor(async()=>engine.tasks.list().find(row=>engine.tasks.events(row.id).some(ev=>ev.type==="engine_handoff_wait")));
        const canceled=await call("/v1/tasks/"+row.id+"/cancel",{});
        assert.equal(canceled.status,200); assert.equal((await canceled.json()).status,"cancelled");
        assert.equal((await pending).status,499);
        await waitFor(async()=>(await status(driver)).resourceHandoff.waiting===0);
        assert.equal(engine.tasks.get(row.id)?.status,"cancelled");
        assert.equal(await read(driver+".starts"),""); assert.equal(await read(driver+".submit"),"");
        assert.equal((await status(peer)).instanceId,instance.instanceId);
    });
});

test("cancel during startup preflight prevents spawn, but never removes a different waiter",async t=>{
    for(const shared of [false,true]) await t.test(shared?"shared admission":"last waiter",async t=>{
        const {engine,call,status,read,flag}=await setup(t,true);
        await flag("comfyui.ready");
        const original=fs.mkdir;
        let hit=false;
        let unblock!:()=>void;
        const hold=new Promise<void>(done=>{unblock=done});
        fs.mkdir=(async (...args:Parameters<typeof fs.mkdir>)=>{
            if(String(args[0]).endsWith("engine-logs")) { hit=true; await hold; }
            return original(...args);
        }) as typeof fs.mkdir;
        const first=call("/v1/videos",{model:"pipe.json",prompt:"first"});
        let second:Promise<Response>|undefined;
        try {
            await waitFor(async()=>hit);
            const row=await waitFor(async()=>engine.tasks.list().find(row=>engine.tasks.events(row.id).some(ev=>ev.type==="engine_autostart")));
            if(shared) {
                second=call("/v1/videos",{model:"pipe.json",prompt:"second"});
                await waitFor(async()=>engine.tasks.list().some(row=>engine.tasks.events(row.id).some(ev=>ev.type==="engine_handoff_wait"&&ev.payload.reason==="peer_starting")));
            }
            assert.equal((await (await call("/v1/tasks/"+row.id+"/cancel",{})).json()).status,"cancelled");
            assert.equal((await first).status,499);
            assert.equal(await read("comfyui.pid"),"");
        } finally { fs.mkdir=original; unblock(); }
        if(second) {
            assert.equal((await second).status,202); await waitFor(async()=>Boolean(await read("comfyui.submit")));
            assert.equal(await read("comfyui.submit"),"1\n"); assert.equal(await read("comfyui.starts"),"1\n");
        } else {
            await waitFor(async()=>(await status("comfyui")).phase==="offline");
            assert.equal(await read("comfyui.pid"),""); assert.equal(await read("comfyui.submit"),"");
        }
    });
});

test("a later half-read upload cannot delay an earlier opposite-engine handoff", async t => {
    const {engine,call,local,flag,status,read,clear,url}=await setup(t,true);
    await flag("tela.ready"); await flag("comfyui.ready");
    assert.equal((await local("tela","start")).status,200);
    await waitFor(async()=>(await status("tela")).phase==="online");
    await flag("tela.busy");
    const pending=call("/v1/videos",{model:"pipe.json",prompt:"earlier"});
    await waitFor(async()=>engine.tasks.list().some(row=>engine.tasks.events(row.id).some(ev=>ev.type==="engine_handoff_wait")));
    // A request has started uploading, but still hasn't selected or acquired either engine.
    const upload=http.request(url+"/v1/videos",{method:"POST",headers:{authorization:"Bearer secret","content-type":"application/json","content-length":"4096"}});
    upload.on("error",()=>{});
    upload.write('{"model":"tela-h3",');
    t.after(()=>upload.destroy());
    await sleep(100);
    await clear("tela.busy");
    try {
        await waitFor(async()=>Boolean(await read("comfyui.submit")));
        const response=await pending;
        assert.equal(response.status,202);
        assert.equal(await read("comfyui.overlap"),"");
        assert.equal(await read("tela.starts"),"1\n");
    } finally {upload.destroy();}
});

test("verified external peer with busy queue waits, then hands off without overlap", {skip:process.platform!=="linux"}, async t => {
    const {engine,call,flag,read,status,comfy,root,clear}=await setup(t,true);
    const {spawn}=await import("node:child_process");
    const python="/usr/bin/python3";
    process.env.COMFYUI2API_LAUNCH_COMFYUI_EXE=python;
    await fs.mkdir(path.join(root,"comfy"),{recursive:true});
    await fs.writeFile(path.join(root,"folder_paths.py"),"# isolated fixture\n");
    await fs.writeFile(path.join(root,"comfy","model_management.py"),"# isolated fixture\n");
    await fs.writeFile(path.join(root,"main.py"),[
        "import json,sys,os", "from http.server import HTTPServer,BaseHTTPRequestHandler",
        "class H(BaseHTTPRequestHandler):",
        " def do_GET(self):",
        "  self.send_response(200); self.end_headers(); self.wfile.write(json.dumps({'system':{},'devices':[]} if self.path=='/system_stats' else {'queue_running':[[1]] if os.path.exists('external.busy') else [],'queue_pending':[]}).encode())",
        "HTTPServer(('127.0.0.1',int(sys.argv[-1])),H).serve_forever()"].join("\n"));
    await flag("external.busy"); await flag("tela.ready");
    const child=spawn(python,[path.join(root,"main.py"),"--port",new URL(comfy).port],{cwd:root,stdio:"ignore"});
    t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill()});
    await waitFor(async()=>(await status("comfyui")).phase==="online");
    const pending=call("/v1/videos",{model:"tela-h3",prompt:"wait-external"});
    await waitFor(async()=>engine.tasks.list().some(row=>engine.tasks.events(row.id).some(ev=>ev.type==="engine_handoff_wait"&&ev.payload.reason==="peer_work")));
    assert.equal(await read("tela.starts"),"");
    assert.equal(child.exitCode,null); assert.equal(child.signalCode,null);
    await clear("external.busy");
    assert.equal((await pending).status,200);
    await waitFor(async()=>Boolean(await read("tela.submit")));
    await waitFor(async()=>child.exitCode!==null||child.signalCode!==null);
    assert.equal(await read("tela.starts"),"1\n");
    assert.equal(await read("tela.submit"),"1\n");
});

test("same-engine readiness is shared between controllers and one cancellation cannot abort the other",async t=>{
    const {engine,flag,read,status}=await setup(t,true);
    const one=localEngineApi(engine), two=localEngineApi(engine);
    t.after(()=>{one.disposeCustomCalls();two.disposeCustomCalls();});
    await flag("comfyui.ready");
    const controller=new AbortController();
    const original=fs.mkdir;
    let entered=false;
    let unblock!:()=>void;
    const hold=new Promise<void>(done=>{unblock=done});
    fs.mkdir=(async (...args:Parameters<typeof fs.mkdir>)=>{
        if(String(args[0]).endsWith("engine-logs")) {entered=true;await hold;}
        return original(...args);
    }) as typeof fs.mkdir;
    const target=engine.bridge.getUrl();
    const first=one.prepareGeneration("comfyui",target,true,true,controller.signal);
    let second:Promise<()=>void>|undefined;
    try {
        await waitFor(async()=>entered);
        let joined=false;
        second=two.prepareGeneration("comfyui",target,true,true,new AbortController().signal,(event,detail)=>{
            if(event==="engine_handoff_wait"&&detail?.reason==="peer_starting")joined=true;
        });
        await waitFor(async()=>joined);
        controller.abort(new Error("first cancelled"));
        await assert.rejects(first,/first cancelled/);
        assert.equal(await read("comfyui.starts"),"");
    } finally {fs.mkdir=original;unblock();}
    const release=await second!;
    release();
    assert.equal((await status("comfyui")).phase,"online");
    assert.equal(await read("comfyui.starts"),"1\n");
});


test("ComfyUI status reports only valid observed memory counters, without another probe or raw launch args",async t=>{
    const {engine,status}=await setup(t);
    let online=true;let probes=0;
    const server=http.createServer((req,res)=>{
        if(req.url==="/system_stats"){
            probes++; if(!online){res.writeHead(503).end();return;}
            res.end(JSON.stringify({system:{ram_total:64*2**30,ram_free:8*2**30,argv:["private-launch-path"]},devices:[{index:0,name:"private-name",vram_total:32*2**30,vram_free:4*2**30,torch_vram_free:-1},{index:1,vram_total:"invalid"}]}));return;
        }res.end(JSON.stringify({queue_running:[],queue_pending:[]}));
    });
    const base=await listen(server);t.after(()=>close(server));engine.bridge.setUrl(base);
    const row=await status("comfyui");assert.equal(row.phase,"online");assert.equal(probes,1);
    assert.equal(row.resources.ramFreeBytes,8*2**30);assert.equal(row.resources.ramTotalBytes,64*2**30);
    assert.deepEqual(row.resources.devices,[{index:0,vramTotalBytes:32*2**30,vramFreeBytes:4*2**30}]);
    assert.ok(Number.isFinite(Date.parse(row.resources.observedAt)));assert.ok(!JSON.stringify(row).includes("private-launch-path"));assert.ok(!JSON.stringify(row).includes("private-name"));
    online=false;const offline=await status("comfyui");assert.equal(offline.resources,undefined);assert.equal(probes,2);
});
