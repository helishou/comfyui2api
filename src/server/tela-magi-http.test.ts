import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { TELA_SAMPLERS, TELA_MAGI2_SAMPLERS } from "../runtime/tela-options.js";
import { listTelaPresets, saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";

async function open(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}

/** Minimal Tela stub for one family: records submissions and reports a finished task. */
function stubTela(label: string, checkpoint: string) {
    const submitted: Record<string, unknown>[] = [];
    const requests: string[] = [];
    const server = http.createServer(async (req, res) => {
        requests.push(`${req.method} ${req.url}`);
        res.setHeader("content-type", "application/json");
        const url = req.url ?? "";
        if (url === "/health") return res.end(JSON.stringify({ ok: true, ready: true, version: "0.6.3", jobs_queued: 0, jobs_in_progress: 0, vram_free_mb: 20000 }));
        if (url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: checkpoint, family: label, capabilities: { video: true, audio: true, image: true } }] }));
        if (url === "/v1/videos" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const text = Buffer.concat(chunks).toString("utf8").trim();
            submitted.push(text.startsWith("{") ? JSON.parse(text) : { raw: text });
            return res.writeHead(202).end(JSON.stringify({ id: `${label}-task-1`, status: "queued" }));
        }
        if (/^\/v1\/videos\/[^/]+\/content$/.test(url)) {
            res.setHeader("content-type", "video/mp4");
            return res.end(Buffer.from("fake-mp4"));
        }
        if (/^\/v1\/videos\/[^/]+$/.test(url)) {
            return res.end(JSON.stringify({ id: `${label}-task-1`, status: "completed", progress: 100 }));
        }
        res.statusCode = 404;
        res.end("{}");
    });
    return { server, submitted, requests };
}

