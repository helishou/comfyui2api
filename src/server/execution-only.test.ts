import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test, {type TestContext} from "node:test";
import {setTimeout as sleep} from "node:timers/promises";
import {createEngine} from "./engine.js";
import {createEngineServer} from "./http.js";
import {createModel,updateModel} from "../models/registry.js";
import {telaPresetId} from "../workflows/tela-preset.js";
import {telaWorkflowRevision} from "./video-workflow-revision.js";
import {h3ContinuationFolder,stageH3ContinuationSeed} from "../comfyui/continuation-seed.js";
import {strictWorkflowValues,proveStrictGraph,validateStrictSubmittedGraph} from "../workflows/execution-only.js";

const GRAPH = {
    "1":{class_type:"CLIPTextEncode",inputs:{text:"old"}},
    "2":{class_type:"CLIPTextEncode",inputs:{text:"negative"}},
    "3":{class_type:"KSampler",inputs:{positive:["1",0],negative:["2",0],seed:12}},
    "4":{class_type:"SaveImage",inputs:{images:["3",0],filename_prefix:"output"}}
};
const FIELDS = [
    {id:"prompt",node:"1",input:"text",name:"Prompt",type:"text" as const,isPrompt:true,role:"prompt" as const},
    {id:"negative",node:"2",input:"text",name:"Negative",type:"text" as const,role:"negative_prompt" as const}
];
const PROMPT="  已创作的文本\n<Picture 1> — exact! 🚀  ";
const NEGATIVE=" preserve-negative ";
const HASH=crypto.createHash("sha256").update(PROMPT).digest("hex");

async function listen(server:http.Server){
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    return "http://127.0.0.1:"+(server.address() as {port:number}).port;
}
async function boot(t:TestContext, driver:"both"|"comfyui"|"tela"="both", completeComfy=false){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"exec-only-"));
    const textCalls:unknown[]=[],comfyCalls:Record<string,any>[]=[],telaCalls:Record<string,any>[]=[];
    const videoReady=new Set<string>();
    const upstream=http.createServer(async(req,res)=>{
        const json=(data:unknown,status=200)=>res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(data));
        const post=async()=>{const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);return JSON.parse(Buffer.concat(chunks).toString());};
        const pathname=new URL(req.url??"/","http://fixture").pathname;
        if(pathname==="/v1/chat/completions"){
            const request=await post();textCalls.push(request);
            const messages=JSON.stringify(request.messages);
            if(messages.includes("parser-fixture-failure"))return json({error:{message:"fixture text service unavailable"}},503);
            if(messages.includes("MAGI-2 提示词编译器")){
                const content = messages.includes("magi-tela-ref-fixture") ? {prompt:"ref_1 walks past ref_2.",params:{seed:100}} : messages.includes("magi-tela-i2v-fixture") ? {caption:{global_caption:{core_caption:"A cat moves"},reference_bank:[],shot_timeline:[{time_range_seconds:[0,6],shot_caption:"A cat walks"}],audio_event_timeline:[],visible_text:[],generation_requirements:[]},params:{seed:100}} : messages.includes("magi-structured-fixture")
                    ? {caption:{global_layer:{description:"A cat steps forward",video_metadata:{duration:6,aspect_ratio:"16:9"}},dynamic_layer:{timeline_segments:[{segment_basic_info:{timestamp_range:"00:00.0-00:06.0",segment_description:"The cat walks."}}]}},params:{seed:99}}
                    : {prompt:"Timeline: 0–6s. A cat steps forward. Sound: natural footsteps.",params:{seed:99}};
                return json({choices:[{message:{content:JSON.stringify(content)}}]});
            }
            const params=messages.includes("parser-fixture-suggestions") ? {steps:99,seconds:9,frames:500,cfg:2.5,size:"801x603",unknown:"ignored"} : {};
            return json({choices:[{message:{content:JSON.stringify({prompt:"changed by upstream",params})}}]});
        }
        if(pathname==="/v1/models")return json({data:[{id:"mock-llm"},{id:"checkpoint.safetensors",capabilities:{video:true}}]});
        if(pathname==="/system_stats")return json({system:{},devices:[]});
        if(pathname==="/health")return json({ok:true,ready:true,jobs_in_progress:0,jobs_queued:0});
        if(pathname==="/v1/videos"&&req.method==="POST"){telaCalls.push(await post());return json({id:"remote-"+telaCalls.length,status:"queued"},202);}
        if(pathname.startsWith("/v1/videos/")&&!pathname.endsWith("/content"))return json({status:"completed",model:"checkpoint.safetensors"});
        if(pathname.endsWith("/content"))return res.writeHead(200,{"content-type":"video/mp4"}).end(Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex"));
        if(pathname==="/prompt"&&req.method==="POST"){comfyCalls.push(await post());return json({prompt_id:"p-"+comfyCalls.length});}
        if(pathname==="/queue")return json({queue_running:[],queue_pending:[]});
        if(pathname.startsWith("/history")){
            const id=pathname.split("/").pop();
            if(videoReady.has(id!))return json({[id!]:{outputs:{"4":{videos:[{filename:id+".mp4",type:"output",subfolder:""}]}},status:{status_str:"success",completed:true}}});
            return completeComfy?json({[id!]:{outputs:{"4":{images:[{filename:"o.png",type:"output",subfolder:""}]}},status:{status_str:"success",completed:true}}}):json({});
        }
        if(pathname==="/view"&&new URL(req.url??"/","http://fixture").searchParams.get("filename")?.endsWith(".mp4"))return res.writeHead(200,{"content-type":"video/mp4"}).end(Buffer.concat([Buffer.from("00000018667479706d703432000000006d70343269736f6d","hex"),Buffer.from(req.url!)]));
        if(pathname==="/view")return res.writeHead(200,{"content-type":"image/png"}).end(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489","hex"));
        return json({});
    });
    const url=await listen(upstream);
    const engine=createEngine({dirs:{dataDir:dir},comfyUrl:driver==="tela"?"http://127.0.0.1:1":url,...(driver!=="comfyui"?{tela:{url,model:"checkpoint.safetensors"},telaMagi:{url,model:"checkpoint.safetensors"}}:{})});
    const gateway=createEngineServer(engine,{token:"stage8-test",syncTimeoutMs:3000});const base=await listen(gateway);
    t.after(async()=>{
        for(const task of engine.tasks.list())if(task.status==="running"||task.status==="queued")engine.cancelTask(task.id);
        engine.close();
        gateway.closeAllConnections();upstream.closeAllConnections();
        await Promise.all([new Promise<void>(resolve=>gateway.close(()=>resolve())),new Promise<void>(resolve=>upstream.close(()=>resolve()))]);
        fs.rmSync(dir,{recursive:true,force:true});
    });
    const call=(p:string,data?:unknown,headers={})=>fetch(base+p,{method:data===undefined?"GET":"POST",
        headers:{authorization:"Bearer stage8-test","content-type":"application/json",...headers},...(data===undefined?{}:{body:JSON.stringify(data)})});
    const install=async(name:string,graph:Record<string,unknown>=GRAPH,patch={})=>{
        const {name:wf}=await engine.workflows.upload(name,graph);
        await engine.workflows.saveConfig(wf,{...(await engine.workflows.get(wf)).config,fields:FIELDS,outputNodes:["4"],llm:{enabled:true,model:"mock-llm"},...patch});
        createModel(engine,{name:wf,workflows:[wf],capability:"video"});
        return wf;
    };
    const setup=await call("/api/text-channels",{name:"Test LLM",baseUrl:url,apiKey:"fake-key",models:["mock-llm"]});
    assert.equal(setup.status,201,await setup.clone().text());
    return {engine,call,install,textCalls,comfyCalls,telaCalls,videoReady,dir};
}
async function expect(r:Response,status:number,code?:string){
    const body=await r.json() as any;
    assert.equal(r.status,status,JSON.stringify(body));
    if(code)assert.equal(body.error?.code,code,JSON.stringify(body));
    return body;
}
async function eventually(check:()=>boolean){for(let i=0;i<250;i++){if(check())return;await sleep(20);}assert.fail("timeout");}

