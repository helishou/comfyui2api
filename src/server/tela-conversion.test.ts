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
import { previewTelaPreset } from "../workflows/tela-preset.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";

async function open(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}

const sourceCheckpoint = "minimax_h3_ref2va_pruned_int8_convrot.safetensors";
const otherCheckpoint = "alternate_h3.safetensors";
const graph = {
    "1": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { width: ["2", 0], height: 704, length: ["4", 1], prompt: "PRIVATE_PROMPT", ref_image: ["5", 0] } },
    "2": { class_type: "PrimitiveInt", inputs: { value: 1280 } },
    "3": { class_type: "PrimitiveFloat", inputs: { value: 8 } },
    "4": { class_type: "ComfyMathExpression", inputs: { expression: "max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17", "values.a": ["3", 0] } },
    "5": { class_type: "LoadImage", inputs: { image: "/tmp/private-reference.png" } },
    "6": { class_type: "RandomNoise", inputs: { noise_seed: 27 } },
    "7": { class_type: "BasicScheduler", inputs: { steps: 23 } },
    "8": { class_type: "SamplerCustomAdvanced", inputs: { latent_image: ["1", 1], noise: ["6", 0], sigmas: ["7", 0], guider: ["15", 0] } },
    "9": { class_type: "CreateVideo", inputs: { images: ["8", 0], fps: 30 } },
    "10": { class_type: "SaveVideo", inputs: { video: ["9", 0] } },
    "11": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "Minimax/character.safetensors", strength_model: 0.6, model: ["13", 0] } },
    "14": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "turbo.safetensors", strength_model: 0.85, model: ["11", 0] } },
    "15": { class_type: "CFGGuider", inputs: { model: ["14", 0], cfg: 2.25 } },
    "13": { class_type: "UNETLoader", inputs: { unet_name: "secret-folder/" + sourceCheckpoint } },
    "12": { class_type: "BasicScheduler", inputs: { steps: 74 } }, // disconnected and ignored
};

test("native UI workflow presets use supported defaults and exclude custom data", () => {
    const widgets = {
        "画面比例": "16:9", "百万像素": 0.4, "时长秒": 5.5, "固定随机种子": false, "随机种子": 123,
        "采样步数": 12, "模型": "private-checkpoint.safetensors", "启用锁音频": true,
    };
    const workflow = { nodes: [{
        id: 1, type: "NanFengH3MultiReferenceGeneratorV15", widgets_values_named: widgets,
        inputs: Object.keys(widgets).map(name => ({ name, widget: { name } })),
    }] };
    const before = JSON.stringify(workflow);
    const preview = previewTelaPreset({ name: "native.json", workflow, config: { title: "", backend: "", operation: "", description: "", fields: [] } },
        convertComfyWorkflowToApi(workflow));
    assert.deepEqual(preview.preset.defaults, { size: "864x480", seconds: 5.5, seed: -1, steps: 12 });
    assert.match(preview.warnings.join(" "), /锁音频/);
    assert.deepEqual(preview.preset.sourceCheckpoints, ["private-checkpoint.safetensors"]);
    assert.equal(JSON.stringify(workflow), before);
});

test("CFG conversion follows the selected sampler guider and ignores disconnected nodes", () => {
    const workflow = structuredClone(graph) as Record<string, {class_type: string; inputs: Record<string, unknown>}>;
    workflow["99"] = {class_type: "CFGGuider", inputs: {model: ["14", 0], cfg: 13}};
    const preview = () => previewTelaPreset({name: "cfg.json", workflow, config: {
        title: "", backend: "", operation: "", description: "", fields: [],
    }}, workflow);
    assert.equal(preview().preset.defaults.cfg, 2.25);
    workflow["8"].inputs.guider = ["99", 0];
    assert.equal(preview().preset.defaults.cfg, 13);
    workflow["99"].class_type = "BasicGuider";
    assert.equal(preview().preset.defaults.cfg, undefined);
});

