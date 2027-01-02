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
import { isH3VideoWorkflow, previewTelaPreset } from "../workflows/tela-preset.js";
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
        if (req.url === "/health") return res.end(JSON.stringify({ok:true,ready:true,jobs_queued:0,jobs_in_progress:0}));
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
        assert.ok(!models.data.some((item: { id: string }) => item.id === preset.id), "Tela 预设不作为 model 暴露");
        const telaRoutes = await (await request("/api/tela-workflows")).json();
        assert.ok((telaRoutes.data as Array<{ id: string }>).some(row => row.id === preset.id));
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

        const presetPath = "/api/tela-workflows/" + preset.id;
        const savePreview = (value: unknown) => request(presetPath, "PUT", { defaults: { ...preview.preset.defaults, preview: value } });
        assert.equal((await savePreview("vae:fps=25")).status, 400);
        assert.equal((await savePreview("vae:fps=3")).status, 200);
        const previewField = (await (await request(`/v1/models/${preset.id}?video_workflow_plan=1`)).json()).fields.find((f: any) => f.id === "preview");
        assert.equal(previewField.default, "");
        assert.ok(previewField.options.includes("vae:fps=3"));
        for (const [value, expected] of [[undefined, "vae:fps=3"], ["", "vae:fps=3"], [false, false], [null, undefined], ["linear", "linear"]]) {
            const result = await request("/v1/videos", "POST", { model: preset.id, prompt: "Preview config", preview: value, dry_run: true });
            assert.equal(result.status, 200);
            assert.equal((await result.json()).values.preview, expected);
        }
        for (const [fields, explicit, expected] of [
            [{preview:""}, {}, "vae:fps=3"],
            [{preview:"off"}, {}, false],
            [{preview:"on"}, {preview:null}, undefined],
            [{preview:"off"}, {preview:"linear"}, "linear"],
        ] as const) {
            const response = await request("/v1/videos", "POST", {model:preset.id,prompt:"Canvas preview field",fields,...explicit,dry_run:true});
            assert.equal(response.status,200,await response.clone().text());
            assert.equal((await response.json()).values.preview,expected);
        }
        const sizeConfig = (value: unknown) => request(presetPath, "PUT", {defaults:{...preview.preset.defaults, preview:"vae:fps=3", ref_image_size:value}});
        assert.equal((await sizeConfig("invalid")).status, 400);
        assert.equal((await sizeConfig("max")).status, 200);
        const png = "data:image/png;base64,AA==";
        for (const [value, expected] of [[undefined, "max"], ["", "max"], ["match", "match"], [null, null]]) {
            const res = await request("/v1/videos", "POST", {model:preset.id, prompt:"Reference sizing", ref_image_size:value, refs:[png,{data:png,size:"1mp"}], dry_run:true});
            assert.equal(res.status,200,await res.clone().text());
            assert.deepEqual((await res.json()).values.reference_image_sizes,[expected,"1mp"]);
        }
        const invalid = await request("/v1/videos","POST",{model:preset.id,prompt:"invalid mode",ref_image_size:"wrong",refs:[png]});
        assert.equal(invalid.status,400);
        const duplicate = await (await request(presetPath + "/duplicate", "POST", { title: "Preview copy" })).json();
        assert.equal(duplicate.preset.defaults.ref_image_size, "max");
        assert.equal(duplicate.preset.defaults.preview, "vae:fps=3");
        assert.equal((await (await request(endpoint)).json()).preset.defaults.preview, "vae:fps=3");
        assert.equal(submitted.length, 0);
        const zero = {file:"disabled.safetensors",strength:0};
        const savedStack = [...preview.preset.loras, zero];
        const updatedStack = await request(presetPath,"PUT",{loras:savedStack});
        assert.equal(updatedStack.status,200);
        assert.deepEqual((await updatedStack.json()).preset.loras,savedStack);
        assert.deepEqual((await (await request(presetPath.replace(/\/[^/]+$/, ""))).json()).data.find((p:any)=>p.id===preset.id).loras,savedStack);
        const effective = await (await request("/v1/videos","POST",{model:preset.id,prompt:"validate zero",dry_run:true})).json();
        assert.deepEqual(effective.values.loras,preview.preset.loras);
        const response = await request("/v1/videos", "POST", { model: preset.id, prompt: "test via local stub", refs:[png,{data:png,size:"match"}], options: ["lora=wrong.safetensors:2"], loras: [{file:"wrong.safetensors", strength: 2}] });
        const task = await response.json();
        assert.equal(response.status, 200, JSON.stringify(task));
        for (let tries = 0; !submitted.length && tries < 150; tries++) await sleep(20);
        assert.deepEqual(submitted, [{ prompt: "test via local stub", size: "1280x704", seconds: 8, seed: 27, steps: 23, cfg: 2.25, model: sourceCheckpoint, preview: "vae:fps=3", refs:[{data:png,size:"max"},{data:png,size:"match"}], options: ["lora=none", "lora=character.safetensors:0.6:branch", "lora=turbo.safetensors:0.85:branch"] }]);
        assert.equal(task.model, preset.id);
        assert.deepEqual((engine.tasks.get(task.id)?.input as any).submittedReferences.map((r:any)=>r.options?.size),["max","match"]);
        assert.equal(engine.tasks.get(task.id)?.model, preset.id);

        // Later source edits do not change a saved snapshot. Preview and update deliberately.
        await engine.workflows.saveWorkflow(file.name, { ...graph, "7": { class_type: "BasicScheduler", inputs: { steps: 24 } } });
        const changed = await (await request(endpoint)).json();
        assert.equal(changed.preset.defaults.steps, 24);
        assert.equal(changed.current.defaults.steps, 23);
        const updated = await (await request(endpoint, "POST", { revision: changed.revision })).json();
        assert.equal(updated.preset.id, preset.id);
        assert.equal(updated.preset.defaults.steps, 24);
        assert.equal(updated.preset.defaults.preview, "vae:fps=3");
        assert.equal(updated.preset.defaults.ref_image_size, "max");
        assert.equal((await request(presetPath, "PUT", { defaults: { ...updated.preset.defaults, preview: null } })).status, 200);
        assert.equal((await (await request(presetPath.replace(/\/[^/]+$/, ""))).json()).data.find((p: any) => p.id === preset.id).defaults.preview, undefined);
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
        if (req.url === "/health") return res.end(JSON.stringify({ok:true, ready:true, jobs_queued:0, jobs_in_progress:0}));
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

