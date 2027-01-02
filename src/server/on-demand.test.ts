import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { localEngineApi } from "./local-engines.js";

async function listen(server: http.Server) {
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const close = (s: http.Server) => new Promise<void>(done => s.close(() => done()));
async function address() { const s = http.createServer(); const url = await listen(s); await close(s); return url; }
async function until<T>(check: () => Promise<T>) {
    for (let i = 0; i < 200; i++) { const ok = await check(); if (ok) return ok; await delay(25); }
    throw Error("fixture condition timed out");
}

// Spawn the ordinary trusted launcher command, substituting node and a local-only
// fixture for the GPU software. The gate lets the test prove there was no early POST.
const fixture = `
const fs = require("node:fs"), http = require("node:http");
const tela = require("node:path").basename(process.argv[1]) === "serve", name = tela ? "tela" : "comfyui";
const args = process.argv.slice(2), opt = key => args[args.indexOf(key)+1];
const port = Number(tela ? opt("--listen").split(":").at(-1) : opt("--port"));
fs.appendFileSync(name+".pids", process.pid+"\\n");
let serial = 0;
const srv=http.createServer((req,res) => {
 const ready=fs.existsSync(name+".ready"), json=(x,status=200)=>{res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(x));};
 if(req.url==="/health" && tela) {
   const reply=()=>json({ok:true,ready,jobs_queued:0,jobs_in_progress:0});
   if (fs.existsSync("hold-idle") && !fs.existsSync("checking-idle")) {
      fs.writeFileSync("checking-idle",""); const tm=setInterval(()=>{if (!fs.existsSync("release-idle"))return;clearInterval(tm);reply();},5);return;
   }
   return reply();
 }
 if(req.url==="/queue" && !tela) return json({queue_running:[],queue_pending:[]});
 if(req.url==="/system_stats" && !tela) return ready ? json({system:{},devices:[]}) : json({},503);
 if(req.method==="POST" && req.url===(tela?"/v1/videos":"/prompt")){
   const parts=[];req.on("data",p=>parts.push(p));req.on("end",()=>{ fs.appendFileSync(name+".posts",JSON.stringify({ready,body:JSON.parse(Buffer.concat(parts))})+"\\n"); json(tela?{id:"v"+(++serial)}:{prompt_id:"p"+(++serial)}); }); return;
 }
 if(tela && /^\\/v1\\/videos\\/v\\d+$/.test(req.url)) {
   if(fs.existsSync("simulate-exit")) process.exit(23);
   if(fs.existsSync("status-offline")) return json({},503);
   return json({status:fs.existsSync("native-failure")?"failed":fs.existsSync("block-output")?"in_progress":"completed", ...(fs.existsSync("native-failure")?{error:"fixture native failure"}:{})});
 }
 if(tela && req.url.endsWith("/content")) {res.writeHead(200,{"content-type":"video/mp4"});return res.end(Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex"));}
 if(req.url.startsWith("/history/")) return json({[req.url.slice(9)]:{outputs:{"1":{images:[{filename:"a.png",type:"output",subfolder:""}]}},status:{status_str:"success",completed:true}}});
 if(req.url.startsWith("/view")) {res.writeHead(200,{"content-type":"image/png"});return res.end(Buffer.from("89504e470d0a1a0a","hex"));}
 return json({});
});
srv.listen(port,"127.0.0.1");setInterval(()=>{if(fs.existsSync("exit-later"))process.exit(23)},25).unref();setTimeout(()=>process.exit(0),30000).unref();
`;

async function setup(t: import("node:test").TestContext, startupMs = 7000, enabled = true, observation?: import("../runtime/tela-h3.js").TelaOptions["observation"]) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "on-demand-"));
    const comfy = await address(), tela = await address();
    const telaExe = path.join(root, process.platform === "win32" ? "tela.exe" : "tela");
    if (process.platform === "win32") await fs.copyFile(process.execPath, telaExe);
    else await fs.symlink(process.execPath, telaExe);
    for (const file of ["main.py","serve"]) await fs.writeFile(path.join(root, file), fixture);
    const env = { COMFYUI2API_LAUNCH_ON_DEMAND: enabled ? "1" : "0", COMFYUI2API_LAUNCH_TIMEOUT_MS: String(startupMs),
        COMFYUI2API_FRESH_ENGINE_GUARD_MS: "0", // Dedicated settle-retry tests exercise the real guard.
        COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath, COMFYUI2API_LAUNCH_COMFYUI_ROOT: root, COMFYUI2API_LAUNCH_TELA_EXE: telaExe };
    const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    const engine = createEngine({ dirs: {dataDir:root}, comfyUrl:comfy, tela:{url:tela+"/v1",observation} });
    const server = createEngineServer(engine,{token:"test",syncTimeoutMs:10_000}); const base=await listen(server);
    const oldSocket = globalThis.WebSocket;
    Object.assign(globalThis,{WebSocket:undefined});
    const read = async (f:string) => (await fs.readFile(path.join(root,f),"utf8").catch(()=>"")).trim().split("\n").filter(Boolean);
    t.after(async () => {
        for(const name of ["comfyui","tela"]) for(const pid of await read(name+".pids")) { try {process.kill(Number(pid));} catch {} }
        await close(server); engine.close(); Object.assign(globalThis,{WebSocket:oldSocket});
        for(const [k,v] of Object.entries(before)) {if(v===undefined) delete process.env[k]; else process.env[k]=v;}
        await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});
    });
    await fs.mkdir(path.join(root,"workflows"),{recursive:true});
    await fs.writeFile(path.join(root,"workflows","pipe.json"),JSON.stringify({"1":{class_type:"SaveImage",inputs:{filename_prefix:"out"}}}));
    createModel(engine, {name:"pipe.json",workflows:["pipe.json"]});
    const call = (route:string, body?:unknown, header=true, extra:Record<string,string>={}) => fetch(base+route,{
        method:body===undefined?"GET":"POST",headers:{"content-type":"application/json",...(header?{authorization:"Bearer test"}:{}),...extra},
        ...(body!==undefined?{body:JSON.stringify(body)}:{})});
    return {engine,root,comfy,tela,read,call,base,server,ready:(driver:string)=>fs.writeFile(path.join(root,driver+".ready"),"")};
}

