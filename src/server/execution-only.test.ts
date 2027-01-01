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
    const upstream=http.createServer(async(req,res)=>{
        const json=(data:unknown,status=200)=>res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(data));
        const post=async()=>{const chunks:Buffer[]=[];for await(const c of req)chunks.push(c);return JSON.parse(Buffer.concat(chunks).toString());};
        const pathname=new URL(req.url??"/","http://fixture").pathname;
        if(pathname==="/v1/chat/completions"){
            textCalls.push(await post());return json({choices:[{message:{content:JSON.stringify({prompt:"changed by upstream",params:{}})}}]});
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
            return completeComfy?json({[id!]:{outputs:{"4":{images:[{filename:"o.png",type:"output",subfolder:""}]}},status:{status_str:"success",completed:true}}}):json({});
        }
        if(pathname==="/view")return res.writeHead(200,{"content-type":"image/png"}).end(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489","hex"));
        return json({});
    });
    const url=await listen(upstream);
    const engine=createEngine({dirs:{dataDir:dir},comfyUrl:driver==="tela"?"http://127.0.0.1:1":url,...(driver!=="comfyui"?{tela:{url,model:"checkpoint.safetensors"}}:{})});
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
    return {engine,call,install,textCalls,comfyCalls,telaCalls};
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