type Pins = Record<string, {class_type:string; inputs:Record<string,unknown>}>;
const namedLoader = (type:string, inputs:Record<string,unknown>) => ({class_type:type,inputs});

test("sampler MODEL socket owns the checkpoint; CLIP, VAE and an unused half of a LoRA loader cannot nominate weights", () => {
    const flow: Pins = {
        model: namedLoader("UnetLoaderGGUF", {unet_name:"models\\h3.gguf"}),
        aux: namedLoader("CheckpointLoaderSimple", {ckpt_name:"library/vae-only.safetensors"}),
        clip: namedLoader("MysteryLoRAClip", {}),
        lora: namedLoader("LoraLoader", {model:["model",0], lora_name:"moves/dance.safetensors",strength_model:-0.25,clip:["clip",0],strength_clip:3}),
        cond: namedLoader("MiniMaxH3ReferenceToVideo", {vae:["aux",2]}),
        sample: namedLoader("KSampler", {model:["lora",0],latent_image:["cond",1]}),
        end: namedLoader("SaveVideo",{video:["sample",0]}),
    };
    let p=convert(flow);
    assert.deepEqual(p.preset.sourceCheckpoints,["h3.gguf"]);
    assert.deepEqual(p.preset.loras,[{file:"dance.safetensors",strength:-0.25}]);
    flow.model=namedLoader("UnknownModelSource", {});
    p=convert(flow);
    assert.deepEqual(p.preset.sourceCheckpoints ?? [],[]);
    assert.match(p.warnings.join(" "),/采样模型.*无法|无法.*采样模型/);
    flow.cond.inputs.clip=["lora",1];
    assert.throws(()=>convert(flow),/LoRA/);
});