test("production Comfy and Tela requests single-flight startup, wait for readiness and dispatch once per original", async t => {
    const {engine,read,call,ready}=await setup(t);
    const image={model:"pipe.json",prompt:"image"}, video={model:"tela-h3",prompt:"video"};
    for(const route of ["/health","/v1/models","/v1/models/pipe.json"]) assert.equal((await call(route)).status,200);
    const status = await call("/api/local-engines");
    assert.equal(status.status,200);
    assert.equal((await call("/api/local-engines",undefined,false)).status,401);
    const rows = (await status.json()).data;
    for (const driver of ["comfyui", "tela"]) {
        const row = rows.find((v: { driver: string }) => v.driver === driver);
        assert.equal(row.phase, "offline");
        assert.equal(row.configured, true);
        assert.equal(row.onDemand, true);
        assert.equal(row.generationEnabled, true);
    }
    for(const [route,params] of [["/v1/images/generations",image],["/v1/videos",video],["/v1/audio/speech",image]] as const) {
        assert.equal((await call(route,{...params,dry_run:"true"})).status,200);
        assert.equal((await call(route+"?token=test",params,false)).status,403);
        assert.equal((await call(route,params,false)).status,401);
    }
    assert.equal((await call("/api/workflows/pipe.json/run",{dry_run:true})).status,400);
    assert.equal((await call("/v1/videos",{model:"missing",prompt:"x"})).status,404);
    for(const driver of ["comfyui","tela"]) assert.deepEqual(await read(driver+".pids"),[]);
    const imgs=[call("/v1/images/generations",image,true,{"idempotency-key":"image-a"}),call("/v1/images/generations",image,true,{"idempotency-key":"image-a"}),
        call("/v1/images/generations",{...image,prompt:"second"},true,{"idempotency-key":"image-b"})];
    await until(async()=>(await read("comfyui.pids")).length===1);
    assert.deepEqual(await read("tela.pids"),[]);
    const vids=[call("/v1/videos",video),call("/v1/videos",{...video,prompt:"second video"})];
    await until(async()=>(await (await call("/api/local-engines")).json()).data.find((r:any)=>r.driver==="tela").resourceHandoff.waiting===2);
    assert.deepEqual(await read("tela.pids"),[],"opposite driver must not warm up alongside ComfyUI");
    for(const driver of ["comfyui","tela"]) assert.deepEqual(await read(driver+".posts"),[]);
    // 本地设计：进入启动/交接等待阶段就先落可归属的预置行，但尚未向引擎提交任何 prompt。
    // Each logical request owns a row; repeated image-a shares its idempotency row.
    await until(async()=>engine.tasks.list().length===4);
    const startup=engine.tasks.list();
    assert.equal(startup.filter(row=>row.executor==="comfyui").length,2);
    assert.equal(startup.filter(row=>row.executor==="tela").length,2);
    assert.ok(startup.every(row=>row.status==="queued"));
    assert.equal((await call("/api/tasks?activity=1",undefined,false)).status,401);
    assert.deepEqual(await (await call("/api/tasks?activity=1")).json(),{object:"engine.activity.v1",busy:true},
        "cold submissions are in flight (provision row exists, no prompt submitted yet)");
    await Promise.all([ready("comfyui"),ready("tela")]);
    for(const r of await Promise.all([...imgs,...vids])) assert.equal(r.status,200,await r.text());
    await until(async()=>engine.tasks.list().length===4&&engine.tasks.list().every(x=>x.status==="succeeded"));
    assert.deepEqual(await (await call("/api/tasks?activity=1")).json(),{object:"engine.activity.v1",busy:false});
    for(const driver of ["comfyui","tela"]){const posts=(await read(driver+".posts")).map(x=>JSON.parse(x));
        assert.equal(posts.length,2); assert(posts.every(p=>p.ready)); assert.equal((await read(driver+".pids")).length,1);}
    // An already-running engine needs no launcher and no second spawn.
    delete process.env.COMFYUI2API_LAUNCH_TELA_EXE;
    const another=await call("/v1/videos",{...video,prompt:"already ready"});
    assert.equal(another.status,200,await another.text());
    await until(async()=>engine.tasks.list().every(x=>x.status==="succeeded"));
    assert.equal((await read("tela.posts")).length,3);
    assert.equal((await read("tela.pids")).length,1);
    assert.deepEqual((await read("tela.posts")).map(p=>JSON.parse(p).body.prompt).sort(),["already ready","second video","video"]);
});

