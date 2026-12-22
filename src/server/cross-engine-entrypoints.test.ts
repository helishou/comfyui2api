import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createModel, updateModel } from "../models/registry.js";
import { saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

async function listen(s: http.Server) {
    await new Promise<void>(done => s.listen(0, "127.0.0.1", done));
    return "http://127.0.0.1:" + (s.address() as { port: number }).port;
}
const close = (s: http.Server) => new Promise<void>(done => { s.close(() => done()); s.closeAllConnections(); });

async function pair(t: TestContext) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-entrypoints-"));
    const generation: string[] = [], mutations: string[] = [];
    const fake = (driver: "tela" | "comfyui") => http.createServer((req, res) => {
        const p = req.url || ""; const label = driver + " " + req.method + " " + p;
        if (req.method === "POST") mutations.push(label);
        const json = (data: unknown, status = 200) => { res.writeHead(status, {"content-type":"application/json"}); res.end(JSON.stringify(data)); };
        if (p === "/health" && driver === "tela") return json({ ok:true, ready:true, status:"ok", vram_loaded:true,
            residency:{aux_resident:true,host_resident_bytes:1024*1024*1024},jobs_queued:0,jobs_in_progress:0 });
        if (p === "/system_stats" && driver === "comfyui") return json({system:{ram_total:8192,ram_free:1024},devices:[{type:"cuda",index:0,vram_total:8192,vram_free:1024,torch_vram_total:4096,torch_vram_free:256}]});
        if (p === "/queue") return json({queue_pending:[],queue_running:[]});
        // External, idle-owned workers may accept /free without yet releasing host allocations.
        if (p === "/free") return json({ok:true,status:"ok",vram_free_mb:64,vram_total_mb:512});
        if (req.method === "POST" && (p === "/prompt" || p === "/v1/videos")) {
            generation.push(label); return json({error:"a denied request reached the provider"}, 400);
        }
        return json({});
    });
    const c = fake("comfyui"), v = fake("tela"), comfy = await listen(c), tela = await listen(v);
    const e = createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")},comfyUrl:comfy,tela:{url:tela}});
    const s = createEngineServer(e, {token:"local-matrix",syncTimeoutMs:1000}); const base = await listen(s);
    t.after(async () => { await close(s); e.close(); await Promise.all([close(c),close(v)]); await fs.rm(root,{recursive:true,force:true}); });
    const {name} = await e.workflows.upload("matrix.json",{"1":{class_type:"SaveImage",inputs:{filename_prefix:"matrix"}}});
    createModel(e, {name:"matrix-model",workflows:[name]});
    const preset = telaPresetId(name);
    saveTelaPreset(e.settings, {id:preset,title:"fixture",sourceWorkflow:name,defaults:{},checkpoint:"fixture.safetensors",loras:[]}, []);
    const req = (route: string, payload?: unknown, id?: string, signal?: AbortSignal) => fetch(base+route, {
        signal,
        method:payload === undefined ? "GET" : "POST",headers:{authorization:"Bearer local-matrix","content-type":"application/json",
            ...(id ? {"x-canvas-video-request-id":id} : {})}, ...(payload === undefined ? {} : {body:JSON.stringify(payload)})
    });
    return { e, comfy, preset, name, req, generation, mutations };
}

test("every real local media route, including pinned and converted Tela, stops before generation when peer cannot release RAM", async t => {
    const {e, preset, name, req, generation, mutations} = await pair(t);
    const model = "matrix-model", v = {model,prompt:"fixture"};
    const plan = await req("/v1/models/matrix-model?video_workflow_plan=1&reference_count=0");
    assert.equal(plan.status,200);
    const {workflow_revision} = await plan.json(); assert.match(workflow_revision,/^v1:[a-f0-9]{64}$/);
    const routes: Array<[string,Record<string,unknown>,boolean?]> = [
        ["/v1/images/generations",v], ["/v1/images/edits",v], ["/v1/audio/speech",{...v,input:"fixture"}],
        ["/v1/videos",v,true], ["/v1/videos/pinned",{...v,expected_workflow_revision:workflow_revision},true],
        ["/v1/videos",{...v,model:"tela-h3"},true], ["/v1/videos",{...v,model:preset},true],
        ["/api/workflows/"+encodeURIComponent(name)+"/run",{fields:{}}],
    ];
    for (const [route,payload] of routes.filter(([r])=>r.startsWith("/v1/"))) {
        const res = await req(route,{...payload,dry_run:true}); assert.equal(res.status,200,route+": "+await res.text());
    }
    assert.deepEqual(mutations,[],"read-only previews never start, free or submit to either provider");
    for (const [route,payload,video] of routes) {
        const id = video ? randomUUID() : undefined, res = await req(route,payload,id);
        const body = await res.json();
        assert.equal(res.status,409,route+" "+JSON.stringify(body));
        assert.equal(body.error?.code,"local_engine_handoff_external",route);
        if (id) {
            const check = await req("/v1/video-submissions/"+id);
            assert.equal(check.status,200);
            const receipt = await check.json(); assert.equal(receipt.outcome,"not_submitted",route);
            assert.equal(receipt.task_id,undefined,route);
        }
        assert.deepEqual(generation,[],route+" must not post a job to either provider");
        assert.equal(e.tasks.list().length,0,route+" must not create a runnable task");
    }
});