test("MAGI-2 and H3 Tela families route independently through one gateway", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-magi-http-"));
    const h3Stub = stubTela("h3", "h3-checkpoint.safetensors");
    const magiStub = stubTela("magi2", "model.safetensors.index.json");
    const h3Url = await open(h3Stub.server);
    const magiUrl = await open(magiStub.server);
    const dirs = { dataDir: dir, workflowsDir: path.join(dir, "workflows"), mediaDir: path.join(dir, "media") };
    let engine: ReturnType<typeof createEngine> | undefined = createEngine({ dirs, tela: { url: h3Url }, telaMagi: { url: magiUrl, model: "model.safetensors.index.json" } });
    let server: http.Server | undefined = createEngineServer(engine, { token: "owner" });
    const base = await open(server);
    t.after(async () => {
        if (server) await close(server);
        engine?.close();
        await close(h3Stub.server);
        await close(magiStub.server);
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const request = (root: string, route: string, method = "GET", payload?: unknown) => fetch(root + route, {
        method, headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
    });

    // Seed one saved preset per family (MAGI presets have no ComfyUI workflow conversion source).
    const magiSource = "AIwood-MAGI2/model.safetensors.index.json";
    const magiId = "tela-magi2-preset-" + "a1".repeat(12);
    const h3Source = "fixture-h3.json";
    const h3Id = telaPresetId(h3Source);
    saveTelaPreset(engine.settings, {
        id: magiId, title: "MAGI-2 fixture", sourceWorkflow: magiSource, family: "magi2",
        defaults: { size: "608x352", seconds: 1, fps: 12.5, steps: 8 }, frameSlots: [], loras: [],
        checkpoint: "model.safetensors.index.json", sourceCheckpoints: ["model.safetensors.index.json"],
    }, []);
    saveTelaPreset(engine.settings, {
        id: h3Id, title: "H3 fixture", sourceWorkflow: h3Source,
        defaults: { size: "864x480", seconds: 5, steps: 8 }, frameSlots: [], loras: [],
        checkpoint: "h3-checkpoint.safetensors", sourceCheckpoints: ["h3-checkpoint.safetensors"],
    }, listTelaPresets(engine.settings));

    // Catalog: both families are served; presets stay out of /v1/models, bare ids resolve as details.
    const workflows = await (await request(base, "/api/tela-workflows")).json();
    assert.equal(workflows.enabled, true);
    assert.deepEqual(new Set((workflows.data as Array<{ id: string }>).map(row => row.id)), new Set([magiId, h3Id]));
    const listed = (await (await request(base, "/v1/models")).json()).data as Array<{ id: string }>;
    assert.ok(!listed.some(item => item.id === magiId || item.id === h3Id || item.id === "tela-h3" || item.id === "tela-magi2"),
        "bare Tela ids and presets are not directory models");

    for (const [family, expected] of [["h3", TELA_SAMPLERS], ["magi2", TELA_MAGI2_SAMPLERS]] as const) {
        const catalog = await (await request(base, "/api/tela-workflows/checkpoints?family=" + family)).json();
        assert.deepEqual(catalog.samplers, [...expected]);
    }
    const magiDetail = await (await request(base, "/v1/models/tela-magi2")).json();
    assert.equal(magiDetail.id, "tela-magi2");
    assert.equal(magiDetail.family, "magi2");
    assert.equal(magiDetail.title, "Tela · MAGI-2");
    assert.deepEqual(magiDetail.fields.filter((f: { id: string }) => f.id === "width" || f.id === "height").map((f: { id: string; default: number; step: number; min: number }) => [f.id, f.default, f.step, f.min]),
        [["width", 608, 16, 64], ["height", 352, 16, 64]]);
    assert.ok(magiDetail.standard_params.supported.includes("fps"));
    const h3Detail = await (await request(base, "/v1/models/tela-h3")).json();
    assert.equal(h3Detail.id, "tela-h3");
    assert.equal(h3Detail.family, undefined, "H3 keeps its original detail shape");
    assert.equal(h3Detail.fields.find((f: { id: string }) => f.id === "width").default, 1280);
    assert.equal(h3Detail.fields.find((f: { id: string }) => f.id === "width").step, 32);
    assert.ok(!h3Detail.standard_params.supported.includes("fps"));

    const magiPresetDetail = await (await request(base, `/v1/models/${magiId}`)).json();
    assert.equal(magiPresetDetail.family, "magi2");
    assert.equal(magiPresetDetail.checkpoint, "model.safetensors.index.json");
    assert.equal(magiPresetDetail.defaults.fps, 12.5);
    assert.equal((await request(base, `/v1/models/${"tela-magi2-preset-" + "f".repeat(24)}`)).status, 404,
        "an unsaved MAGI preset id is not served by the bare-id rule");

    // Dry run: MAGI family accepts fps and routes to the MAGI endpoint; H3 family rejects a non-24 fps.
    const magiDry = await (await request(base, "/v1/videos", "POST", { model: magiId, prompt: "lantern", dry_run: true })).json();
    assert.equal(magiDry.execution_route.workflowId, magiId);
    assert.equal(magiDry.execution_route.nativeModel, "model.safetensors.index.json");
    assert.equal(magiDry.values.size, "608x352");
    assert.equal(magiDry.values.fps, 12.5);
    assert.equal(magiDry.values.steps, 8);
    assert.equal(magiDry.values.checkpoint, "model.safetensors.index.json");
    const magiOverride = await (await request(base, "/v1/videos", "POST", { model: magiId, prompt: "lantern", fps: 25, width: 640, height: 384, dry_run: true })).json();
    assert.equal(magiOverride.values.fps, 25);
    assert.equal(magiOverride.values.size, "640x384");
    for (const sampler of TELA_MAGI2_SAMPLERS) {
        const result = await request(base, "/v1/videos", "POST", { model: magiId, prompt: "lantern", sampler, dry_run: true });
        assert.equal(result.status, 200, await result.clone().text());
        assert.equal((await result.json()).values.sampler, sampler);
    }
    for (const sampler of TELA_SAMPLERS.filter(s => !TELA_MAGI2_SAMPLERS.some(v => v === s))) {
        assert.equal((await request(base, "/v1/videos", "POST", { model: magiId, prompt: "lantern", sampler, dry_run: true })).status, 400);
    }
    const h3UniPC = await request(base, "/v1/videos", "POST", { model: h3Id, prompt: "h3", sampler: "unipc", dry_run: true });
    assert.equal(h3UniPC.status, 200, await h3UniPC.clone().text());
    assert.equal((await h3UniPC.json()).values.sampler, "unipc");
    const h3Dry = await (await request(base, "/v1/videos", "POST", { model: h3Id, prompt: "h3", dry_run: true })).json();
    assert.equal(h3Dry.execution_route.workflowId, h3Id);
    assert.equal(h3Dry.execution_route.nativeModel, "h3-checkpoint.safetensors");
    assert.equal(h3Dry.values.size, "864x480");
    assert.equal(h3Dry.values.fps, undefined);
    assert.equal((await request(base, "/v1/videos", "POST", { model: h3Id, prompt: "h3", fps: 30, dry_run: true })).status, 400);
    assert.equal((await request(base, "/v1/videos", "POST", { model: h3Id, prompt: "h3", width: 860, height: 480, dry_run: true })).status, 400,
        "H3 width still requires multiples of 32");

    // Native creation is separate from conversion, enforces family catalog
    // membership, and survives listing, editing, duplication and restart.
    const createNative = (payload: unknown) => request(base, "/api/tela-workflows", "POST", payload);
    assert.equal((await createNative({family:"magi2",title:"wrong",checkpoint:"h3-checkpoint.safetensors"})).status,400);
    const nativeMagi = await createNative({family:"magi2",title:"New MAGI",checkpoint:"model.safetensors.index.json",llm:{enabled:true,promptFormat:"magi2-i2v"}});
    assert.equal(nativeMagi.status,201,await nativeMagi.clone().text());
    const n = (await nativeMagi.json()).preset;
    assert.match(n.sourceWorkflow,/^native\/tela\/magi2\//);
    assert.equal(n.family,"magi2"); assert.equal(n.defaults.fps,12.5);assert.equal(n.defaults.sampler,"unipc"); assert.equal(n.llm.promptFormat,"magi2-i2v");
    const nativeH3 = await createNative({family:"h3",title:"New H3",checkpoint:"h3-checkpoint.safetensors"});
    assert.equal(nativeH3.status,201,await nativeH3.clone().text());
    const h = (await nativeH3.json()).preset;
    assert.match(h.id,/^tela-h3-preset-/);assert.equal(h.defaults.seconds,6);assert.equal(h.loras.length,0);
    assert.equal(listTelaPresets(engine.settings).length,4);
    const patchMagi = (sampler: string) => request(base, "/api/tela-workflows/" + n.id, "PUT", { defaults: { ...n.defaults, sampler } });
    assert.equal((await patchMagi("er_sde")).status, 400);
    assert.equal((await patchMagi("unipc")).status, 200);
    assert.equal(listTelaPresets(engine.settings).find(p => p.id === n.id)?.defaults.sampler, "unipc");
    const copied = await request(base,"/api/tela-workflows/"+n.id+"/duplicate","POST",{title:"New MAGI copy"});
    assert.equal(copied.status,201);const clone=(await copied.json()).preset;assert.notEqual(clone.id,n.id);assert.deepEqual(clone.llm,n.llm);
    assert.equal((await request(base,"/api/tela-workflows/"+h.id,"PUT",{defaults:{size:"864x480",seconds:4}})).status,200);
    const nativeDry=await (await request(base,"/v1/videos","POST",{model:h.id,prompt:"native dry",dry_run:true})).json();
    assert.equal(nativeDry.values.size,"864x480");assert.equal(nativeDry.values.seconds,4);
    assert.equal(magiStub.submitted.length,0);assert.equal(h3Stub.submitted.length,0);

    // An old invalid default must remain visible, not silently disappear into the engine default.
    const legacyId = "tela-magi2-preset-" + "b2".repeat(12);
    saveTelaPreset(engine.settings, {
        id: legacyId, title: "legacy MAGI", sourceWorkflow: "legacy", family: "magi2",
        defaults: { sampler: "er_sde" }, checkpoint: "model.safetensors.index.json", frameSlots: [], loras: [],
    }, listTelaPresets(engine.settings));
    assert.equal(listTelaPresets(engine.settings).find(p => p.id === legacyId)?.defaults.sampler, "er_sde");
    assert.equal((await request(base, "/v1/videos", "POST", { model: legacyId, prompt: "legacy", dry_run: true })).status, 400);
    assert.equal((await request(base, "/api/tela-workflows/" + legacyId, "PUT", { defaults: { sampler: "unipc" } })).status, 200);
    assert.equal(listTelaPresets(engine.settings).find(p => p.id === legacyId)?.defaults.sampler, "unipc");

    // Real submissions hit only their own Tela service.
    const magiSubmit = await request(base, "/v1/videos", "POST", { model: magiId, prompt: "magi submit", seed: 7, sampler: "unipc" });
    assert.equal(magiSubmit.status, 200, await magiSubmit.clone().text());
    const magiTask = await magiSubmit.json();
    for (let tries = 0; !magiStub.submitted.length && tries < 150; tries++) await sleep(20);
    assert.equal(magiStub.submitted.length, 1);
    assert.equal(h3Stub.submitted.length, 0, "MAGI submission must not touch the H3 Tela endpoint");
    const magiBody = magiStub.submitted[0];
    assert.equal(magiBody.prompt, "magi submit");
    assert.equal(magiBody.size, "608x352");
    assert.equal(magiBody.seconds, 1);
    assert.equal(magiBody.fps, 12.5);
    assert.equal(magiBody.seed, 7);
    assert.equal(magiBody.sampler, "unipc");
    assert.equal(magiBody.model, "model.safetensors.index.json");
    assert.equal(engine.tasks.get(magiTask.id)?.params.telaFamily, "magi2");
    assert.ok(!h3Stub.requests.some(line => !line.startsWith("GET")), "no generation request reached H3");

    const h3Submit = await request(base, "/v1/videos", "POST", { model: h3Id, prompt: "h3 submit" });
    assert.equal(h3Submit.status, 200, await h3Submit.clone().text());
    for (let tries = 0; !h3Stub.submitted.length && tries < 150; tries++) await sleep(20);
    assert.equal(h3Stub.submitted.length, 1);
    assert.equal(magiStub.submitted.length, 1, "H3 submission must not touch the MAGI endpoint");
    assert.equal(h3Stub.submitted[0].model, "h3-checkpoint.safetensors");
    assert.equal(h3Stub.submitted[0].size, "864x480");
    assert.equal("fps" in h3Stub.submitted[0], false);

    const events=engine.tasks.events(magiTask.id);
    assert.equal(events.filter(e=>e.type==="tela.window_unverified").length,1);
    assert.equal(events.some(e=>e.type==="tela.window_plan"||e.type==="tela.window_rejected"),false);
    assert.equal(magiStub.submitted.length,1);

    // A gateway with only the H3 endpoint configured does not serve the MAGI family.
    await close(server);
    engine.close();
    server = undefined;
    engine = undefined;
    engine = createEngine({ dirs, tela: { url: h3Url } });
    server = createEngineServer(engine, { token: "owner" });
    const base2 = await open(server);
    assert.equal((await request(base2, "/v1/models/tela-magi2")).status, 404);
    assert.equal((await request(base2, `/v1/models/${magiId}`)).status, 503, "a saved MAGI preset reports the missing MAGI endpoint");
    assert.equal((await request(base2, "/v1/videos", "POST", { model: magiId, prompt: "no endpoint", dry_run: true })).status, 503);
    assert.equal((await request(base2, "/v1/models/tela-h3")).status, 200);
    assert.equal((await request(base2, "/api/tela-workflows")).status, 200);
    assert.deepEqual((await (await request(base2, "/api/tela-workflows/checkpoints?family=magi2")).json()).samplers, [...TELA_MAGI2_SAMPLERS]);
    assert.equal(listTelaPresets(engine.settings).find(p=>p.id===n.id)?.defaults.sampler, "unipc");
    assert.ok(listTelaPresets(engine.settings).some(p=>p.id===clone.id && p.llm?.promptFormat==="magi2-i2v"));
    assert.equal((await request(base2,"/api/tela-workflows","POST",{family:"magi2",title:"offline",checkpoint:"model.safetensors.index.json"})).status,503);
});

test("real gateway HTTP admission keeps independent Tela requests behind multisegment owner until explicit release",async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"tela-batch-order-"));
    const upstream=stubTela("magi2","checkpoint.safetensors");
    const upstreamUrl=await open(upstream.server);
    const engine=createEngine({dirs:{dataDir:dir},telaMagi:{url:upstreamUrl,model:"checkpoint.safetensors"}});
    const server=createEngineServer(engine,{token:"owner"});const base=await open(server);
    t.after(async()=>{await close(server);engine.close();await close(upstream.server);fs.rmSync(dir,{recursive:true,force:true});});
    const httpCall=(route:string,body?:unknown,headers:Record<string,string>={})=>fetch(base+route,{method:body===undefined?"GET":"POST",headers:{authorization:"Bearer owner","content-type":"application/json",...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const batch="/api/canvas-video-batches";
    const group={id:"group-a",queuePolicy:"exclusive",segments:[{key:"a",label:"A",model:"tela-magi2"},{key:"b",label:"B",model:"tela-magi2"}]};
    assert.equal((await httpCall(batch,group)).status,200);
    assert.equal((await httpCall(batch+"/group-a/lease",{})).status,200);
    const post=(prompt:string,key?:string)=>httpCall("/v1/videos",{model:"tela-magi2",prompt},key?{"x-canvas-video-request-id":crypto.randomUUID(),"x-canvas-batch-id":"group-a","x-canvas-batch-segment":key}:{});
    assert.equal((await post("A1","a")).status,200);
    for(let i=0;i<100&&upstream.submitted.length<1;i++)await sleep(20);
    let foreignDone=false;const foreign=post("foreign").then(r=>{foreignDone=true;return r;});
    await sleep(150);assert.equal(foreignDone,false);assert.equal(upstream.submitted.length,1);
    assert.equal((await post("A2","b")).status,200);
    for(let i=0;i<100&&upstream.submitted.length<2;i++)await sleep(20);
    assert.deepEqual(upstream.submitted.map(p=>p.prompt),["A1","A2"]);
    const list=await (await httpCall(batch)).json();assert.equal(list.admission.owner,"group-a");assert.equal(list.admission.waiting,1);
    assert.equal((await httpCall(batch+"/group-a/release",{})).status,200);
    assert.equal((await foreign).status,200);
    for(let i=0;i<100&&upstream.submitted.length<3;i++)await sleep(20);
    assert.deepEqual(upstream.submitted.map(p=>p.prompt),["A1","A2","foreign"]);
});

test("engine startup preserves saved MAGI-2 sampler choices, steps, timestamps and unset defaults", () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"tela-sampler-restart-"));
    const dirs={dataDir:dir,mediaDir:path.join(dir,"media")};
    let engine=createEngine({dirs});
    try {
        const rows=[
            {family:"magi2",id:"tela-magi2-preset-"+ "ab".repeat(12),sampler:"dpmpp_2m",steps:16},
            {family:"magi2",id:"tela-magi2-preset-"+ "cd".repeat(12),sampler:"euler",steps:21},
            {family:"magi2",id:"tela-magi2-preset-"+ "ef".repeat(12),steps:8},
            {family:"h3",id:"tela-h3-preset-"+ "12".repeat(12),sampler:"er_sde",steps:9}
        ].map(({sampler,steps,...r})=>({...r,title:r.id,sourceWorkflow:"native/tela/"+r.id,checkpoint:"fixture.safetensors",frameSlots:[],loras:[],defaults:{steps,...(sampler?{sampler}:{})},createdAt:"2026-01-01",updatedAt:"2026-01-02"}));
        engine.settings.set("tela.presets.v1",rows);
        // Model an installation which has never started the offending release.
        engine.settings.delete("tela.magi2.unipc_sampler_migration.v1");
        for(let i=0;i<2;i++){
            engine.close();engine=createEngine({dirs});
            assert.deepEqual(engine.settings.get("tela.presets.v1"),rows);
            assert.equal(engine.settings.get("tela.magi2.unipc_sampler_migration.v1"),undefined);
        }
        // Existing marker cannot justify guessing historical settings, either.
        engine.settings.set("tela.magi2.unipc_sampler_migration.v1",true);
        engine.close();engine=createEngine({dirs});
        assert.deepEqual(engine.settings.get("tela.presets.v1"),rows);
    } finally {engine.close();fs.rmSync(dir,{recursive:true,force:true});}
});