test("strict route discovery and actual HTTP dry runs never call text upstream; auto still does",async t=>{
    const {engine,install,call,textCalls,comfyCalls,telaCalls}=await boot(t);
    const model=await install("literal.json");
    const cap=await expect(await call("/v1/models/"+model+"?executionOnly=1&reference_count=0"),200);
    assert.equal(cap.execution_only.allowed,true);assert.equal(cap.execution_only.textCalls,0);
    assert.match(cap.workflow_revision,/^v1:[0-9a-f]{64}$/);
    assert.match(cap.fixed_local_prompt_queue,/^v1:[0-9a-f]{64}$/);
    const queueBatch="fixed-local-queue-test";
    await expect(await call("/api/canvas-video-batches",{id:queueBatch,segments:[{key:"a",label:"A",model}]}),200);
    const staleQueue=await call("/v1/videos/pinned",{model,prompt:PROMPT,executionOnly:true,expected_workflow_revision:cap.workflow_revision},{
        "x-canvas-video-request-id":"00000000-0000-4000-8000-000000000001","x-canvas-batch-id":queueBatch,"x-canvas-batch-segment":"a","x-canvas-fixed-local-queue":"v1:"+"0".repeat(64)});
    await expect(staleQueue,409,"fixed_local_queue_changed");
    assert.equal(comfyCalls.length,0);assert.equal(telaCalls.length,0);
    const authored={model,prompt:PROMPT,negative_prompt:NEGATIVE,executionOnly:true,dry_run:true};
    for(const endpoint of ["/v1/videos","/v1/images/generations","/v1/images/edits","/v1/audio/speech"]){
        const result=await expect(await call(endpoint,authored),200);
        assert.equal(result.values.prompt,PROMPT);assert.equal(result.values.negative,NEGATIVE);
        assert.equal(result.execution_only.prompt.sha256,HASH);assert.equal(result.execution_only.textCalls,0);
        assert.equal(result.llm,undefined);
    }
    await expect(await call("/v1/videos/pinned",{...authored,expected_workflow_revision:cap.workflow_revision}),200);
    await expect(await call("/v1/videos",{...authored,fields:{__executionOnly:{fake:true}}}),400,"execution_only_receipt_conflict");
    await expect(await call("/v1/images/generations",{...authored,params:{__llm:{fake:true}}}),400,"execution_only_receipt_conflict");
    await expect(await call("/v1/videos",{...authored,prompt:""}),422,"execution_only_prompt_missing");
    await expect(await call("/v1/videos",{...authored,fields:{prompt:"edited"}}),422,"execution_only_prompt_unbound");
    await expect(await call("/v1/images/generations",{...authored,executionOnly:"true"}),400,"execution_only_invalid_flag");
    await expect(await call("/v1/videos",{...authored,images:["data:image/png;base64,AA=="]}),422,"execution_only_media_unsupported");
    await expect(await call("/v1/chat/completions",{model:"mock-llm",messages:[],executionOnly:true}),409,"execution_only_text_forbidden");
    for(const endpoint of ["/api/models/omni/analyze","/api/models/omni/route-preview",
        "/api/workflows/"+encodeURIComponent(model)+"/llm/preview","/api/workflows/"+encodeURIComponent(model)+"/llm/fields"])
        await expect(await call(endpoint,{executionOnly:true,prompt:PROMPT}),409,"execution_only_text_forbidden");
    const enhanced=await install("enhanced.json",{...GRAPH,"99":{class_type:"PromptEnhancer",inputs:{text:"auto"}}});
    await expect(await call("/v1/models/"+enhanced+"?executionOnly=1"),409,"execution_only_workflow_unverified");
    const cloud=await install("cloud.json",GRAPH,{runTarget:"cloud"});
    await expect(await call("/v1/videos",{...authored,model:cloud}),409,"execution_only_workflow_unverified");
    const broken=await install("unbound.json",GRAPH,{fields:[]});
    await expect(await call("/v1/videos",{...authored,model:broken}),409,"execution_only_prompt_unbound");
    const omni=createModel(engine,{name:"omni-stage8",workflows:[model],capability:"video"});
    updateModel(engine,omni.id,{omni:{enabled:true,indexPrompt:"",routeRule:"use text",candidates:[{workflow:model,enabled:true,triggers:["frame"]}],defaultByScenario:{text:model}}});
    const blocked=await expect(await call("/v1/videos",{...authored,model:"omni-stage8"}),409,"execution_only_llm_route_required");
    assert.ok(JSON.stringify(blocked.error.candidates).includes(model));
    await expect(await call("/v1/models/omni-stage8?executionOnly=1"),409,"execution_only_llm_route_required");
    assert.equal(textCalls.length,0);assert.equal(comfyCalls.length,0);assert.equal(telaCalls.length,0);
    const auto=await expect(await call("/v1/images/generations",{...authored,executionOnly:false,prompt:"automatic"}),200);
    assert.equal(auto.values.prompt,"changed by upstream");assert.equal(textCalls.length,1);
});