test("loss after provider dispatch must never be classified as pre-dispatch resource refusal", async t => {
    const { e, comfy, req, generation } = await pair(t);
    // Exercise the HTTP reservation catch using a transport loss AFTER the provider received a request.
    t.mock.method(e.executor,"runBackground",async () => {
        await fetch(comfy+"/prompt",{method:"POST",body:"{}"});
        throw new Error("upstream connection closed before a receipt was recorded");
    });
    const id=randomUUID(), res=await req("/v1/videos",{model:"matrix-model",prompt:"fixture"},id);
    assert.equal(res.status,500); assert.deepEqual(generation,["comfyui POST /prompt"]);
    assert.equal((await (await req("/v1/video-submissions/"+id)).json()).outcome,"pending");
});

test("an HTTP disconnect or expired handoff leaves an exact not-submitted video receipt and no delayed provider POST", async t => {
    const previous = process.env.COMFYUI2API_HANDOFF_TIMEOUT_MS;
    process.env.COMFYUI2API_HANDOFF_TIMEOUT_MS="4000";
    t.after(() => { if (previous === undefined) delete process.env.COMFYUI2API_HANDOFF_TIMEOUT_MS; else process.env.COMFYUI2API_HANDOFF_TIMEOUT_MS=previous; });
    const {e,req,generation} = await pair(t);
    const peer=e.tasks.create("tela:video",{},{});
    e.tasks.update(peer.id,{status:"running"});
    const id=randomUUID(), controller=new AbortController();
    const running=req("/v1/videos",{model:"matrix-model",prompt:"client disconnect"},id,controller.signal);
    const wait = async (check: () => Promise<boolean>) => {
        for(let i=0;i<120;i++) { if(await check()) return; await delay(15); }
        assert.fail("the expected receipt/queue transition was not observed");
    };
    const count = async () => (await (await req("/api/local-engines")).json()).data.find((row:{driver:string})=>row.driver==="comfyui").resourceHandoff.waiting;
    const outcome = async (key:string) => (await (await req("/v1/video-submissions/"+key)).json()).outcome;
    await wait(async()=>await count()===1);
    assert.equal(await outcome(id),"pending");
    controller.abort();
    await assert.rejects(running,/abort/i);
    await wait(async()=>await outcome(id)==="not_submitted" && await count()===0);
    process.env.COMFYUI2API_HANDOFF_TIMEOUT_MS="150";
    const timeoutId=randomUUID();
    const res=await req("/v1/videos",{model:"matrix-model",prompt:"limited wait"},timeoutId);
    assert.equal(res.status,504);assert.equal((await res.json()).error.code,"local_engine_handoff_timeout");
    assert.equal(await outcome(timeoutId),"not_submitted");
    e.tasks.update(peer.id,{status:"succeeded"});await delay(250);
    assert.deepEqual(generation,[]);assert.equal(e.tasks.list().length,1);
});

test("a scenario route pointing to a Tela preset selects the Tela backend while keeping the public model name", async t => {
    const {e,preset,name,req} = await pair(t);
    updateModel(e,"matrix-model",{routing:{text:name,single:name,multi:preset}});
    const comfy = await req("/v1/videos",{model:"matrix-model",prompt:"fixture",dry_run:true});
    assert.equal(comfy.status,200);
    assert.equal((await comfy.json()).workflow,name,"纯文本场景仍走 ComfyUI 版");

    const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const tela = await req("/v1/videos",{model:"matrix-model",prompt:"fixture",images:[pixel,pixel],dry_run:true});
    assert.equal(tela.status,200);
    const body = await tela.json();
    assert.equal(body.model,"matrix-model","调用方看到的模型名不变");
    assert.equal(body.workflow,null,"多图场景已进入 Tela 分支");
    assert.equal(body.values.checkpoint,"fixture.safetensors");

    const plan = await req("/v1/models/matrix-model?video_workflow_plan=1&reference_count=2");
    assert.equal(plan.status,200);
    const planned = await plan.json();
    assert.equal(planned.id,preset);
    assert.equal(planned.driver,"tela");

    const comfyPlan = await req("/v1/models/matrix-model?video_workflow_plan=1&reference_count=0");
    assert.equal(comfyPlan.status,200);
    assert.match((await comfyPlan.json()).workflow_revision,/^v1:[a-f0-9]{64}$/);
});