test("real expanded dance preset's checkpoint flows through the filename value pin; an unrelated release signal never wins", () => {
    const fixture="workflows/custom/H3展开流_双舞蹈LoRA.json";
    const wf=JSON.parse(fs.readFileSync(fixture,"utf8")) as Pins;
    const cfg=JSON.parse(fs.readFileSync(fixture+".config.json","utf8"));
    const preview=()=>previewTelaPreset({name:"dance.json",workflow:wf,config:cfg},wf);
    const base=preview();
    assert.deepEqual(base.preset.loras?.map(({strength})=>strength),[0.85,1,1.35]);
    assert.deepEqual(base.preset.sourceCheckpoints,[(wf.nf_start.inputs.unet_name as string).split("\\").at(-1)]);
    wf.external=namedLoader("PrimitiveString",{value:"private\\replacement.gguf"});
    wf.nf_gate_unet.inputs.value=["external",0];
    const replacement=preview();
    assert.deepEqual(replacement.preset.sourceCheckpoints,["replacement.gguf"]);
    assert.doesNotMatch(JSON.stringify(replacement),/private\\\\replacement/);
    assert.deepEqual(replacement.preset.loras,base.preset.loras);
});

test("two active sampling branches with different checkpoint paths cannot collapse to a single Tela model",()=>{
    const nf=(path:string)=>namedLoader("NanFengH3MultiReferenceGeneratorV15",{"模型":path});
    const base={a:nf("left/shared.safetensors"),b:nf("right/shared.safetensors"),out1:namedLoader("SaveVideo",{video:["a",0]}),out2:namedLoader("SaveVideo",{video:["b",0]})};
    assert.throws(()=>convert(base),/不同.*采样模型|采样模型.*不同/);
    base.b.inputs["模型"]="left\\shared.safetensors";
    assert.deepEqual(convert(base).preset.sourceCheckpoints,["shared.safetensors"]);
});

test("HTTP preview invalidates stale adapter/weight paths and does not carry an old manual binding across same-basename weights", async ()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"tela-weight-provenance-"));
    const engine=createEngine({dirs:{dataDir:dir,workflowsDir:path.join(dir,"flows"),mediaDir:path.join(dir,"media")},tela:{url:"http://127.0.0.1:1"}});
    const server=createEngineServer(engine),base=await open(server);
    engine.tela!.videoCheckpoints=async()=>[sourceCheckpoint,otherCheckpoint];
    const make=(folder:string,loraFolder:string):Pins=>({
        n:namedLoader("NanFengH3MultiReferenceGeneratorV15",{"模型":folder+"/"+sourceCheckpoint,"启用LoRA":true,LoRA1:loraFolder+"/dance.safetensors",LoRA1启用:true,LoRA1强度:0.5}),
        o:namedLoader("SaveVideo",{video:["n",0]})
    });
    try {
        const {name}=await engine.workflows.upload("model-dir.json",make("private-a","private-X"));
        const url=base+"/api/workflows/"+encodeURIComponent(name)+"/tela-conversion";
        const preview=async()=>await (await fetch(url)).json();
        const save=async(revision:string,checkpoint?:string)=>fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({revision,checkpoint})});
        const old=await preview();
        await engine.workflows.saveWorkflow(name,make("private-a","private-Y"));
        assert.equal((await save(old.revision,otherCheckpoint)).status,409,"same LoRA name but a different source file");
        const fresh=await preview();assert.equal((await save(fresh.revision,otherCheckpoint)).status,201);
        const unchanged=await preview();assert.equal(unchanged.preset.checkpoint,otherCheckpoint);
        await engine.workflows.saveWorkflow(name,make("private-b","private-Y"));
        assert.equal((await save(unchanged.revision,otherCheckpoint)).status,409);
        const different=await preview();
        assert.equal(different.preset.checkpoint,sourceCheckpoint,"old manual mapping belongs to a different sampler source");
        assert.doesNotMatch(JSON.stringify(different),/private-[abXY]/);
        const saved=await save(different.revision);
        assert.equal(saved.status,200);assert.equal((await saved.json()).preset.checkpoint,sourceCheckpoint);
        const unknown=make("private-b","private-Y");
        unknown.n.inputs["模型"]=["unresolved",0]; unknown.unresolved=namedLoader("UnrecognizedFileChoice",{index:0});
        await engine.workflows.saveWorkflow(name,unknown);
        const manual=await preview();assert.equal(manual.preset.checkpoint,undefined);
        assert.equal((await save(manual.revision,otherCheckpoint)).status,200);
        assert.equal((await preview()).preset.checkpoint,otherCheckpoint,"a verified manual choice survives reopening the same unresolved source");
        unknown.unresolved.inputs.index=1;await engine.workflows.saveWorkflow(name,unknown);
        assert.equal((await preview()).preset.checkpoint,undefined,"a changed unresolved source must be checked again");
    } finally {engine.close();await close(server);fs.rmSync(dir,{recursive:true,force:true});}
});