test("local HTTP: convert, persist, discover, dry-run, and submit via stub Tela without changing source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-conversion-"));
    const submitted: Record<string, unknown>[] = [];
    let oldTela = false;
    const stub = http.createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [
            { id: sourceCheckpoint, capabilities: { video: true } },
            { id: otherCheckpoint, capabilities: { video: true } },
            { id: "image.safetensors", capabilities: { video: false } },
            { id: "upscaler.safetensors", upscaler: true, capabilities: { video: true } },
        ] }));
        if (req.url === "/v1/videos" && req.method === "POST") {
            const body: Buffer[] = [];
            for await (const chunk of req) body.push(chunk);
            submitted.push(JSON.parse(Buffer.concat(body).toString()));
            if (oldTela) return res.writeHead(400).end(JSON.stringify({error:{message:"option 'lora' is not allowed over HTTP",param:"options"}}));
            return res.writeHead(202).end('{"id":"stub-1","status":"queued"}');
        }
        return res.end('{"status":"in_progress"}');
    });
    const url = await open(stub);
    const dirs = { dataDir: dir, workflowsDir: path.join(dir, "workflows"), mediaDir: path.join(dir, "media") };
    let engine = createEngine({ dirs });
    let server = createEngineServer(engine, { token: "owner" });
    let base = await open(server);
    const request = (route: string, method = "GET", payload?: unknown, token = "owner") => fetch(base + route, {
        method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    try {
        const file = await engine.workflows.upload("有 参考的 H3.json", graph);
        const name = `/api/workflows/${encodeURIComponent(file.name)}`;
        const endpoint = `${name}/tela-conversion`;
        const original = fs.readFileSync(path.join(dirs.workflowsDir, file.name), "utf8");
        const imageWorkflow = await engine.workflows.upload("h3 image.json", {
            "1": { class_type: "MiniMaxH3ImageToVideo", inputs: {} },
            "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
            "3": { class_type: "SaveVideo", inputs: {} },
        });
        assert.equal((await request(`/api/workflows/${encodeURIComponent(imageWorkflow.name)}/tela-conversion`)).status, 400);
        assert.equal((await request(endpoint, "GET", undefined, "wrong")).status, 401);
        assert.equal((await (await request(name)).json()).telaConvertible, true);
        const preview = await (await request(endpoint)).json();
        assert.equal(preview.enabled, false);
        assert.deepEqual(preview.preset.defaults, { size: "1280x704", seconds: 8, seed: 27, steps: 23, cfg: 2.25 });
        assert.match(preview.warnings.join(" "), /CFG 大于 1/);
        assert.match(preview.warnings.join(" "), /24 fps/);
        assert.deepEqual(preview.preset.sourceCheckpoints, [sourceCheckpoint]);
        assert.doesNotMatch(JSON.stringify(preview), /secret-folder/);
        assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_PROMPT|private-reference/);
        assert.deepEqual(preview.preset.loras, [{file:"character.safetensors",strength:0.6},{file:"turbo.safetensors",strength:0.85}]);
        assert.match(preview.warnings.join(" "), /裸文件名/);
        assert.ok(!JSON.stringify(preview).includes("Minimax/"));
        assert.deepEqual(await (await request("/api/tela-workflows")).json(), { data: [], enabled: false });
        assert.equal((await request(endpoint, "POST", { revision: "stale" })).status, 409);
        const saved = await request(endpoint, "POST", { revision: preview.revision, defaults: { seed: 79 } });
        assert.equal(saved.status, 201);
        const { preset } = await saved.json();
        assert.equal(preset.defaults.seed, 27);
        assert.equal((await request(endpoint, "POST", { revision: preview.revision })).status, 409);
        assert.equal(submitted.length, 0);
        assert.equal(fs.readFileSync(path.join(dirs.workflowsDir, file.name), "utf8"), original);
        assert.equal((await request("/v1/videos", "POST", { model: preset.id, prompt: "test" })).status, 503);

        await close(server);
        engine.close();
        engine = createEngine({ dirs, tela: { url, model: "test-backend-model" } });
        server = createEngineServer(engine, { token: "owner" });
        base = await open(server);
        const stored = await (await request("/api/tela-workflows")).json();
        assert.equal(stored.data[0].id, preset.id);
        assert.deepEqual(stored.data[0].loras, preview.preset.loras);
        assert.equal(stored.enabled, true);
        const models = await (await request("/v1/models")).json();
        assert.equal(models.data.find((item: { id: string }) => item.id === preset.id)?.driver, "tela");
        assert.equal((await request("/v1/videos", "POST", { model: preset.id, prompt: "test" })).status, 409);
        const live = await (await request(endpoint)).json();
        assert.equal(live.preset.checkpoint, sourceCheckpoint);
        assert.deepEqual(live.checkpoints, [otherCheckpoint, sourceCheckpoint]);
        assert.equal((await request(endpoint, "POST", { revision: live.revision, checkpoint: "image.safetensors" })).status, 409);
        assert.equal((await request(endpoint, "POST", { revision: live.revision })).status, 200);
        const detail = await (await request(`/v1/models/${preset.id}?video_workflow_plan=1`)).json();
        assert.equal(detail.checkpoint, sourceCheckpoint);
        assert.equal(detail.workflow_revision, null);
        assert.deepEqual(detail.defaults, preview.preset.defaults);
        const verify = await (await request("/v1/videos", "POST", {
            model: preset.id, prompt: "Use the supplied frame.", frames: 141, width: 960, height: 544, dry_run: true,
        })).json();
        assert.equal(verify.model, preset.id);
        assert.equal(verify.values.frames, 141);
        assert.equal(verify.values.seconds, undefined);
        assert.equal(verify.values.size, "960x544");
        assert.equal(verify.values.steps, 23);
        assert.equal(verify.values.checkpoint, sourceCheckpoint);
        assert.equal(verify.values.cfg, 2.25);
        const alternate = await (await request("/v1/videos", "POST", { model: preset.id, prompt: "Override", cfg: 1, dry_run: true })).json();
        assert.equal(alternate.values.cfg, 1);
        assert.deepEqual(verify.values.loras, preview.preset.loras);
        assert.equal(submitted.length, 0);
        assert.equal((await request("/v1/videos/pinned", "POST", { model: preset.id, prompt: "test" })).status, 409);

        const task = await (await request("/v1/videos", "POST", { model: preset.id, prompt: "test via local stub", options: ["lora=wrong.safetensors:2"], loras: [{file:"wrong.safetensors", strength: 2}] })).json();
        for (let tries = 0; !submitted.length && tries < 150; tries++) await sleep(20);
        assert.deepEqual(submitted, [{ prompt: "test via local stub", size: "1280x704", seconds: 8, seed: 27, steps: 23, cfg: 2.25, model: sourceCheckpoint, options: ["lora=none", "lora=character.safetensors:0.6:branch", "lora=turbo.safetensors:0.85:branch"] }]);
        assert.equal(task.model, preset.id);
        assert.equal(engine.tasks.get(task.id)?.model, preset.id);

        // Later source edits do not change a saved snapshot. Preview and update deliberately.
        await engine.workflows.saveWorkflow(file.name, { ...graph, "7": { class_type: "BasicScheduler", inputs: { steps: 24 } } });
        const changed = await (await request(endpoint)).json();
        assert.equal(changed.preset.defaults.steps, 24);
        assert.equal(changed.current.defaults.steps, 23);
        const updated = await (await request(endpoint, "POST", { revision: changed.revision })).json();
        assert.equal(updated.preset.id, preset.id);
        assert.equal(updated.preset.defaults.steps, 24);
        await engine.workflows.saveWorkflow(file.name, { ...graph, "13": { class_type: "UNETLoader", inputs: { unet_name: "unknown.safetensors" } } });
        const unmatched = await (await request(endpoint)).json();
        assert.equal(unmatched.preset.checkpoint, undefined);
        assert.equal((await request(endpoint, "POST", { revision: unmatched.revision })).status, 409);
        const replaced = await (await request(endpoint, "POST", { revision: unmatched.revision, checkpoint: otherCheckpoint })).json();
        assert.equal(replaced.preset.checkpoint, otherCheckpoint);
        assert.equal(submitted.length, 1);
        oldTela = true;
        const legacyFailure = await (await request("/v1/videos", "POST", {model:preset.id,prompt:"old Tela"})).json();
        for (let tries=0; tries<100 && engine.tasks.get(legacyFailure.id)?.status !== "failed"; tries++) await sleep(20);
        assert.match(engine.tasks.get(legacyFailure.id)?.error ?? "", /PR #419/);
        assert.equal(submitted.length,2, "No retry without options");
        const rows = engine.settings.get("tela.presets.v1") as Array<Record<string, unknown>>;
        engine.settings.set("tela.presets.v1",rows.map(({loras,...row})=>row));
        const oldPreset=await request("/v1/videos","POST",{model:preset.id,prompt:"old preset"});
        assert.equal(oldPreset.status,409);
        assert.equal((await oldPreset.json()).error.code,"tela_lora_reconversion_required");
        assert.equal(submitted.length,2);
        assert.equal((await request(`/api/tela-workflows/${preset.id}`, "DELETE")).status, 200);
        assert.equal((await request(name)).status, 200);
        assert.equal((await request(`/v1/models/${preset.id}`)).status, 404);
    } finally {
        engine.close();
        await Promise.all([close(server), close(stub)]);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});


function convert(workflow: Record<string, unknown>, fields: import("../contracts.js").WorkflowField[] = []) {
    return previewTelaPreset({name:"lora.json",workflow,config:{title:"",backend:"",operation:"",description:"",fields}},
        convertComfyWorkflowToApi(workflow));
}
const stack = () => structuredClone(graph) as Record<string,{class_type:string;inputs:Record<string,unknown>}>;

test("output-path LoRA stack preserves graph order; unknown, inactive and zero-weight branches cannot change it", () => {
    const g=stack();
    g["16"]={class_type:"MysteryLoRALoader",inputs:{lora_name:"inactive.safetensors"}};
    g["31"]={class_type:"CreateVideo",inputs:{images:["32",0]}};
    g["32"]={class_type:"SamplerCustomAdvanced",inputs:{guider:["33",0]}};
    g["33"]={class_type:"BasicGuider",inputs:{model:["16",0]}};
    g["17"]={class_type:"PrimitiveInt",inputs:{value:1}};
    g["18"]={class_type:"easy anythingIndexSwitch",inputs:{index:["17",0],value0:["16",0],value1:["14",0]}};
    g["19"]={class_type:"LoraLoaderModelOnly",inputs:{model:["18",0],lora_name:"not-installed.safetensors",strength_model:0}};
    g["15"].inputs.model=["19",0];
    assert.deepEqual(convert(g).preset.loras,[{file:"character.safetensors",strength:0.6},{file:"turbo.safetensors",strength:0.85}]);
    g["17"].inputs.value=0;
    assert.throws(()=>convert(g),/不支持的 LoRA 节点/);
    g["17"].class_type="DynamicNumberSource";
    assert.throws(()=>convert(g),/开关无法/);
    g["17"]={class_type:"PrimitiveInt",inputs:{value:1}};
    g["14"].inputs.lora_name="Minimax/character.safetensors";
    assert.throws(()=>convert(g),/重复叠加/);
    g["14"].inputs.lora_name="another/character.safetensors";
    assert.throws(()=>convert(g),/同一个文件名/);
    g["14"].inputs.lora_name="../adapter.safetensors";
    assert.throws(()=>convert(g),/仅支持裸/);
    g["14"].inputs.lora_name="turbo.safetensors";
    g["14"].class_type="LoraLoader";
    g["14"].inputs.strength_clip=0.5;
    g["1"].inputs.clip=["14",1];
    assert.throws(()=>convert(g),/CLIP LoRA/);
    g["14"].inputs.strength_clip=0;
    assert.equal(convert(g).preset.loras?.length,2);
});

test("native H3 slot switches, ordering, disabled and zero weights",()=>{
    const make=(inputs:Record<string,unknown>)=>({
        native:{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs},
        output:{class_type:"SaveVideo",inputs:{video:["native",0]}},
    });
    const input={"启用LoRA":true,LoRA1:"Minimax\\第一个.safetensors",LoRA1启用:true,LoRA1强度:0.85,
        LoRA2:"disabled.safetensors",LoRA2启用:false,LoRA2强度:9,LoRA3:"zero.safetensors",LoRA3启用:true,LoRA3强度:0,
        LoRA4:"second.safetensors",LoRA4启用:true,LoRA4强度:-0.2};
    assert.deepEqual(convert(make(input)).preset.loras,[{file:"第一个.safetensors",strength:0.85},{file:"second.safetensors",strength:-0.2}]);
    assert.deepEqual(convert(make({...input,启用LoRA:false})).preset.loras,[]);
    assert.throws(()=>convert(make({...input,启用H3潜空间放大二采:true,H3二采LoRA模式:"独立"})),/独立 LoRA/);
});

test("UI-mode bypass is applied before extracting LoRA",()=>{
    const g={nodes:[
        {id:1,type:"UNETLoader",inputs:[]},
        {id:2,type:"LoraLoaderModelOnly",mode:4,inputs:[{name:"model",link:1}]},
        {id:3,type:"BasicGuider",inputs:[{name:"model",link:2}]},
        {id:4,type:"MiniMaxH3ReferenceToVideo",inputs:[]},
        {id:5,type:"SamplerCustomAdvanced",inputs:[{name:"guider",link:3},{name:"latent_image",link:4}]},
        {id:6,type:"SaveVideo",inputs:[{name:"video",link:5}]},
    ],links:[[1,1,0,2,0],[2,2,0,3,0],[3,3,0,5,0],[4,4,0,5,1],[5,5,0,6,0]]};
    assert.deepEqual(convert(g).preset.loras,[]);
});

test("FL2VA converted model: rejects missing pins, multipart dry-run and fake upstream preserve both endpoints, sampler, sigma ladder and LoRA", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-fl2va-"));
    const calls: Array<Record<string, unknown>> = [];
    const stub = http.createServer(async (req,res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/models") return res.end(JSON.stringify({data:[{id:sourceCheckpoint,capabilities:{video:true}}]}));
        if (req.method === "POST" && req.url === "/v1/videos") {
            const pieces: Buffer[] = []; for await (const piece of req) pieces.push(piece);
            calls.push(JSON.parse(Buffer.concat(pieces).toString())); return res.end('{"id":"fake","status":"queued"}');
        }
        return res.end('{"status":"in_progress"}');
    });
    const engine = createEngine({dirs:{dataDir:dir,mediaDir:path.join(dir,"media"),workflowsDir:path.join(dir,"flows")},tela:{url:await open(stub)}});
    const server = createEngineServer(engine,{token:"owner"}), base=await open(server), headers={authorization:"Bearer owner"};
    const post = (route:string,value:unknown) => fetch(base+route,{method:"POST",headers:{...headers,"content-type":"application/json"},body:JSON.stringify(value)});
    try {
        const flow=await engine.workflows.upload("keyframes.json",{
            n:{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:{
                "模型":sourceCheckpoint,"首尾帧":true,"采样器":"er_sde","采样步数":8,"V81一采使用手动Sigma":true,"H3完整Sigma序列":"1,.7,.2,0",
                "启用LoRA":true,"LoRA1启用":true,LoRA1:"turbo.safetensors",LoRA1强度:0.75}},
            o:{class_type:"SaveVideo",inputs:{video:["n",0]}}
        });
        const route="/api/workflows/"+encodeURIComponent(flow.name)+"/tela-conversion";
        const preview=await (await fetch(base+route,{headers})).json();
        const saved=await post(route,{revision:preview.revision});assert.equal(saved.status,201);
        const {preset}=await saved.json(), model=preset.id;
        const detail=await (await fetch(base+"/v1/models/"+model,{headers})).json();
        assert.deepEqual(detail.required_frame_inputs,["first_frame","last_frame"]);
        assert.equal((await post("/v1/videos",{model,prompt:"x",dry_run:false})).status,400);
        const parts = (dry:boolean) => {
            const f = new FormData();
            f.set("model",model);f.set("prompt","x");f.set("dry_run",String(dry));
            for(const [key,data] of [["last_frame","last"],["images","ref"],["first_frame","first"]])
                f.append(key,new Blob([data],{type:"image/png"}),key+".png");
            return f;
        };
        const check=await fetch(base+"/v1/videos",{method:"POST",headers,body:parts(true)});
        assert.equal(check.status,200);
        const {values}=await check.json();assert.deepEqual([values.first_frame,values.last_frame,values.references],[true,true,1]);
        assert.equal(values.knots,"1,0.7,0.2,0");assert.equal(values.steps,undefined);assert.equal(calls.length,0);
        const live = await fetch(base+"/v1/videos",{method:"POST",headers,body:parts(false)});
        assert.equal(live.status,200);
        const { id } = await live.json();
        const run = await (await fetch(base+"/api/runs/"+encodeURIComponent("task:"+id),{headers})).json();
        assert.deepEqual(run.submittedReferences.map((ref: {fieldId: string}) => ref.fieldId), ["refs:1", "first-frame", "last-frame"]);
        for (const [i, expected] of ["ref", "first", "last"].entries()) {
            const ref = await fetch(base+"/media/"+encodeURIComponent(run.submittedReferences[i].storageKey),{headers});
            assert.equal(ref.status, 200);
            assert.equal(await ref.text(), expected);
        }
        for(let i=0; !calls.length && i<100; i++) await sleep(15);
        const uri=(data:string)=>"data:image/png;base64,"+Buffer.from(data).toString("base64");
        assert.equal(calls.length,1);const [body]=calls;
        assert.equal(body["first-frame"],uri("first"));assert.equal(body["last-frame"],uri("last"));
        assert.deepEqual(body.refs,[{data:uri("ref")}]);assert.equal(body.sampler,"er_sde");assert.equal(body.knots,"1,0.7,0.2,0");
        assert.deepEqual(body.options,["lora=none","lora=turbo.safetensors:0.75:branch"]);
    } finally {engine.close();await Promise.all([close(server),close(stub)]);fs.rmSync(dir,{recursive:true,force:true});}
});

