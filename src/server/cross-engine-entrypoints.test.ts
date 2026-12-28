import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { mediaToolPath } from "../runtime/media-tools.js";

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
        if (p === "/v1/models" && driver === "tela") return json({ data:[{ id:"fixture.safetensors", capabilities:{video:true} }] });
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
    const req = (route: string, payload?: unknown, id?: string, signal?: AbortSignal, method?: string) => fetch(base+route, {
        signal,
        method:method ?? (payload === undefined ? "GET" : "POST"),headers:{authorization:"Bearer local-matrix","content-type":"application/json",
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
    assert.deepEqual(generation,[]);
    const waitingRows=e.tasks.list().filter(task=>task.id!==peer.id);
    assert.equal(waitingRows.length,2,"preparation rows remain visible for diagnostics");
    assert.ok(waitingRows.every(task=>task.status==="failed" && task.params.provisionPhase==="waiting" && e.tasks.events(task.id).every(event=>event.type!=="submitted")));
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

test("control /api/models exposes the same model catalog as public /v1/models, without Tela models", async t => {
    const {preset,req} = await pair(t);
    const control = (await (await req("/api/models")).json()) as { data: Array<Record<string, unknown>> };
    const pub = (await (await req("/v1/models")).json()) as { data: Array<Record<string, unknown>> };
    const controlIds = control.data.map(row => String(row.alias ?? row.name)).sort();
    const publicIds = pub.data.map(row => String(row.id)).sort();
    assert.deepEqual(controlIds,publicIds);
    assert.ok(!controlIds.includes("tela-h3"),"Tela 不作为 model 暴露");
    assert.ok(!controlIds.includes(preset),"Tela 预设是场景路由目标，不是 model");
    const tela = (await (await req("/api/tela-workflows")).json()).data as Array<{id:string}>;
    assert.ok(tela.some(row => row.id === preset),"Tela 预设仍可在场景路由中选择");
});

test("Tela preset survives as a scene route target and is deleted via /api/tela-workflows", async t => {
    const {e,preset,req} = await pair(t);
    const catalogIds = async (route: string) => ((await (await req(route)).json()).data as Array<Record<string, unknown>>)
        .map(row => String(route.startsWith("/v1") ? row.id : (row.alias ?? row.name))).sort();
    assert.deepEqual(await catalogIds("/api/models"),await catalogIds("/v1/models"));
    assert.equal((await req("/api/models/"+preset,undefined,undefined,undefined,"DELETE")).status,404);
    await updateModel(e,"matrix-model",{routing:{text:preset,single:preset,multi:preset}});
    const plan = await req("/v1/models/matrix-model?video_workflow_plan=1&reference_count=0");
    assert.equal(plan.status,200);
    assert.equal((await plan.json()).id,preset,"模型按场景路由到 Tela 版时返回 Tela 执行详情");
    assert.equal((await req("/v1/images/generations",{model:"matrix-model",prompt:"fixture"})).status,409,
        "指向 Tela 版的路由不用于非视频接口");

    const del = await req("/api/tela-workflows/"+preset,undefined,undefined,undefined,"DELETE");
    assert.equal(del.status,200);
    assert.ok(!((await (await req("/api/tela-workflows")).json()).data as Array<{id:string}>).some(row => row.id === preset));
    assert.deepEqual(await catalogIds("/api/models"),await catalogIds("/v1/models"));
});

test("Tela preset parameters can be edited and take effect on generation preview", async t => {
    const {preset,req} = await pair(t);
    const catalog = await req("/api/tela-workflows/checkpoints");
    assert.equal(catalog.status,200);
    assert.ok(Array.isArray((await catalog.json()).samplers));

    assert.equal((await req("/api/tela-workflows/"+preset,{defaults:{size:"960x545"}},undefined,undefined,"PUT")).status,400);
    assert.equal((await req("/api/tela-workflows/"+preset,{defaults:{seconds:6,frames:120}},undefined,undefined,"PUT")).status,400);
    assert.equal((await req("/api/tela-workflows/"+preset,{checkpoint:"not-installed.safetensors"},undefined,undefined,"PUT")).status,400);
    assert.equal((await req("/api/tela-workflows/missing",{title:"x"},undefined,undefined,"PUT")).status,404);

    const updated = await req("/api/tela-workflows/"+preset,{
        title:"renamed",
        defaults:{size:"960x544",seconds:5,seed:123,steps:8,cfg:1.2,audio:"none",sampler:"euler"},
        loras:[{file:"motion.safetensors",strength:0.75}],
    },undefined,undefined,"PUT");
    assert.equal(updated.status,200);
    const row = (await updated.json()).preset;
    assert.equal(row.title,"renamed");
    assert.equal(row.defaults.size,"960x544");
    assert.equal(row.defaults.seconds,5);
    assert.equal(row.defaults.steps,8);
    assert.deepEqual(row.loras,[{file:"motion.safetensors",strength:0.75}]);

    const preview = await req("/v1/videos",{model:preset,prompt:"fixture",dry_run:true});
    assert.equal(preview.status,200);
    const values = (await preview.json()).values;
    assert.equal(values.size,"960x544");
    assert.equal(values.seconds,5);
    assert.equal(values.seed,123);
    assert.equal(values.steps,8);
    assert.equal(values.cfg,1.2);
    assert.equal(values.audio,"none");
    assert.equal(values.sampler,"euler");
    assert.equal(values.checkpoint,"fixture.safetensors");

    const cleared = await req("/api/tela-workflows/"+preset,{defaults:{seconds:"",steps:"",seed:null},loras:[]},undefined,undefined,"PUT");
    assert.equal(cleared.status,200);
    const after = (await cleared.json()).preset;
    assert.equal(after.defaults.seconds,undefined);
    assert.equal(after.defaults.steps,undefined);
    assert.equal(after.defaults.seed,undefined);
    assert.deepEqual(after.loras,[]);
});

test("generation with ComfyUI offline logs the startup trigger first and fails fast", async t => {
    // 测试进程可能继承本机启动器环境变量：必须摘掉，避免真的拉起一个引擎进程。
    const saved: Array<[string, string | undefined]> = [];
    for (const key of Object.keys(process.env)) {
        if (/^COMFYUI2API_LAUNCH_/i.test(key)) { saved.push([key, process.env[key]]); delete process.env[key]; }
    }
    t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-autostart-"));
    const e = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:9" });
    const s = createEngineServer(e, { token: "t", syncTimeoutMs: 1000 });
    const base = await listen(s);
    t.after(async () => { await close(s); e.close(); await fs.rm(root, { recursive: true, force: true }); });
    const req = (route: string, payload?: unknown, method?: string) => fetch(base + route, {
        method: method ?? (payload === undefined ? "GET" : "POST"),
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const { name } = await e.workflows.upload("matrix.json", { "1": { class_type: "SaveImage", inputs: { filename_prefix: "matrix" } } });
    createModel(e, { name: "matrix-model", workflows: [name] });

    const started = Date.now();
    const res = await req("/v1/videos", { model: "matrix-model", prompt: "fixture" });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 409);
    assert.match(String((await res.json()).error?.message), /COMFYUI2API_LAUNCH_COMFYUI_EXE/, "未配置启动器时给出明确原因而不是挂到执行超时");

    const rows = e.tasks.list();
    assert.equal(rows.length, 1, "失败提交留下一条可归属的 failed 任务行");
    const task = rows[0];
    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", /COMFYUI2API_LAUNCH_COMFYUI_EXE/);
    const events = e.tasks.events(task.id);
    assert.equal(events[0]?.type, "engine_autostart", "任务日志第一条就是触发自动启动");
    assert.equal(events[0]?.payload.driver, "comfyui");
    assert.ok(elapsed < 30_000, `快速失败而不是悬到执行超时（实际 ${elapsed}ms）`);
});

test("mock mode still drives the full engine start flow instead of short-circuiting it", async t => {
    // 与上面同一套离线夹具：必须摘掉启动器环境变量，避免真的拉起进程。
    const saved: Array<[string, string | undefined]> = [];
    for (const key of Object.keys(process.env)) {
        if (/^COMFYUI2API_LAUNCH_/i.test(key)) { saved.push([key, process.env[key]]); delete process.env[key]; }
    }
    t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-mock-autostart-"));
    const e = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:9" });
    const s = createEngineServer(e, { token: "t", syncTimeoutMs: 1000 });
    const base = await listen(s);
    t.after(async () => { await close(s); e.close(); await fs.rm(root, { recursive: true, force: true }); });
    const req = (route: string, payload?: unknown, method?: string) => fetch(base + route, {
        method: method ?? (payload === undefined ? "GET" : "POST"),
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const { name } = await e.workflows.upload("matrix.json", { "1": { class_type: "SaveImage", inputs: { filename_prefix: "matrix" } } });
    createModel(e, { name: "matrix-model", workflows: [name] });

    // 开 mock：mock 只是不跑真实 GPU，拉起/事件链/收尾流程必须照常走。
    const on = await req("/api/debug", { enabled: true }, "PUT");
    assert.equal(on.status, 200);
    assert.equal((await on.json()).enabled, true);

    const res = await req("/v1/videos", { model: "matrix-model", prompt: "fixture" });
    assert.equal(res.status, 409, "mock 下引擎拉不起来同样如实失败，不伪造成功产物");
    assert.match(String((await res.json()).error?.message), /COMFYUI2API_LAUNCH_COMFYUI_EXE/);

    const rows = e.tasks.list();
    assert.equal(rows.length, 1);
    const task = rows[0];
    assert.equal(task.status, "failed");
    const events = e.tasks.events(task.id);
    assert.equal(events[0]?.type, "engine_autostart", "mock 下任务日志第一条仍是触发自动启动");
    assert.equal(events[0]?.payload.driver, "comfyui");

    // 关回 mock，避免 fixture 之间的设置串味。
    const off = await req("/api/debug", { enabled: false }, "PUT");
    assert.equal(off.status, 200);
});

test("mock mode returns a ComfyUI video artifact matching the requested resolution and seconds", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-comfy-mock-size-"));
    const comfyFake = http.createServer((req, res) => {
        const p = req.url || "";
        const json = (data: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
        if (p === "/system_stats") return json({ system: { ram_total: 8192, ram_free: 1024 }, devices: [{ type: "cuda", index: 0, vram_total: 8192, vram_free: 1024, torch_vram_total: 4096, torch_vram_free: 256 }] });
        if (p === "/queue") return json({ queue_pending: [], queue_running: [] });
        if (p === "/free") return json({ ok: true, status: "ok", vram_free_mb: 64, vram_total_mb: 512 });
        // mock 干跑会按 object_info 核对最终图：给夹具里两个节点最简的注册信息。
        if (p === "/object_info/SaveImage") return json({ SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", {}] } } } });
        if (p === "/object_info/LoadImage") return json({ LoadImage: { input: { required: { image: [["fixture.png"]] } } } });
        return json({});
    });
    const comfy = await listen(comfyFake);
    const e = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy, tela: { url: "http://127.0.0.1:9" } });
    const s = createEngineServer(e, { token: "t", syncTimeoutMs: 1000 });
    const base = await listen(s);
    t.after(async () => { await close(s); e.close(); await close(comfyFake); await fs.rm(root, { recursive: true, force: true }); });
    const req = (route: string, payload?: unknown, method?: string) => fetch(base + route, {
        method: method ?? (payload === undefined ? "GET" : "POST"),
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const { name } = await e.workflows.upload("matrix.json", {
        "1": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "matrix" } },
        "2": { class_type: "LoadImage", inputs: { image: "fixture.png" } },
    });
    createModel(e, { name: "matrix-model", workflows: [name] });

    const on = await req("/api/debug", { enabled: true }, "PUT");
    assert.equal(on.status, 200);

    const res = await req("/v1/videos", { model: "matrix-model", prompt: "fixture", width: 864, height: 480, seconds: 5 });
    const body = await res.json();
    assert.equal(res.status, 202, JSON.stringify(body));
    assert.equal(body.mock, true);
    assert.equal(body.size, "864x480");
    assert.equal(body.seconds, "5");

    const task = e.tasks.list().find(row => row.id === body.id);
    assert.ok(task);
    assert.equal(task.status, "succeeded");
    assert.equal(task.kind, "workflow", "mock 任务与真实工作流任务同 kind");
    assert.equal(task.model, name, "mock 任务记录解析到的工作流名");
    assert.equal(task.executor, "comfyui", "mock 任务记录执行平台，平台列不再退化成 kind");
    // 任务列表（/api/runs）按 model/executor 归档，不能显示成只有 kind 的 video。
    const run = (await (await req("/api/runs?limit=10")).json()) as { data: Array<{ taskId?: string; model?: string | null; workflow?: string | null; platform?: string | null; executionRoute?: { requestedModel: string; workflowId: string } }> };
    const listed = run.data.find(row => row.taskId === body.id);
    assert.ok(listed, "mock 任务出现在运行列表里");
    // The runtime's original model is still the executed workflow, but the
    // task-center row must preserve both requested aggregate and actual target.
    assert.equal(listed.model, "matrix-model");
    assert.equal(listed.workflow, name);
    assert.equal(listed.executionRoute?.requestedModel, "matrix-model");
    assert.equal(listed.executionRoute?.workflowId, name);
    // mock 现在也落一条 workflow 生成日志（任务详情要看得到引用素材与参数），平台列与真实工作流同口径。
    assert.equal(listed.platform, "workflow");
    assert.ok((await (await req(`/api/runs/${encodeURIComponent("task:" + body.id)}`)).json()).logs?.length, "mock 任务有生成日志");
    const result = task.result as { media?: Array<{ url: string; width?: number | null; height?: number | null; durationMs?: number | null }> } | undefined;
    assert.ok(result?.media?.[0]?.url, "mock 视频有可读媒体地址");
    const ffmpegReady = spawnSync(mediaToolPath("ffmpeg"), ["-version"], { stdio: "ignore" }).status === 0;
    if (ffmpegReady) {
        assert.equal(result?.media?.[0]?.width, 864);
        assert.equal(result?.media?.[0]?.height, 480);
        assert.equal(result?.media?.[0]?.durationMs, 5000);
    }

    const detail = await (await req(`/v1/videos/${body.id}`)).json();
    assert.equal(detail.seconds, "5");
    assert.equal(detail.size, "864x480");

    const off = await req("/api/debug", { enabled: false }, "PUT");
    assert.equal(off.status, 200);
});

test("mock mode finishes a Tela submission with a fake artifact without dispatching a real job", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-tela-mock-"));
    const generation: string[] = [];
    const contacted: string[] = [];
    const telaFake = http.createServer((req, res) => {
        const p = req.url || "";
        contacted.push(p);
        const json = (data: unknown, status = 200) => { res.writeHead(status, {"content-type":"application/json"}); res.end(JSON.stringify(data)); };
        if (req.method === "POST" && (p === "/v1/videos" || p === "/v1/video")) { generation.push(p); return json({}, 200); }
        if (p === "/health") return json({ ok:true, ready:true, status:"ok", vram_loaded:true,
            residency:{aux_resident:true,host_resident_bytes:1024*1024*1024},jobs_queued:0,jobs_in_progress:0 });
        if (p === "/v1/models") return json({ data:[{ id:"fixture.safetensors", capabilities:{video:true} }] });
        if (p === "/free") return json({ok:true,status:"ok",vram_free_mb:64,vram_total_mb:512});
        return json({});
    });
    const telaBase = await listen(telaFake);
    // ComfyUI 指向空闲端口：mock 的 Tela 提交不应被 peer 的显存交接门禁拦住。
    const e = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:9", tela: { url: telaBase } });
    const s = createEngineServer(e, { token: "t", syncTimeoutMs: 1000 });
    const base = await listen(s);
    t.after(async () => { await close(s); e.close(); await close(telaFake); await fs.rm(root, { recursive: true, force: true }); });
    const req = (route: string, payload?: unknown, method?: string) => fetch(base + route, {
        method: method ?? (payload === undefined ? "GET" : "POST"),
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const { name } = await e.workflows.upload("matrix.json", { "1": { class_type: "SaveImage", inputs: { filename_prefix: "matrix" } } });
    const preset = telaPresetId(name);
    saveTelaPreset(e.settings, { id: preset, title: "fixture", sourceWorkflow: name, defaults: {}, checkpoint: "fixture.safetensors", loras: [] }, []);

    const on = await req("/api/debug", { enabled: true }, "PUT");
    assert.equal(on.status, 200);

    const res = await req("/v1/videos", { model: preset, prompt: "fixture", size: "1920x1088", seconds: 5 });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.mock, true, "mock 下 Tela 分支返回假产物，而不是 409 mock_mode_enabled");
    assert.equal(body.status, "queued");
    assert.equal(body.size, "1920x1088", "mock 回执带上请求分辨率");
    assert.equal(body.seconds, "5", "mock 回执带上请求秒数");
    assert.ok(body.id);
    assert.deepEqual(generation, [], "mock 不向 Tela provider 提交真实任务");
    assert.deepEqual(contacted, [], "mock 不探测、不接触 Tela 引擎（零内存/显存占用）");

    const task = e.tasks.list().find(row => row.id === body.id);
    assert.ok(task);
    assert.equal(task.status, "succeeded");
    assert.equal(task.executor, "tela");
    const result = task.result as { mock?: boolean; media?: Array<{ url: string; width?: number | null; height?: number | null; durationMs?: number | null }> } | undefined;
    assert.equal(result?.mock, true);
    assert.ok(result?.media?.[0]?.url, "假产物有可读媒体地址");
    const ffmpegReady = spawnSync(mediaToolPath("ffmpeg"), ["-version"], { stdio: "ignore" }).status === 0;
    assert.equal(result?.media?.[0]?.durationMs, ffmpegReady ? 5000 : 1000, "假产物时长与请求秒数一致（无 ffmpeg 时退静态素材）");
    if (ffmpegReady) {
        assert.equal(result?.media?.[0]?.width, 1920, "假产物分辨率与请求一致");
        assert.equal(result?.media?.[0]?.height, 1088, "假产物分辨率与请求一致");
    }

    const detail = await (await req(`/v1/videos/${body.id}`)).json();
    assert.equal(detail.seconds, "5");
    assert.equal(detail.size, "1920x1088");

    const off = await req("/api/debug", { enabled: false }, "PUT");
    assert.equal(off.status, 200);
});

test("mock mode finishes Tela submissions without starting the engine", async t => {
    const saved: Array<[string, string | undefined]> = [];
    for (const key of Object.keys(process.env)) {
        if (/^COMFYUI2API_LAUNCH_/i.test(key)) { saved.push([key, process.env[key]]); delete process.env[key]; }
    }
    t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-tela-mock-autostart-"));
    const e = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:9", tela: { url: "http://127.0.0.1:9" } });
    const s = createEngineServer(e, { token: "t", syncTimeoutMs: 1000 });
    const base = await listen(s);
    t.after(async () => { await close(s); e.close(); await fs.rm(root, { recursive: true, force: true }); });
    const req = (route: string, payload?: unknown, method?: string) => fetch(base + route, {
        method: method ?? (payload === undefined ? "GET" : "POST"),
        headers: { authorization: "Bearer t", "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const { name } = await e.workflows.upload("matrix.json", { "1": { class_type: "SaveImage", inputs: { filename_prefix: "matrix" } } });
    const preset = telaPresetId(name);
    saveTelaPreset(e.settings, { id: preset, title: "fixture", sourceWorkflow: name, defaults: {}, checkpoint: "fixture.safetensors", loras: [] }, []);

    const on = await req("/api/debug", { enabled: true }, "PUT");
    assert.equal(on.status, 200);

    // Tela 离线且未配置启动器：mock 不拉起引擎，直接成功回假产物，不走 autostart。
    const res = await req("/v1/videos", { model: preset, prompt: "fixture" });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.mock, true, "mock 直接返回假产物，不因离线/无启动器失败");
    assert.ok(body.id);

    const rows = e.tasks.list();
    assert.equal(rows.length, 1);
    const task = rows[0];
    assert.equal(task.status, "succeeded");
    assert.equal(task.executor, "tela");
    const result = task.result as { mock?: boolean; media?: Array<{ url: string }> } | undefined;
    assert.equal(result?.mock, true);
    assert.ok(result?.media?.[0]?.url, "假产物有可读媒体地址");
    const events = e.tasks.events(task.id);
    assert.ok(!events.some(event => event.type.startsWith("engine_")), "mock 不产生引擎拉起事件");

    const off = await req("/api/debug", { enabled: false }, "PUT");
    assert.equal(off.status, 200);
});

test("copy Tela presets independently without starting either engine, losing provenance or rebinding routes", async t => {
    const { e, preset, name, req, mutations } = await pair(t);
    const original = (await (await req("/api/tela-workflows")).json()).data[0];
    await req("/api/tela-workflows/"+preset,{title:"原预设",defaults:{size:"960x544",seconds:5,seed:42,steps:8,cfg:1.2},loras:[{file:"motion.safetensors",strength:0.75}]},undefined,undefined,"PUT");
    const updated = (await (await req("/api/tela-workflows")).json()).data.find((p:any)=>p.id===preset);
    const route = "/api/tela-workflows/"+preset+"/duplicate";
    const a = await req(route,{title:"副本"});
    assert.equal(a.status,201); const copy=(await a.json()).preset;
    const b = await req(route,{title:"副本"});
    assert.equal(b.status,201); const copy2=(await b.json()).preset;
    assert.notEqual(copy.id,preset); assert.notEqual(copy2.id,copy.id);
    assert.equal(copy.title,"副本"); assert.equal(copy2.title,"副本 (2)");
    assert.equal(copy.sourceWorkflow,name);
    assert.deepEqual(copy.defaults,updated.defaults);
    assert.deepEqual(copy.loras,updated.loras);
    assert.equal(copy.checkpoint,updated.checkpoint);
    assert.equal(original.id,preset);
    const list = (await (await req("/api/tela-workflows")).json()).data;
    assert.equal(list.length,3);
    assert.deepEqual(list.find((p:any)=>p.id===preset),updated);
    assert.equal((await req("/v1/models/"+copy.id)).status,200);
    const preview = await req("/v1/videos",{model:copy.id,prompt:"fixture",dry_run:true});
    assert.equal(preview.status,200);
    assert.equal((await preview.json()).values.seed,42);
    assert.equal((await req("/api/tela-workflows/"+copy.id,{defaults:{seed:123,steps:9}},undefined,undefined,"PUT")).status,200);
    const edited = (await (await req("/api/tela-workflows")).json()).data;
    assert.equal(edited.find((p:any)=>p.id===copy.id).defaults.seed,123);
    assert.equal(edited.find((p:any)=>p.id===preset).defaults.seed,42);
    assert.equal((await req("/api/tela-workflows/"+copy.id,undefined,undefined,undefined,"DELETE")).status,200);
    assert.equal((await (await req("/api/tela-workflows")).json()).data.length,2);
    assert.equal((await req("/api/tela-workflows/missing/duplicate",{})).status,404);
    assert.equal((await req(route,{title:"x".repeat(201)})).status,400);
    assert.deepEqual(mutations,[]);
    assert.equal(e.tasks.list().length,0);
});