test("a dynamic second-pass gate cannot silently drop an independent LoRA; statically inherited stacks remain representable",()=>{
    const flow: Pins={
        signal:namedLoader("CustomBooleanExpression",{}),
        n:namedLoader("NanFengH3MultiReferenceGeneratorV15",{"模型":"model.safetensors","启用H3潜空间放大二采":["signal",0],"H3二采LoRA模式":"专用4步LoRA","H3二采LoRA":"separate.safetensors"}),
        out:namedLoader("SaveVideo",{video:["n",0]})
    };
    assert.throws(()=>convert(flow),/独立 LoRA|二采.*开关/);
    flow.n.inputs["H3二采LoRA模式"]="继承一采LoRA";
    assert.deepEqual(convert(flow).preset.loras,[]);
    flow.n.inputs["启用H3潜空间放大二采"]=false; flow.n.inputs["H3二采LoRA模式"]="专用4步LoRA";
    assert.deepEqual(convert(flow).preset.loras,[]);
});

test("CLIP passthrough treats a scalar decimal zero as disabled but never guesses a missing or dynamic strength",()=>{
    const g=stack();g["14"].class_type="LoraLoader";g["1"].inputs.clip=["14",1];
    g["14"].inputs.strength_clip="0.00";
    assert.equal(convert(g).preset.loras?.length,2);
    for(const unresolved of ["",true,["u",0]]) {
        g["14"].inputs.strength_clip=unresolved;
        assert.throws(()=>convert(g),/CLIP LoRA/);
    }
});

test("the bundled R2I workflow exposes neither a conversion button nor a save path for an internal video output", async ()=>{
    const name="R2I_MiniMaxH3_REF2I_INT8.json", file="workflows/custom/"+name;
    const graph=JSON.parse(fs.readFileSync(file,"utf8")), config=JSON.parse(fs.readFileSync(file+".config.json","utf8"));
    assert.equal(config.operation,"image-edit");
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"tela-image-operation-"));
    const engine=createEngine({dirs:{dataDir:dir,workflowsDir:path.join(dir,"flows"),mediaDir:path.join(dir,"media")}});
    const server=createEngineServer(engine),base=await open(server);
    try {
        const {name:saved}=await engine.workflows.upload(name,graph);
        await engine.workflows.saveConfig(saved,config);
        const url=base+"/api/workflows/"+encodeURIComponent(saved);
        const detail=await (await fetch(url)).json();
        assert.equal(detail.telaConvertible,false);
        const preview=await fetch(url+"/tela-conversion");assert.equal(preview.status,400);
        const save=await fetch(url+"/tela-conversion",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({revision:"x"})});
        assert.equal(save.status,400);assert.equal((await (await fetch(base+"/api/tela-workflows")).json()).data.length,0);
    } finally {engine.close();await close(server);fs.rmSync(dir,{recursive:true,force:true});}
});

test("original-soundtrack variant warns about muxed audio; conditioning on the same song doesn't imply an original output soundtrack",()=>{
    const convertFixture=(name:string)=>{
        const f="workflows/custom/"+name, w=JSON.parse(fs.readFileSync(f,"utf8")),config=JSON.parse(fs.readFileSync(f+".config.json","utf8"));
        return previewTelaPreset({name,config,workflow:w},w);
    };
    const original=convertFixture("H3展开流_双舞蹈LoRA_原曲音轨.json"),generated=convertFixture("H3展开流_双舞蹈LoRA.json");
    assert.match(original.warnings.join(" "),/原音轨.*不会/);
    assert.doesNotMatch(generated.warnings.join(" "),/原音轨/);
    assert.equal(original.preset.defaults.audio,undefined,"do not misrepresent reference audio or audio conditioning as a mux");
});

