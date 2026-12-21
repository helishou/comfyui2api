import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { localEngineApi } from "./local-engines.js";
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
fs.writeFileSync(name+".pid",String(process.pid));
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
server.listen(port,"127.0.0.1");
setTimeout(()=>process.exit(0),30_000).unref();
`;

async function setup(t: import("node:test").TestContext, onDemand = false, passwordless = false) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"local-engine-controls-"));
    const comfy=await freeAddress(), tela=await freeAddress();
    const exe=path.join(root,process.platform==="win32"?"tela.exe":"tela");
    if(process.platform==="win32") await fs.copyFile(process.execPath,exe); else await fs.symlink(process.execPath,exe);
    for(const file of ["main.py","serve"]) await fs.writeFile(path.join(root,file),processCode);
    const env={COMFYUI2API_LAUNCH_ON_DEMAND:onDemand?"1":"0",COMFYUI2API_LAUNCH_TIMEOUT_MS:"6000",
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
        await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
    });
    await fs.mkdir(path.join(root,"workflows"),{recursive:true});
    await fs.writeFile(path.join(root,"workflows","pipe.json"),'{"1":{"class_type":"SaveImage","inputs":{"filename_prefix":"x"}}}');
    return {engine,call,local,read,status,flag,clear,comfy,tela,url};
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

test("managed boot may be cancelled only when queue is known idle; real pending generation refuses it",async t=>{
    const {engine,call,local,status,flag,clear,read}=await setup(t,true);
    await flag("tela.unknown");
    assert.equal((await local("tela","start")).status,200);
    const row=await waitFor(async()=>{const x=await status("tela");return x?.phase==="starting"&&x.managed&&x});
    assert.equal(row.canStop,false);
    const unknown=await local("tela","stop",{instanceId:row.instanceId});assert.equal(unknown.status,409);
    assert.equal((await unknown.json()).error.code,"local_engine_stop_unknown");
    await clear("tela.unknown");
    await waitFor(async()=>(await status("tela")).canStop);
    await flag("tela.busy");
    const busy=await local("tela","stop",{instanceId:row.instanceId});assert.equal(busy.status,409);
    assert.equal((await busy.json()).error.code,"local_engine_stop_busy");
    await clear("tela.busy");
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
    const again=await waitFor(async()=>{const x=await status("tela");return x.managed&&x.phase==="starting"&&x.canStop&&x});
    assert.equal((await local("tela","stop",{instanceId:again.instanceId})).status,200);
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
    const result = await call("/v1/videos", { model: "tela-h3", prompt: "test" });
    assert.equal(result.status, 200);
    const id = (await result.json()).id;
    await waitFor(async () => engine.tasks.get(id)?.status === "failed");
    // No upstream listening: real failed Tela task, but a ComfyUI submission already holds a lease.
    assert.deepEqual(hits, ["/before"]);
    const task = engine.tasks.create("workflow", {}, {});
    release();
    await sleep(30);
    assert.deepEqual(hits, ["/before"]);
    engine.cancelTask(task.id);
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