test("timeout leaves a visible failed provision row without submitting, reuses the pending child when retried",async t=>{
    const {engine,read,call,ready,tela}=await setup(t,1000);
    // Separate OS spawn/listen timing from the timed request: the first test covers the
    // cold launcher. Here the exact worker is listening but deliberately not ready.
    const launch=await call("/api/local-engines/tela/start",{});
    assert.equal(launch.status,200,await launch.text());
    const workerReady=async()=>fetch(tela+"/health",{signal:AbortSignal.timeout(1000)})
        .then(async response=>response.ok?(await response.json()).ready:undefined).catch(()=>undefined);
    await until(async()=>await workerReady()===false);
    const initialPids=await read("tela.pids");
    assert.equal(initialPids.length,1);
    const payload={model:"tela-h3",prompt:"after timeout"};
    const timed=await call("/v1/videos",payload); assert.equal(timed.status,504);assert.equal((await timed.json()).error.code,"local_engine_start_timeout");
    const startup=engine.tasks.list();
    assert.equal(startup.length,1);
    assert.equal(startup[0].status,"failed");
    assert.match(startup[0].error??"",/就绪超时/);
    assert.deepEqual(await read("tela.posts"),[]);
    await ready("tela");
    await until(async()=>await workerReady()===true);
    assert.deepEqual(await read("tela.posts"),[]); // Readiness does not replay the expired request.
    const retried=await call("/v1/videos",payload);
    assert.equal(retried.status,200,await retried.text());
    await until(async()=>engine.tasks.list().some(row=>row.status==="succeeded"));
    assert.equal((await read("tela.posts")).length,1);assert.deepEqual(await read("tela.pids"),initialPids);
});