test("real Comfy HTTP submission and exact receipt replay preserve author bytes; no text calls",async t=>{
    const {engine,install,call,textCalls,comfyCalls}=await boot(t,"comfyui");
    const model=await install("literal-execution.json");
    // Fake media upstream remains live; use real executor and real serialized POST.
    const id=crypto.randomUUID(),headers={"x-canvas-video-request-id":id};
    const payload={model,prompt:PROMPT,negative_prompt:NEGATIVE,executionOnly:true};
    const first=await expect(await call("/v1/videos",payload,headers),202);
    await eventually(()=>comfyCalls.length===1);
    assert.equal(comfyCalls[0].prompt["1"].inputs.text,PROMPT);
    assert.equal(comfyCalls[0].prompt["2"].inputs.text,NEGATIVE);
    const task=engine.tasks.get(first.id)!;
    assert.equal((task.params.executionOnly as any).prompt.sha256,HASH);
    assert.equal((task.params.enginePromptEvidence as any).prompt[0].sha256,HASH);
    assert.equal(engine.tasks.events(task.id).some(e=>e.type==="execution_only_inputs_verified"),true);
    const second=await expect(await call("/v1/videos",payload,headers),202);
    assert.equal(second.id,first.id);assert.equal(second.execution_only.prompt.sha256,HASH);
    const receipt=await expect(await call("/v1/video-submissions/"+id),200);
    assert.equal(receipt.task_id,first.id);assert.match(receipt.execution_only_digest,/^[a-f0-9]{64}$/);
    await expect(await call("/v1/videos",{...payload,prompt:"different"},headers),409,"execution_only_receipt_conflict");
    await expect(await call("/v1/videos",{...payload,executionOnly:false},headers),409,"execution_only_receipt_conflict");
    assert.equal(comfyCalls.length,1);assert.equal(textCalls.length,0);
    engine.cancelTask(first.id);
});

test("Tela strict HTTP preserves exact prompt and negative bytes on provider request",async t=>{
    const {engine,call,textCalls,telaCalls}=await boot(t,"tela");
    const cap=await expect(await call("/v1/models/tela-h3?executionOnly=1"),200);assert.equal(cap.execution_only.allowed,true);
    const payload={model:"tela-h3",prompt:PROMPT,negative_prompt:NEGATIVE,executionOnly:true};
    const preview=await expect(await call("/v1/videos",{...payload,dry_run:true}),200);
    assert.equal(preview.execution_only.prompt.sha256,HASH);
    assert.equal(telaCalls.length,0);
    const result=await expect(await call("/v1/videos",payload),200);
    await eventually(()=>telaCalls.length===1);
    assert.equal(telaCalls[0].prompt,PROMPT);assert.equal(telaCalls[0]["prompt-neg"],NEGATIVE);
    assert.equal(telaCalls[0].executionOnly,undefined);
    assert.equal((engine.tasks.get(result.id)?.params.executionOnly as any).prompt.sha256,HASH);
    assert.equal(textCalls.length,0);
});

test("literal evidence is validated again on actual graph and disconnected text/transform nodes block",()=>{
    const config={title:"Literal",backend:"comfyui",operation:"generate",description:"",fields:FIELDS,outputNodes:["4"]};
    const values=strictWorkflowValues(GRAPH,config,{prompt:PROMPT,negative:NEGATIVE},PROMPT,NEGATIVE);
    const final=structuredClone(GRAPH);final["1"].inputs.text=PROMPT;final["2"].inputs.text=NEGATIVE;
    const addresses=proveStrictGraph(final,config,values.__executionOnly as any);
    validateStrictSubmittedGraph(final,addresses);
    final["1"].inputs.text="wrong";
    assert.throws(()=>validateStrictSubmittedGraph(final,addresses),/未提交/);
    assert.throws(()=>proveStrictGraph(final,config,values.__executionOnly as any),/未提交/);
    const disconnected=structuredClone(GRAPH);disconnected["3"].inputs.positive=["2",0];
    assert.throws(()=>strictWorkflowValues(disconnected,config,{prompt:PROMPT},PROMPT),/未连接/);
    const transformed={...GRAPH,"1":{class_type:"StringReplace",inputs:{text:"old"}}};
    assert.throws(()=>strictWorkflowValues(transformed,config,{prompt:PROMPT},PROMPT),/字符串转换/);
});