test("one authenticated catalog snapshot survives an offline Tela without clearing existing bindings", async () => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"tela-catalog-cache-"));
    let requests=0, offline=false, denied=false, empty=false;
    const stub=http.createServer((req,res)=>{
        assert.equal(req.url,"/v1/models");
        assert.equal(req.headers.authorization,"Bearer fixture");
        requests++;
        if(offline || denied){res.writeHead(denied?401:503);return res.end("{}");}
        res.setHeader("content-type","application/json");
        res.end(JSON.stringify({data:empty?[]:[null,{id:sourceCheckpoint,capabilities:{video:true}},
            {id:"lora.safetensors",capabilities:{lora:true}},{id:"upscaler.safetensors",capabilities:{video:true},upscaler:true}]}));
    });
    const config={dirs:{dataDir:dir,workflowsDir:path.join(dir,"flows"),mediaDir:path.join(dir,"media")},tela:{url:await open(stub),key:"fixture"}};
    let engine=createEngine(config), server=createEngineServer(engine), base=await open(server);
    const catalog=async()=>await (await fetch(base+"/api/tela-workflows/checkpoints")).json();
    const patch=async(id:string,value:unknown)=>fetch(base+"/api/tela-workflows/"+id,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify(value)});
    try {
        const first=await catalog();
        assert.deepEqual(first.data,[sourceCheckpoint]);assert.deepEqual(first.loras,["lora.safetensors"]);assert.equal(first.stale,false);
        assert.equal(requests,1,"one upstream catalog read per request");
        const flow=await engine.workflows.upload("catalog-test.json",graph);
        const route="/api/workflows/"+encodeURIComponent(flow.name)+"/tela-conversion";
        const preview=await (await fetch(base+route)).json();
        const saved=await (await fetch(base+route,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({revision:preview.revision})})).json();
        const id=saved.preset.id;
        offline=true;
        await close(server);
        engine.close();
        engine=createEngine(config);
        server=createEngineServer(engine);
        base=await open(server);
        const stale=await catalog();assert.equal(stale.stale,true);assert.deepEqual(stale.data,first.data);
        assert.deepEqual(stale.loras,first.loras);assert.equal(stale.observedAt,first.observedAt);
        const preserved=await patch(id,{checkpoint:sourceCheckpoint,defaults:{steps:4}});
        assert.equal(preserved.status,200);assert.equal((await preserved.json()).preset.checkpoint,sourceCheckpoint);
        assert.equal((await patch(id,{checkpoint:"unknown.safetensors"})).status,400);
        const offlinePreview=await (await fetch(base+route)).json();assert.equal(offlinePreview.preset.checkpoint,sourceCheckpoint);
        denied=true;
        const unauthorized=await catalog();assert.match(unauthorized.error,/鉴权/);
        offline=denied=false;empty=true;
        const fresh=await catalog();assert.equal(fresh.stale,false);assert.deepEqual(fresh.data,[]);
        assert.equal((await patch(id,{checkpoint:sourceCheckpoint,defaults:{steps:5}})).status,200);
    } finally {engine.close();await Promise.all([close(server),close(stub)]);fs.rmSync(dir,{recursive:true,force:true});}
});

test("bundled NanFeng V17 multi-reference workflow converts with its checkpoint, LoRA stack and sigma curve", () => {
    const file = "workflows/custom/南风V17.json";
    const w = JSON.parse(fs.readFileSync(file, "utf8"));
    const cfg = JSON.parse(fs.readFileSync(file + ".config.json", "utf8"));
    assert.equal(isH3VideoWorkflow(w, cfg.outputNodes, cfg.fields, cfg.operation), true);
    const preview = previewTelaPreset({ name: "custom/南风V17.json", workflow: w, config: cfg }, w);
    assert.deepEqual(preview.preset.sourceCheckpoints, ["南风H3.safetensors"]);
    assert.deepEqual(preview.preset.loras, [
        { file: "丝袜质感.safetensors", strength: 0.4 },
        { file: "H3_COMBAT_V3.safetensors", strength: 0.4 },
    ]);
    assert.equal(preview.preset.defaults.sampler, "er_sde");
    assert.equal(preview.preset.defaults.seconds, 8);
    assert.equal(preview.preset.defaults.knots, "1,0.988235,0.972973,0.952381,0.923077,0.878049,0.8,0.631579,0.42,0.18,0");
});

test("Tela conversion snapshots configured LLM and preserves independent preset edits on reconversion", () => {
    const llm = { enabled:true, model:"local-text", instructions:"keep dialogue", promptFormat:"ref2va" as const };
    const detail = { name:"llm-source.json", workflow:graph, config:{title:"",backend:"",operation:"video",description:"",fields:[],llm} };
    const first = previewTelaPreset(detail, graph);
    assert.deepEqual(first.preset.llm,llm);
    const current={...first.preset,llm:{...llm,enabled:false},createdAt:"",updatedAt:""};
    const again=previewTelaPreset(detail,graph,current);
    assert.deepEqual(again.preset.llm,current.llm);
    assert.equal(detail.config.llm.enabled,true);
});