test("exact endpoint, remote/cloud exclusion, port ownership and missing launch configuration",async t=>{
    const {engine,read,call,comfy,tela}=await setup(t);
    const controller=localEngineApi(engine,{});
    // An explicitly remote route is never contacted by the local launcher.
    await controller.ensureReady("comfyui","https://remote.invalid",true);
    await assert.rejects(controller.ensureReady("comfyui",tela,true),/地址已变更/);
    delete process.env.COMFYUI2API_LAUNCH_TELA_EXE;
    const missing=await call("/v1/videos",{model:"tela-h3",prompt:"test"});assert.equal(missing.status,409);
    assert.equal((await missing.json()).error.code,"local_engine_not_configured");
    await assert.rejects(engine.executor.runBackground({}, {fields:[],runTarget:"cloud"} as never, {}, "cloud-test",
        async()=>{ throw Error("local launch reached"); }),/RunningHub|cloud/);
    const wrong=http.createServer((_req,res)=>res.end("{}")); t.after(()=>close(wrong));
    const occupied=await listen(wrong);engine.bridge.setUrl(occupied);
    const status = (await (await call("/api/local-engines")).json()).data.find((v: { driver: string }) => v.driver === "comfyui");
    assert.equal(status.phase, "offline");
    assert.equal(status.configured, true);
    assert.equal(status.onDemand, false, "wrong service on the configured port makes cold dispatch unavailable");
    assert.deepEqual(await read("comfyui.pids"), []);
    const conflict=await call("/v1/videos",{model:"pipe.json",prompt:"test"});assert.equal(conflict.status,409);
    assert.match((await conflict.json()).error.message,/端口已被占用/);
    engine.bridge.setUrl(comfy);
    const running=call("/v1/videos",{model:"pipe.json",prompt:"old target"});
    await until(async()=>(await read("comfyui.pids")).length===1);
    engine.bridge.setUrl(occupied);
    const stale=await running;assert.equal(stale.status,409);assert.equal((await stale.json()).error.code,"local_engine_target_changed");
    const startupRows=engine.tasks.list();
    assert.ok(startupRows.length>=2,"启动/交接阶段失败的提交各留下一条可归属的 failed 行");
    assert.ok(startupRows.every(row=>row.status==="failed"));
    assert.ok(startupRows.filter(row=>row.executor==="comfyui").every(row=>engine.tasks.events(row.id)[0]?.type==="engine_autostart"));
    assert.deepEqual(await read("comfyui.posts"),[]);assert.deepEqual(await read("tela.pids"),[]);
});

test("service opt-in off: real submission retains the ordinary downstream failure without spawning",async t=>{
    const {engine,read,call}=await setup(t,500,false);
    const row = (await (await call("/api/local-engines")).json()).data.find((v: { driver: string }) => v.driver === "tela");
    assert.equal(row.phase, "offline");
    assert.equal(row.configured, true);
    assert.equal(row.onDemand, false);
    assert.deepEqual(await read("tela.pids"), []);
    assert.equal((await call("/v1/videos",{model:"tela-h3",prompt:"no auto start"})).status,200);
    await until(async()=>engine.tasks.list()[0]?.status==="failed");assert.deepEqual(await read("tela.pids"),[]);
});