test("direct console submission and real image batch complete without consulting LLM; exact idempotent replay",async t=>{
    const {engine,install,call,textCalls,comfyCalls}=await boot(t,"comfyui",true);
    const model=await install("image-execution.json");
    const endpoint="/api/workflows/"+encodeURIComponent(model)+"/run";
    const fields={prompt:PROMPT,negative:NEGATIVE};
    await expect(await call(endpoint,{fields:{...fields,__executionOnly:{fake:true}}}),400,"execution_only_receipt_conflict");
    await expect(await call(endpoint,{fields,prompt:"changed",executionOnly:true}),422,"execution_only_prompt_unbound");
    const direct=await expect(await call(endpoint,{fields,executionOnly:true,clientTaskId:crypto.randomUUID()}),200);
    await eventually(()=>engine.tasks.get(direct.taskId)?.status==="succeeded");
    assert.equal(comfyCalls[0].prompt["1"].inputs.text,PROMPT);
    assert.equal(direct.execution_only.prompt.sha256,HASH);
    const payload={model,prompt:PROMPT,negative_prompt:NEGATIVE,executionOnly:true};
    const headers={"idempotency-key":"strict-image-repeat"};
    const first=await expect(await call("/v1/images/generations",payload,headers),200);
    assert.equal(first.execution_only.prompt.sha256,HASH);
    assert.equal(first.data.length,1);
    assert.equal(comfyCalls[1].prompt["1"].inputs.text,PROMPT);
    assert.equal((await expect(await call("/v1/images/generations",payload,headers),200)).task_id,first.task_id);
    await expect(await call("/v1/images/generations",{...payload,executionOnly:false},headers),409,"idempotency_conflict");
    assert.equal(comfyCalls.length,2);assert.equal(textCalls.length,0);
});

test("Tela native preset LLM is opt-in, persists and reaches the actual provider without affecting strict execution", async t => {
    const { engine, call, textCalls, telaCalls } = await boot(t, "tela");
    const sourceWorkflow="parser-fixture.json", id=telaPresetId(sourceWorkflow), now=new Date().toISOString();
    engine.settings.set("tela.presets.v1", [{id,sourceWorkflow,title:"Parser",defaults:{seed:12,steps:8},checkpoint:"checkpoint.safetensors",loras:[],createdAt:now,updatedAt:now}]);
    const model="parser-tela";
    createModel(engine,{name:model,workflows:[id],capability:"video"});
    const path="/api/tela-workflows/"+id;
    // Use the same HTTP client for the public configuration endpoint.
    const update = async (llm:unknown) => {
        const list=await call("/api/tela-workflows");
        const base=new URL(list.url).origin;
        return fetch(base+path,{method:"PUT",headers:{authorization:"Bearer stage8-test","content-type":"application/json"},body:JSON.stringify({llm})});
    };
    const llm={enabled:true,model:"mock-llm",instructions:"retain dialogue",promptFormat:"ref2va",reasoningEffort:"off",timeoutMs:12000,maxOutputTokens:512};
    await expect(await update({enabled:"yes"}),400);
    let dry=await expect(await call("/v1/videos",{model,prompt:"before",dry_run:true}),200);
    assert.equal(dry.llm,undefined);assert.equal(textCalls.length,0);
    assert.deepEqual((await expect(await update(llm),200)).preset.llm,llm);
    assert.deepEqual((await expect(await call("/api/tela-workflows"),200)).data[0].llm,llm);
    // Normal preview makes exactly one text call, but none to the video engine.
    dry=await expect(await call("/v1/videos",{model,prompt:"before",dry_run:true,steps:10}),200);
    assert.equal(dry.llm.prompt,"changed by upstream");
    assert.equal(dry.values.steps,10);
    assert.equal(textCalls.length,1);assert.equal(telaCalls.length,0);
    const result=await expect(await call("/v1/videos",{model,prompt:"normal actual",frames:120}),200);
    await eventually(()=>telaCalls.length===1);
    assert.equal(telaCalls[0].prompt,"changed by upstream");assert.equal(telaCalls[0].frames,120);
    assert.equal(telaCalls[0].steps,8);
    assert.equal(telaCalls[0].__llm,undefined);
    const event=engine.tasks.events(result.id).find(e=>e.type==="llm_preparse");
    assert.ok(event);assert.match(JSON.stringify(event),/normal actual/);
    const strict=await expect(await call("/v1/videos",{model,prompt:PROMPT,executionOnly:true}),200);
    await eventually(()=>telaCalls.length===2);
    assert.equal(telaCalls[1].prompt,PROMPT);assert.equal(textCalls.length,2);
    assert.equal(strict.llm,undefined);assert.ok(!engine.tasks.events(strict.id).some(e=>e.type==="llm_preparse"));
    const kept=await expect(await call("/v1/videos",{model,prompt:"keep me",keep_prompt:true}),200);
    await eventually(()=>telaCalls.length===3);assert.equal(telaCalls[2].prompt,"keep me");
    assert.equal(kept.llm.prompt,"keep me");
    const suggestions=await expect(await call("/v1/videos",{model,prompt:"parser-fixture-suggestions",frames:124,dry_run:true}),200);
    assert.equal(suggestions.values.steps,8,"configured steps win");
    assert.equal(suggestions.values.frames,124,"explicit frames win");
    assert.equal(suggestions.values.seconds,undefined);
    assert.equal(suggestions.values.cfg,2.5);
    assert.equal(suggestions.values.size,"1280x704","invalid suggestion discarded");
    assert.deepEqual(suggestions.llm.params,{cfg:2.5});
    const failure=await expect(await call("/v1/videos",{model,prompt:"parser-fixture-failure",dry_run:true}),200);
    assert.equal(failure.llm.prompt,"parser-fixture-failure");assert.ok(failure.llm.error);
    const callsBeforeMock=textCalls.length;
    engine.settings.set("debug.mock",{enabled:true});
    await expect(await call("/v1/videos",{model,prompt:"mock",dry_run:true}),200);
    assert.equal(textCalls.length,callsBeforeMock);assert.equal(telaCalls.length,3);
    await expect(await update({...llm,enabled:false}),200);
    engine.settings.set("debug.mock",{enabled:false});
    dry=await expect(await call("/v1/videos",{model,prompt:"disabled",dry_run:true}),200);
    assert.equal(dry.llm,undefined);assert.equal(textCalls.length,callsBeforeMock);
});