test("pending Tela conversions cannot erase other saves, revive deleted presets, or publish a stale source", {timeout: 15000}, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-library-"));
    const dirs = {dataDir: dir, workflowsDir: path.join(dir, "workflows"), mediaDir: path.join(dir, "media")};
    const engine = createEngine({dirs, tela: {url: "http://127.0.0.1:1"}});
    const server = createEngineServer(engine);
    const base = await open(server);
    let gate: (() => Promise<void>) | undefined;
    // Pause only the next catalog read. A second save/delete can finish normally.
    t.mock.method(engine.tela!, "videoCheckpoints", async () => {
        const next = gate;
        gate = undefined;
        await next?.();
        return [sourceCheckpoint, otherCheckpoint];
    });
    const pauseNextLookup = () => {
        let reached!: () => void;
        let resume!: () => void;
        const entered = new Promise<void>(resolve => { reached = resolve; });
        const wait = new Promise<void>(resolve => { resume = resolve; });
        gate = async () => { reached(); await wait; };
        return {entered, resume};
    };
    const endpoint = (name: string) => base + "/api/workflows/" + encodeURIComponent(name) + "/tela-conversion";
    const preview = async (name: string) => (await fetch(endpoint(name))).json();
    const save = (name: string, revision: string, checkpoint = sourceCheckpoint) =>
        fetch(endpoint(name), {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({revision, checkpoint})});
    const listed = async () => (await (await fetch(base + "/api/tela-workflows")).json()).data as Array<{id: string; sourceWorkflow: string}>;
    try {
        const {name: a} = await engine.workflows.upload("library-a.json", graph);
        const {name: b} = await engine.workflows.upload("library-b.json", graph);
        const [pa, pb] = await Promise.all([preview(a), preview(b)]);
        const first = pauseNextLookup();
        const pendingA = save(a, pa.revision);
        await first.entered;
        assert.equal((await save(b, pb.revision)).status, 201);
        first.resume();
        assert.equal((await pendingA).status, 201);
        assert.deepEqual((await listed()).map(p => p.sourceWorkflow).sort(), [a, b].sort(), "both acknowledged saves remain in the library");

        const update = await preview(a);
        const second = pauseNextLookup();
        const pendingUpdate = save(a, update.revision, otherCheckpoint);
        await second.entered;
        assert.equal((await fetch(base + "/api/tela-workflows/" + pa.preset.id, {method: "DELETE"})).status, 200);
        second.resume();
        assert.equal((await pendingUpdate).status, 409);
        assert.deepEqual((await listed()).map(p => p.sourceWorkflow), [b]);

        const next = await preview(a);
        const third = pauseNextLookup();
        const stale = save(a, next.revision);
        await third.entered;
        await engine.workflows.saveWorkflow(a, {...graph, "7": {class_type: "BasicScheduler", inputs: {steps: 34}}});
        third.resume();
        assert.equal((await stale).status, 409);
        assert.deepEqual((await listed()).map(p => p.sourceWorkflow), [b]);
    } finally {
        await close(server);
        engine.close();
        fs.rmSync(dir, {recursive: true, force: true});
    }
});