test("an externally started Tela reports loading before ready; do not require or invoke a launcher",async t=>{
    const {engine,read}=await setup(t);
    let ready=false, probes=0;
    const external=http.createServer((req,res)=>{
        assert.equal(req.url,"/health"); probes++;
        res.end(JSON.stringify({ok:true,ready}));
    });
    const base=await listen(external); t.after(()=>close(external));
    const options={url:base+"/v1"};
    const {TelaH3}=await import("../runtime/tela-h3.js");
    engine.tela=new TelaH3(options,engine.tasks,engine.media,()=>{});
    options.url="http://127.0.0.1:1"; // Caller mutates the original options after construction.
    const manager=localEngineApi(engine,{COMFYUI2API_LAUNCH_TIMEOUT_MS:"4000"});
    const wait=manager.ensureReady("tela",engine.tela.serviceUrl(),true);
    await until(async()=>probes>0); ready=true; await wait;
    assert.deepEqual(await read("tela.pids"),[]);assert.ok(probes>=2);
});


for (const loadingFirst of [false, true]) {
    test(`draining Tela reports stopping, does not time out, start or dispatch (loading first: ${loadingFirst})`, async t => {
        const { engine, read, call, tela } = await setup(t, 1200);
        let probes = 0, posts = 0;
        const server = http.createServer((req, res) => {
            if (req.url === "/health") {
                probes++; res.end(JSON.stringify({ ok: true, ready: false,
                    status: loadingFirst && probes === 1 ? "loading" : "draining", jobs_queued: 0, jobs_in_progress: 0 }));
            } else { if (req.method === "POST") posts++; res.writeHead(404).end(); }
        });
        await new Promise<void>(resolve => server.listen(Number(new URL(tela).port), "127.0.0.1", resolve));
        t.after(() => close(server));
        const result = await call("/v1/videos", { model: "tela-h3", prompt: "fixture" });
        assert.equal(result.status, 409);
        assert.equal((await result.json()).error.code, "local_engine_stopping");
        assert.deepEqual(await read("tela.pids"), []);
        assert.ok(engine.tasks.list().every(row=>row.status==="failed"));
        assert.equal(posts, 0);
    });
}

for (const incoming of ["before-terminal", "during-queue-check"] as const) {
    test(`managed Tela keeps its process for an admitted HTTP upload (${incoming})`, async t => {
        const { engine, root, base, call, ready, server, read } = await setup(t);
        const hooks: string[] = [];
        const peer = http.createServer((req, res) => { hooks.push(req.url!); res.end("{}"); });
        const hookUrl = await listen(peer); t.after(() => close(peer));
        engine.settings.set("local-engines.tela", { calls: { enabled: true,
            before: { method: "POST", url: hookUrl + "/before" }, after: { method: "POST", url: hookUrl + "/after" } } });
        await ready("tela");
        const marker = (name: string) => path.join(root, name);
        await fs.writeFile(marker("block-output"), "");
        const body = { model: "tela-h3", prompt: "first" };
        const first = await (await call("/v1/videos", body)).json();
        await until(async () => engine.tasks.events(first.id).some(e => e.type === "submitted"));
        const firstPids = await read("tela.pids");
        if (incoming === "during-queue-check") {
            await fs.writeFile(marker("hold-idle"), "");
            await fs.unlink(marker("block-output"));
            await until(async () => fs.stat(marker("checking-idle")).then(() => true, () => false));
        }

        // Wait for the real route to receive the headers, then leave its JSON incomplete.
        const received = new Promise<void>(resolve => {
            const listener = (r: http.IncomingMessage) => {
                if (r.headers["x-fixture-request"] !== "slow") return;
                server.off("request", listener); resolve();
            };
            server.on("request", listener);
        });
        const req = http.request(base + "/v1/videos", { method: "POST", headers: { authorization: "Bearer test",
            "content-type": "application/json", "x-fixture-request": "slow" } });
        const response = new Promise<{ status?: number; body: any }>((done, fail) => {
            req.on("error", fail); req.on("response", async r => {
                try { const chunks = []; for await (const c of r) chunks.push(c);
                    done({status:r.statusCode, body:JSON.parse(Buffer.concat(chunks).toString())}); } catch (e) { fail(e); }
            });
        });
        req.write('{"model":"tela-h3",'); await received;
        try {
            if (incoming === "before-terminal") await fs.unlink(marker("block-output"));
            else await fs.writeFile(marker("release-idle"), "");
            await until(async () => engine.tasks.get(first.id)?.status === "succeeded");
            // The response body still hasn't arrived, so no second task can exist.
            assert.deepEqual(await (await call("/api/tasks?activity=1")).json(), {object: "engine.activity.v1", busy: true});
            const row = (await (await call("/api/local-engines")).json()).data.find((v: any) => v.driver === "tela");
            assert.equal(row.managed, true); assert.equal(row.phase, "online");
            assert.equal(row.canStop, false); assert.match(row.stopReason, /任务/);
            assert.deepEqual(hooks, ["/before"]);
        } finally { req.end('"prompt":"second"}'); }
        const result = await response; assert.equal(result.status, 200, JSON.stringify(result.body));
        await until(async () => engine.tasks.get(result.body.id)?.status === "succeeded" && hooks.includes("/after"));
        assert.deepEqual(await read("tela.pids"), firstPids);
        assert.equal((await read("tela.posts")).length, 2);
        assert.deepEqual(hooks, ["/before", "/after"]);
        const log = await fs.readFile(marker("engine-logs/tela.log"), "utf8");
        assert.match(log, /"requestedBy":"coordination"/);
    });
}