test("fixed local Tela preset: exact plan, stale rejection, one admission and durable replay", async t=>{
    const {engine,call,textCalls,telaCalls}=await boot(t,"tela");
    const sourceWorkflow="fixture-video.json", presetId=telaPresetId(sourceWorkflow), now=new Date().toISOString();
    const preset={id:presetId,sourceWorkflow,title:"Fixture",defaults:{seed:12,steps:8},checkpoint:"checkpoint.safetensors",loras:[],createdAt:now,updatedAt:now};
    const save=(patch:Record<string,unknown>={})=>engine.settings.set("tela.presets.v1",[{...preset,...patch}]);
    save();
    const model=createModel(engine,{name:"strict-tela",workflows:[presetId],capability:"video"});
    const plan=()=>expectCall("/v1/models/strict-tela?video_workflow_plan=1&reference_count=0&executionOnly=1");
    async function expectCall(path:string,data?:unknown,headers={}){return expect(await call(path,data,headers),200);}
    const a=await plan();assert.equal(a.execution_only.allowed,true);assert.match(a.workflow_revision,/^v1:[a-f0-9]{64}$/);
    assert.equal(telaWorkflowRevision(preset,"https://example.com",false),null);
    assert.equal(telaWorkflowRevision(preset,"http://127.0.0.1",true),null);
    assert.equal(telaWorkflowRevision({...preset,loras:undefined},"http://127.0.0.1",false),null);
    const payload={model:"strict-tela",prompt:PROMPT,negative_prompt:NEGATIVE,executionOnly:true,expected_workflow_revision:a.workflow_revision};
    const dry=await expectCall("/v1/videos/pinned",{...payload,dry_run:true});assert.equal(dry.workflow_revision,a.workflow_revision);assert.equal(dry.values.seed,12);
    save({defaults:{seed:44,steps:8}});const b=await plan();assert.notEqual(b.workflow_revision,a.workflow_revision);
    const rejectedId=crypto.randomUUID();
    await expect(await call("/v1/videos/pinned",payload,{"x-canvas-video-request-id":rejectedId}),409,"workflow_revision_changed");
    const rejected=await expectCall("/v1/video-submissions/"+rejectedId);assert.equal(rejected.outcome,"not_submitted");
    assert.equal(telaCalls.length,0);assert.equal(engine.tasks.list().length,0);
    save({defaults:{seed:44,steps:8},loras:[{file:"texture.safetensors",strength:0.5}]});const c=await plan();assert.notEqual(c.workflow_revision,b.workflow_revision);
    const valid={...payload,expected_workflow_revision:c.workflow_revision};
    const id=crypto.randomUUID(),headers={"x-canvas-video-request-id":id};
    const result=await expectCall("/v1/videos/pinned",valid,headers);assert.equal(result.workflow_revision,c.workflow_revision);
    await eventually(()=>telaCalls.length===1);assert.equal(telaCalls[0].prompt,PROMPT);assert.equal(telaCalls[0].seed,44);assert.deepEqual(telaCalls[0].options,["lora=none","lora=texture.safetensors:0.5:branch"]);
    const receipt=await expectCall("/v1/video-submissions/"+id);assert.equal(receipt.task_id,result.id);assert.equal(receipt.workflow_revision,c.workflow_revision);
    save({defaults:{seed:99,steps:8}});
    const replay=await expect(await call("/v1/videos/pinned",valid,headers),202);assert.equal(replay.id,result.id);assert.equal(replay.workflow_revision,c.workflow_revision);
    assert.equal(textCalls.length,0);assert.equal(telaCalls.length,1);
    updateModel(engine,model.id,{omni:{enabled:true,indexPrompt:"",routeRule:"choose",candidates:[{workflow:presetId,enabled:true,triggers:[]}],defaultByScenario:{text:presetId}}});
    await expect(await call("/v1/models/strict-tela?executionOnly=1"),409,"execution_only_llm_route_required");
});