for (const reusedId of [true, false]) {
    test(`a replacement listener cannot satisfy a dead managed worker’s receipt (same ID: ${reusedId})`, async t => {
        const {engine, root, tela, call, ready, read} = await setup(t);
        await ready("tela");
        await fs.writeFile(path.join(root, "simulate-exit"), "");
        const job = await (await call("/v1/videos", {model:"tela-h3", prompt:"preserve my clip"})).json();
        await until(async () => (await read("engine-logs/tela.log")).some(line => line.startsWith("[comfyui2api:managed-child] ")));
        const line = (await read("engine-logs/tela.log")).find(x=>x.startsWith("[comfyui2api:managed-child] "))!;
        const exit = JSON.parse(line.slice(line.indexOf("{")));
        assert.equal(exit.code,23); assert.equal(exit.signal,null); assert.equal(exit.requestedBy,null);
        assert.equal(exit.pid,Number((await read("tela.pids"))[0]));
        const requests: string[] = [];
        const sample = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
        const replacement = http.createServer((req,res) => {
            requests.push(req.method + " " + req.url);
            if (reusedId && req.url === "/v1/videos/v1") return res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({id:"v1",status:"completed"}));
            if (reusedId && req.url === "/v1/videos/v1/content") return res.writeHead(200, {"content-type":"video/mp4"}).end(sample);
            res.writeHead(404, {"content-type":"application/json"}).end("{}");
        });
        await new Promise<void>(r=>replacement.listen(Number(new URL(tela).port),"127.0.0.1",r)); t.after(()=>close(replacement));
        await until(async () => engine.tasks.get(job.id)?.result?.telaObservationArchived === true);
        const old = engine.tasks.get(job.id)!;
        assert.equal(old.status, "failed"); // storage compatibility; not a provider failure
        assert.equal(old.result?.remoteTaskId, "v1");
        assert.equal(old.result?.media, undefined);
        assert.equal((old.result?.telaRecovery as {nextAt:number|null})?.nextAt, null);
        assert.equal((await (await call("/v1/videos/"+job.id)).json()).error.code,"tela_observation_archived");
        assert.deepEqual(requests.filter(x=>x.includes("/v1/videos/")), [], "no receipt or content may be claimed from a new listener");
        assert.equal((await read("tela.posts")).length,1);
    });
}