test("fixed local queue admits two original requests before either result, with no cross-workflow switch",async t=>{
    const {engine,install,call,comfyCalls,textCalls}=await boot(t,"comfyui");
    const model=await install("queue-literal.json");
    const cap=await expect(await call("/v1/models/"+model+"?executionOnly=1&reference_count=0"),200);
    assert.match(cap.fixed_local_prompt_queue,/^v1:[a-f0-9]{64}$/);
    const id="fixed-local-batch";
    await expect(await call("/api/canvas-video-batches",{id,segments:[{key:"a",label:"A",model},{key:"b",label:"B",model}]}),200);
    const submit=async(key:string,requestId:string)=>expect(await call("/v1/videos/pinned",{
        model,prompt:PROMPT,negative_prompt:NEGATIVE,executionOnly:true,expected_workflow_revision:cap.workflow_revision
    },{"x-canvas-batch-id":id,"x-canvas-batch-segment":key,"x-canvas-fixed-local-queue":cap.fixed_local_prompt_queue,"x-canvas-video-request-id":requestId}),202);
    const aId=crypto.randomUUID(),bId=crypto.randomUUID();
    const a=await submit("a",aId);
    await eventually(()=>comfyCalls.length===1);
    const b=await submit("b",bId);
    await eventually(()=>comfyCalls.length===2);
    assert.notEqual(a.id,b.id);
    assert.ok([a.id,b.id].every(taskId=>["queued","running"].includes(engine.tasks.get(taskId)?.status??"")));
    assert.equal((await submit("a",aId)).id,a.id);
    assert.equal(comfyCalls.length,2);assert.equal(textCalls.length,0);
    const journal=await expect(await call("/api/canvas-video-batches/"+id),200);
    assert.deepEqual(journal.segments.map((r:any)=>r.attempts.map((x:any)=>x.taskId)),[[a.id],[b.id]]);
    engine.cancelTask(a.id);engine.cancelTask(b.id);
});

test("fixed local native H3 queue sends independent prompts first then exact AV source/load/export/load-only, with distinct archived outputs",async t=>{
    const {engine,install,call,comfyCalls,textCalls,videoReady,dir}=await boot(t,"comfyui");
    const comfyRoot=path.join(dir,"comfy-fixture");fs.mkdirSync(comfyRoot);
    t.mock.method(engine.bridge,"localH3DirectConfig",()=>({ready:true,rootDir:comfyRoot,inputDir:comfyRoot,cacheDir:comfyRoot,mediaDir:dir}));
    t.mock.method(engine.bridge,"prepareH3ContinuationSeed",(source:any,target:any,index:number)=>stageH3ContinuationSeed(comfyRoot,source,target,index));
    const model=await install("fixed-native-h3-chain.json",{
        "1":{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:{提示词:"old",启用潜空间续写:false,潜空间续写任务:""}},
        "4":{class_type:"VHS_VideoCombine",inputs:{images:["1",0],audio:["1",1]}}
    },{fields:[{id:"prompt",node:"1",input:"提示词",name:"Prompt",type:"text",isPrompt:true,role:"prompt"}],llm:{enabled:false}});
    const cap=await expect(await call("/v1/models/"+model+"?executionOnly=1&reference_count=0"),200);
    assert.match(cap.fixed_local_prompt_queue,/^v1:[a-f0-9]{64}$/);
    const id="native-fixed-local-chain";
    await expect(await call("/api/canvas-video-batches",{id,segments:[
        {key:"a",label:"A",model},{key:"b",label:"B",model,dependsOn:"a"},
        {key:"c",label:"C",model,dependsOn:"b"},{key:"d",label:"D",model}
    ]}),200);
    const requestIds=new Map<string,string>();
    const submit=async(key:string,continuation?:any)=> {
        const requestId=requestIds.get(key)??crypto.randomUUID();requestIds.set(key,requestId);
        return expect(await call("/v1/videos/"+(continuation?"pinned-continuation":"pinned"),{
            model,prompt:PROMPT,executionOnly:true,expected_workflow_revision:cap.workflow_revision,...(continuation?{continuation}:{})
        },{"x-canvas-batch-id":id,"x-canvas-batch-segment":key,"x-canvas-fixed-local-queue":cap.fixed_local_prompt_queue,"x-canvas-video-request-id":requestId}),202);
    };
    // Fake upstream supplies syntactically valid AV container slots and distinct
    // archive bytes, never a GPU/model invocation. Inspect actual /prompt graph.
    function writeSeed(taskId:string,index:number){
        const folder=path.join(comfyRoot,"output",h3ContinuationFolder({workflow:model,group:"media2api-video",run:taskId}));
        fs.mkdirSync(folder,{recursive:true});
        const data=Buffer.from("fixture-av-"+taskId);
        const header=Buffer.from(JSON.stringify({__metadata__:{format:"h3_motion_context_av_v1"},audio:{shape:[1],data_offsets:[0,2]},video:{shape:[1],data_offsets:[2,data.length]}}));
        const size=Buffer.alloc(8);size.writeBigUInt64LE(BigInt(header.length));
        const bytes=Buffer.concat([size,header,data]);fs.writeFileSync(path.join(folder,"clip_"+String(index).padStart(5,"0")+".safetensors"),bytes);return bytes;
    }
    const descriptor=(index:number)=>JSON.parse(comfyCalls[index].prompt.nf_v15.inputs["潜空间续写任务"]);
    const done=async(taskId:string,promptId:string)=>{
        videoReady.add(promptId);
        for(let i=0;i<400;i++){const task=engine.tasks.get(taskId);if(task?.status==="succeeded"){
            const media=(task.result?.media as Array<{storageKey:string}>)[0];
            assert.ok(engine.media.meta(media.storageKey)?.sha256);return media.storageKey;
        }if(task?.status==="failed")throw Error(task.error??"failed");await sleep(20);}
        throw Error("original task did not finish: "+JSON.stringify(engine.tasks.get(taskId)));
    };
    const a=await submit("a",{mode:"latent",save_latent:true});
    await eventually(()=>comfyCalls.length===1);
    assert.equal(descriptor(0).run,a.id);assert.equal(descriptor(0).index,1);
    const d=await submit("d");await eventually(()=>comfyCalls.length===2);
    assert.ok(!comfyCalls[1].prompt.nf_v15);
    assert.ok(videoReady.size===0);
    const aSeed=writeSeed(a.id,1);
    const dKey=await done(d.id,"p-2");
    const aKey=await done(a.id,"p-1");
    const aSha=engine.media.meta(aKey)!.sha256;
    const bReq={mode:"latent",save_latent:true,source_task_id:a.id,source_sha256:aSha};
    const b=await submit("b",bReq);await eventually(()=>comfyCalls.length===3);
    assert.equal(descriptor(2).index,2);
    const bFolder=path.join(comfyRoot,"output",h3ContinuationFolder({workflow:model,group:"media2api-video",run:b.id}));
    assert.deepEqual(fs.readFileSync(path.join(bFolder,"clip_00001.safetensors")),aSeed);
    const bSeed=writeSeed(b.id,2);
    const bKey=await done(b.id,"p-3");
    assert.deepEqual(fs.readFileSync(path.join(bFolder,"clip_00001.safetensors")),bSeed);
    const c=await submit("c",{mode:"latent",save_latent:false,source_task_id:b.id,source_sha256:engine.media.meta(bKey)!.sha256});
    await eventually(()=>comfyCalls.length===4);assert.equal(descriptor(3).index,2);
    const cFolder=path.join(comfyRoot,"output",h3ContinuationFolder({workflow:model,group:"media2api-video",run:c.id}));
    assert.deepEqual(fs.readFileSync(path.join(cFolder,"clip_00001.safetensors")),bSeed);
    // The V15 node may still emit a slot while loading; save_latent:false
    // must remain unadvertised in the gateway, even when the slot exists.
    writeSeed(c.id,2);
    const cKey=await done(c.id,"p-4");
    assert.equal(new Set([aKey,bKey,cKey,dKey]).size,4);
    for(const [task,loaded,saved] of [[a,false,true],[b,true,true],[c,true,false]] as const){
        const detail=await expect(await call("/api/runs/"+encodeURIComponent("task:"+task.id)),200);
        assert.equal(detail.continuation.loaded,loaded);
        assert.equal(detail.continuation.saved,saved);
    }
    const journal=await expect(await call("/api/canvas-video-batches/"+id),200);
    assert.deepEqual(journal.segments.map((r:any)=>r.attempts.map((x:any)=>x.taskId)),[[a.id],[b.id],[c.id],[d.id]]);
    assert.equal((await submit("b",bReq)).id,b.id);
    assert.equal(comfyCalls.length,4);assert.equal(textCalls.length,0);
});

test("MAGI-2 saved pre-parser compiles the exact submitted video prompt; pure execution and keep_prompt stay intact",async t=>{
    const {engine,install,call,textCalls,comfyCalls}=await boot(t,"comfyui");
    const model=await install("magi2-fixture.json",GRAPH,{llm:{enabled:true,model:"mock-llm",promptFormat:"magi2-t2v"}});
    const endpoint="/api/workflows/"+encodeURIComponent(model)+"/llm";
    const root=new URL((await call("/api/llm")).url).origin;
    const patch=async(data:unknown)=>fetch(root+endpoint,{method:"PUT",headers:{authorization:"Bearer stage8-test","content-type":"application/json"},body:JSON.stringify(data)});
    await expect(await patch({promptFormat:"magi2-t2v",maxOutputTokens:8192}),200);
    await expect(await patch({timeoutMs:20000}),200);
    assert.equal((await engine.workflows.get(model)).config.llm?.promptFormat,"magi2-t2v");
    await expect(await patch({promptFormat:"invalid"}),400);
    const payload={model,prompt:"magi-structured-fixture",seconds:6};
    const dry=await expect(await call("/v1/videos",{...payload,dry_run:true}),200);
    assert.match(dry.values.prompt,/# global_layer/);
    assert.match(dry.values.prompt,/# dynamic_layer/);
    assert.match(dry.values.prompt,/timestamp_range:00:00.0-00:06.0/);
    assert.deepEqual(dry.llm.params,{});
    assert.match(JSON.stringify(textCalls[0]),/seconds\\?":6/);
    assert.equal((textCalls[0] as any).max_tokens,8192);
    const run=await expect(await call("/v1/videos",payload),202);
    await eventually(()=>comfyCalls.length===1);
    assert.equal(comfyCalls[0].prompt["1"].inputs.text,dry.values.prompt);
    assert.ok(engine.tasks.events(run.id).find(e=>e.type==="llm_preparse"));
    const strict=await expect(await call("/v1/videos",{...payload,executionOnly:true,dry_run:true}),200);
    assert.equal(strict.values.prompt,payload.prompt);
    const kept=await expect(await call("/v1/videos",{...payload,keep_prompt:true,dry_run:true}),200);
    assert.equal(kept.values.prompt,payload.prompt);
    const timing=await expect(await call("/v1/videos",{...payload,seconds:8,dry_run:true}),200);
    assert.equal(timing.values.prompt,payload.prompt);
    assert.match(timing.llm.error,/时长/);
    assert.equal(textCalls.length,2);
    engine.cancelTask(run.id);
});

test("Tela MAGI-2 editor saves official formats, previews unsaved drafts, and compiles the actual resolved request", async t => {
    const {engine,call,textCalls,telaCalls}=await boot(t,"tela");
    const id="tela-magi2-preset-"+"a1".repeat(12), now=new Date().toISOString();
    engine.settings.set("tela.presets.v1",[{id,family:"magi2",sourceWorkflow:"native-magi",title:"MAGI-2",checkpoint:"checkpoint.safetensors",defaults:{size:"608x352",seconds:6,fps:12.5,steps:8,seed:7},loras:[],createdAt:now,updatedAt:now,llm:{enabled:true,model:"mock-llm",promptFormat:"ref2va"}}]);
    const base=new URL((await call("/api/tela-workflows")).url).origin;
    const update=(llm:unknown)=>fetch(base+"/api/tela-workflows/"+id,{method:"PUT",headers:{authorization:"Bearer stage8-test","content-type":"application/json"},body:JSON.stringify({llm,defaults:{size:"608x352",seconds:6,frames:null,fps:12.5,steps:8,seed:7,negative_prompt:"blur"}})});
    // An enabled legacy H3 format on a MAGI preset is automatically resolved.
    let dry=await expect(await call("/v1/videos",{model:id,prompt:"magi-structured-fixture",dry_run:true}),200);
    assert.equal(dry.llm.promptFormat,"magi2-t2v"); assert.match(dry.llm.prompt,/# global_layer/);
    assert.equal(dry.values.fps,12.5);assert.equal(dry.values.seed,7);
    for(const promptFormat of ["magi2-t2v","magi2-i2v","magi2-r2v","magi2-guide"]){
        const llm={enabled:true,model:"mock-llm",promptFormat};
        assert.deepEqual((await expect(await update(llm),200)).preset.llm,llm);
        assert.deepEqual((await expect(await call("/api/tela-workflows"),200)).data[0].llm,llm);
    }
    const auto={enabled:true,model:"mock-llm"};
    await expect(await update(auto),200);
    const preview=await expect(await call("/api/tela-workflows/"+id+"/llm/preview",{prompt:"magi-tela-i2v-fixture",llm:auto,defaults:{size:"608x352",frames:75,fps:12.5},media:{images:0,videos:0,audios:0,firstFrame:1,lastFrame:0}}),200);
    assert.equal(preview.report.promptFormat,"magi2-i2v");assert.match(preview.report.promptAfter,/# global_caption/);
    assert.equal((await expect(await call("/api/tela-workflows"),200)).data[0].defaults.seconds,6,"preview does not persist drafts");
    assert.equal(telaCalls.length,0);
    const ref="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+l8P0AAAAASUVORK5CYII=";
    const submitted=await expect(await call("/v1/videos",{model:id,prompt:"magi-tela-ref-fixture",refs:[ref,ref],fps:25,frames:150,"prompt-neg":"explicit negative"}),200);
    await eventually(()=>telaCalls.length===1);
    assert.equal(telaCalls[0].prompt,"ref_1 walks past ref_2.");assert.equal(telaCalls[0].fps,25);assert.equal(telaCalls[0].frames,150);
    assert.equal(telaCalls[0].seed,7);assert.equal(telaCalls[0]["prompt-neg"],"explicit negative");assert.equal(telaCalls[0].refs.length,2);
    assert.equal(submitted.llm.promptFormat,"magi2-r2v");
    const textRequest=textCalls.at(-1) as {messages:unknown[]};
    const messages=JSON.stringify(textRequest.messages);assert.match(messages,/实际执行参数与参考数量/);assert.match(messages,/images/);assert.doesNotMatch(messages,/iVBORw0KGgo/);
    const before=textCalls.length;
    // MAGI-2 不再因 executionOnly 跳过前置解析：仍编译官方格式并记录回执。
    const strict=await expect(await call("/v1/videos",{model:id,prompt:PROMPT,executionOnly:true}),200);
    await eventually(()=>telaCalls.length===2);
    assert.equal(textCalls.length,before+1);
    assert.equal(strict.llm.promptFormat,"magi2-t2v");
    assert.equal(strict.llm.promptBefore,PROMPT);
    assert.ok(strict.llm.error,"mock 上游返回非 t2v caption 时按降级记录，而不是跳过解析");
    // fixture 的 mock 上游未给 t2v caption 结构，编译降级后保留原文；回执与证据都如实记录。
    assert.equal(telaCalls[1].prompt,PROMPT);
    assert.equal(strict.execution_only.prompt.sha256,HASH);
    assert.ok(engine.tasks.events(strict.id).some(e=>e.type==="llm_preparse"));
    assert.equal(telaCalls[1]["prompt-neg"],"blur");
    // 画布生产走 /v1/videos/pinned；固定版本同样不得跳过 MAGI-2 前置解析。
    const cap=await expect(await call("/v1/models/"+id+"?executionOnly=1"),200);
    assert.match(cap.workflow_revision,/^v1:[a-f0-9]{64}$/);
    const beforePinned=textCalls.length, callsBefore=telaCalls.length;
    const pinned=await expect(await call("/v1/videos/pinned",{model:id,prompt:PROMPT,executionOnly:true,expected_workflow_revision:cap.workflow_revision}),200);
    await eventually(()=>telaCalls.length===callsBefore+1);
    assert.equal(textCalls.length,beforePinned+1);
    assert.equal(pinned.llm.promptFormat,"magi2-t2v");
    assert.equal(pinned.llm.promptBefore,PROMPT);
    assert.equal(pinned.execution_only.prompt.sha256,HASH);
    assert.ok(engine.tasks.events(pinned.id).some(e=>e.type==="llm_preparse"));
});