test("Tela submission is visible with preparation events before the engine becomes ready",async t=>{
    const {engine,read,call,ready}=await setup(t,7000);
    // 让对端 ComfyUI 占着资源，使 Tela 进入交接等待；这期间任务行就必须已经可见。
    const peer=engine.tasks.create("workflow",{},{"model":"peer"});
    engine.tasks.update(peer.id,{status:"running",executor:"comfyui"});
    const pending=call("/v1/videos",{model:"tela-h3",prompt:"wait visible"});
    const row=await until(async()=>engine.tasks.list().find(r=>r.kind==="tela:video"));
    assert.equal(row.status,"queued");
    assert.equal(row.executor,"tela");
    assert.ok(engine.tasks.events(row.id).some(e=>e.type==="engine_handoff_wait"),"交接等待要记在任务事件里");
    assert.deepEqual(await read("tela.posts"),[],"尚未向 Tela 提交生成");
    engine.tasks.update(peer.id,{status:"succeeded"});
    await ready("tela");
    const res=await pending;
    assert.equal(res.status,200,await res.text());
    await until(async()=>engine.tasks.events(row.id).some(e=>e.type==="submitted"));
    const events=engine.tasks.events(row.id);
    assert.ok(events.some(e=>e.type==="engine_autostart"),"自动启动事件要落在同一条任务上");
    assert.ok((events.find(e=>e.type==="submitted")?.createdAt??"") >= row.createdAt,"预置行创建时间早于上游提交");
});

for (const failure of ["native-failure", "simulate-exit"] as const) {
    test(`real failed Tela HTTP task returns resource once (${failure})`, async t => {
        const { engine, root, read, call, ready } = await setup(t);
        const hits: string[] = [];
        const peer = http.createServer((req, res) => { hits.push(req.url!); res.end("{}"); });
        const hookUrl = await listen(peer); t.after(() => close(peer));
        engine.settings.set("local-engines.tela", { calls: { enabled: true,
            before: { method: "POST", url: hookUrl + "/before" }, after: { method: "POST", url: hookUrl + "/after" } } });
        await ready("tela");
        await fs.writeFile(path.join(root, failure), "");
        const res = await call("/v1/videos", { model: "tela-h3", prompt: "fixture failure" });
        assert.equal(res.status, 200);
        const { id } = await res.json();
        await until(async () => engine.tasks.get(id)?.status === "failed");
        await until(async () => hits.includes("/after"));
        assert.deepEqual(hits, ["/before", "/after"]);
        assert.equal((await read("tela.posts")).length, 1);
        await until(async () => engine.tasks.events(id).some(e => e.type === "custom_http_call" && e.payload.phase === "after"));
        assert.equal(engine.tasks.get(id)?.status, "failed");
        assert.match(await fs.readFile(path.join(root, "engine-logs/tela.log"), "utf8"), /"event":"exit"/);
    });
}

test("Tela observation failure followed by actual managed exit returns resource without another generation", async t => {
    const { engine, root, read, call, ready } = await setup(t, 7000, true, {
        pollMs: 30, firstRetryMs: 30, retryMs: 30, minUnavailableMs: 100,
        lateDelaysMs: [], // no future task event or observer wake is guaranteed
    });
    const hits: string[] = [];
    const peer = http.createServer((req, res) => { hits.push(req.url!); res.end("{}"); });
    const hookUrl = await listen(peer); t.after(() => close(peer));
    engine.settings.set("local-engines.tela", { calls: { enabled: true,
        before: { method: "POST", url: hookUrl + "/before" }, after: { method: "POST", url: hookUrl + "/after" } } });
    await ready("tela");
    await fs.writeFile(path.join(root, "status-offline"), "");
    const res = await call("/v1/videos", { model: "tela-h3", prompt: "fixture unknown" });
    assert.equal(res.status, 200);
    const { id } = await res.json();
    await until(async () => engine.tasks.get(id)?.result?.telaObservationArchived === true);
    assert.deepEqual(hits, ["/before"], "unknown native outcome while process alive is not proof of release");
    await fs.writeFile(path.join(root, "exit-later"), "");
    await until(async () => (await read("engine-logs/tela.log")).some(line => line.includes('"event":"exit"')));
    await until(async () => hits.includes("/after"));
    assert.deepEqual(hits, ["/before", "/after"]);
    await until(async () => engine.tasks.events(id).some(e => e.type === "custom_http_call" && e.payload.phase === "after"));
    assert.equal(engine.tasks.get(id)?.result?.remoteTaskId, "v1");
    assert.equal(engine.tasks.get(id)?.status, "failed");
    assert.equal((await read("tela.posts")).length, 1);
});
