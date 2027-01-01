import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { h3ContinuationFolder } from "../comfyui/continuation-seed.js";
import { stageH3ContinuationSeed } from "../comfyui/continuation-seed.js";
import { createModel } from "../models/registry.js";
import { saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";
import { telaWorkflowRevision } from "./video-workflow-revision.js";

test("typed continuation uses exact original SHA/task, not workflow field guesses; no provider calls", async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"video-continuation-api-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
    const server=createEngineServer(engine);
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));engine.close();fs.rmSync(root,{recursive:true,force:true});});
    const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const graph={"1":{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:{}}};
    const {name:wf}=await engine.workflows.upload("continuation.json",graph);
    const config=(await engine.workflows.get(wf)).config;
    await engine.workflows.saveConfig(wf,{...config,fields:[]});
    createModel(engine,{name:"continue",workflows:[wf]});
    const model=await (await fetch(base+"/v1/models/continue?video_workflow_plan=1&reference_count=0")).json() as {workflow_revision:string};
    assert.ok(model.workflow_revision);
    const bytes=Buffer.from("fake archived video");
    const media=engine.media.store(bytes,{mimeType:"video/mp4",category:"output"});
    engine.tasks.create("earlier","workflow",{}, {engineContinuation:{workflow:wf,revision:model.workflow_revision,saved:true}});
    engine.tasks.update("earlier",{status:"succeeded",executor:"comfyui",result:{media:[{storageKey:media.storageKey,mimeType:"video/mp4"}]}});
    const calls:unknown[][]=[];
    t.mock.method(engine.executor,"runBackground",async(...args:unknown[])=>{calls.push(args);return {taskId:"new"};});
    const submit=(continuation:unknown,pinned=true)=>fetch(base+(pinned?"/v1/videos/pinned-continuation":"/v1/videos/continuation"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:"continue",prompt:"shot",expected_workflow_revision:model.workflow_revision,continuation})});
    const video="data:video/mp4;base64,"+bytes.toString("base64");
    assert.equal((await submit({mode:"latent",save_latent:true,source_task_id:"earlier",source_video:video})).status,202);
    let values=calls.at(-1)![2] as Record<string,unknown>;
    assert.equal(values.latent_prev_task,"earlier");assert.equal(values.prev_video,video);assert.equal(values.latent_save,true);
    assert.equal((await submit({mode:"latent",save_latent:false,source_task_id:"earlier",source_video:"data:video/mp4;base64,YQ=="})).status,202);
    values=calls.at(-1)![2] as Record<string,unknown>;
    assert.equal(values.latent_prev_task,"");assert.equal(values.resume_prev,true);
    assert.equal((await submit({mode:"video",save_latent:false,source_task_id:"earlier",source_video:video},false)).status,202);
    assert.equal((calls.at(-1)![2] as Record<string,unknown>).latent_prev_task,"");
    assert.equal((await submit({mode:"latent",save_latent:true,source_video:"/media/foreign"})).status,400);
    assert.equal((await submit({mode:"latent",save_latent:false,source_task_id:"earlier",source_sha256:createHash("sha256").update(bytes).digest("hex")})).status,202);
    assert.equal((calls.at(-1)![2] as any).latent_prev_task,"earlier");
    assert.equal((await submit({mode:"latent",save_latent:true})).status,202);
    assert.equal((calls.at(-1)![2] as any).latent_save,true);
    assert.equal(calls.length,5);
    assert.equal(typeof calls[0][6],"string");
});

test("auto continuation format follows the canvas consecutive stream: isolated passes video, consecutive uses latent without uploading video", async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"auto-continuation-format-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
    const server=createEngineServer(engine, { allowLocalEngineControl: true });
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));engine.close();fs.rmSync(root,{recursive:true,force:true});});
    const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const graph={"1":{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:{}}};
    const {name:wf}=await engine.workflows.upload("auto-continuation.json",graph);
    await engine.workflows.saveConfig(wf,{...(await engine.workflows.get(wf)).config,fields:[]});
    createModel(engine,{name:"auto-continue",workflows:[wf]});
    const model=await (await fetch(base+"/v1/models/auto-continue?video_workflow_plan=1&reference_count=0")).json() as {workflow_revision:string};
    const bytes=Buffer.from("archived predecessor video");
    const sha=createHash("sha256").update(bytes).digest("hex");
    const media=engine.media.store(bytes,{mimeType:"video/mp4",category:"output"});
    engine.tasks.create("earlier","workflow",{},{engineContinuation:{workflow:wf,revision:model.workflow_revision,saved:true}});
    engine.tasks.update("earlier",{status:"succeeded",executor:"comfyui",result:{media:[{storageKey:media.storageKey,mimeType:"video/mp4"}]}});
    const calls:unknown[][]=[];
    t.mock.method(engine.executor,"runBackground",async(...args:unknown[])=>{calls.push(args);return {taskId:"new"};});
    const video="data:video/mp4;base64,"+bytes.toString("base64");
    const submit=(continuation:unknown,requestId:string)=>fetch(base+"/v1/videos/pinned-continuation",{method:"POST",headers:{"content-type":"application/json","x-canvas-video-request-id":requestId},body:JSON.stringify({model:"auto-continue",prompt:"shot",expected_workflow_revision:model.workflow_revision,continuation})});
    const status=async()=>(await (await fetch(base+"/api/local-engines")).json()) as {canvasVideoStream:{continuationMode:string;active:boolean}};
    assert.equal((await status()).canvasVideoStream.continuationMode,"video");
    const isolated=await submit({mode:"auto",save_latent:true,source_task_id:"earlier",source_video:video,source_sha256:sha},"11111111-1111-4111-8111-111111111111");
    assert.equal(isolated.status,202);
    let values=calls.at(-1)![2] as Record<string,unknown>;
    assert.equal(values.latent_prev_task,"","isolated submission uses video format");
    assert.equal(values.prev_video,video);
    assert.equal(values.latent_save,true,"isolated submission still saves a latent for a following consecutive segment");
    assert.equal((await status()).canvasVideoStream.continuationMode,"latent");
    const consecutive=await submit({mode:"auto",save_latent:true,source_task_id:"earlier",source_sha256:sha},"22222222-2222-4222-8222-222222222222");
    assert.equal(consecutive.status,202,await consecutive.clone().text());
    values=calls.at(-1)![2] as Record<string,unknown>;
    assert.equal(values.latent_prev_task,"earlier","consecutive submission uses latent format");
    assert.equal(values.resume_prev,false);
    assert.equal(values.prev_video,null,"latent format does not upload or pass the predecessor video");
});

test("executor creates a gateway-owned latent slot for a source task, not a canvas parent", async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"engine-latent-prep-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
    t.after(()=>{engine.close();fs.rmSync(root,{recursive:true,force:true});});
    t.mock.method(engine.bridge,"localH3DirectConfig",()=>({ready:true,rootDir:root,inputDir:root,cacheDir:root,mediaDir:root}));
    t.mock.method(engine.bridge,"isLocalUrl",()=>true);
    const graph={"1":{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:{}},"2":{class_type:"SaveVideo",inputs:{video:["1",0]}}};
    const execute=engine.executor as unknown as {prepareRun:(...args:unknown[])=>Promise<{prepared:Record<string,{inputs:Record<string,unknown>}>,task:{params:Record<string,unknown>}}>};
    const result=await execute.prepareRun(graph,{title:"latent",fields:[]},{
        latent_save:true,__engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),saveRequested:true,requestedMode:"latent"}
    },"test","http://127.0.0.1:8188","fixture","engine-task",undefined,undefined,undefined);
    const descriptor=JSON.parse(String(result.prepared.nf_v15.inputs["潜空间续写任务"]));
    assert.deepEqual(descriptor,{workflow:"fixture",node:"nf_v15",group:"media2api-video",run:"engine-task",index:1});
    assert.equal((result.task.params.engineContinuation as any).mechanism,"source");
    assert.equal(Object.hasOwn(graph,"nf_v15"),false);
});

test("executor loads only the predecessor's complete AV file and stages an isolated new slot", async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"engine-latent-stage-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
    t.after(()=>{engine.close();fs.rmSync(root,{recursive:true,force:true});});
    t.mock.method(engine.bridge,"localH3DirectConfig",()=>({ready:true,rootDir:root,inputDir:root,cacheDir:root,mediaDir:root}));
    t.mock.method(engine.bridge,"isLocalUrl",()=>true);
    t.mock.method(engine.bridge,"prepareH3ContinuationSeed",(source:any,target:any,index:number)=>stageH3ContinuationSeed(root,source,target,index));
    const identity={workflow:"fixture",group:"media2api-video",run:"earlier"};
    const sourceDir=path.join(root,"output",h3ContinuationFolder(identity));fs.mkdirSync(sourceDir,{recursive:true});
    const data=Buffer.from("sample-av-payload");
    const header=Buffer.from(JSON.stringify({__metadata__:{format:"h3_motion_context_av_v1"},audio:{shape:[1],data_offsets:[0,2]},video:{shape:[1],data_offsets:[2,data.length]}}));
    const size=Buffer.alloc(8);size.writeBigUInt64LE(BigInt(header.length));const latent=Buffer.concat([size,header,data]);
    const sourceFile=path.join(sourceDir,"clip_00001.safetensors");fs.writeFileSync(sourceFile,latent);
    const graph={"1":{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:{}},"2":{class_type:"SaveVideo",inputs:{video:["1",0]}}};
    const executor=engine.executor as unknown as {prepareRun:(...args:unknown[])=>Promise<{prepared:Record<string,{inputs:Record<string,unknown>}>,task:{params:Record<string,unknown>}}>};
    const result=await executor.prepareRun(graph,{title:"latent",fields:[]},{resume_prev:false,prev_video:null,latent_save:true,latent_prev_task:"earlier",
        __engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),saveRequested:true,requestedMode:"latent",latentSource:"earlier"}},"test","http://127.0.0.1:8188","fixture","next",undefined,undefined,undefined);
    const descriptor=JSON.parse(String(result.prepared.nf_v15.inputs["潜空间续写任务"]));
    assert.equal(descriptor.index,2);assert.equal(descriptor.run,"next");
    assert.deepEqual(fs.readFileSync(path.join(root,"output",h3ContinuationFolder({...identity,run:"next"}),"clip_00001.safetensors")),latent);
    assert.deepEqual(fs.readFileSync(sourceFile),latent);
    assert.equal((result.task.params.engineContinuation as any).mechanism,"latent");
    assert.equal((result.task.params.engineContinuation as any).loaded,true);
    const last=await executor.prepareRun(graph,{title:"latent",fields:[]},{resume_prev:false,prev_video:null,latent_save:false,latent_prev_task:"earlier",
        __engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),saveRequested:false,requestedMode:"latent",latentSource:"earlier"}},"test","http://127.0.0.1:8188","fixture","last",undefined,undefined,undefined);
    assert.equal((last.task.params.engineContinuation as any).loaded,true);
    assert.equal(JSON.parse(String(last.prepared.nf_v15.inputs["潜空间续写任务"])).index,2);
    await assert.rejects(executor.prepareRun(graph,{title:"latent",fields:[]},{resume_prev:false,prev_video:null,latent_save:true,latent_prev_task:"missing",
        __engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),saveRequested:true,requestedMode:"latent",latentSource:"missing"}},"test","http://127.0.0.1:8188","fixture","missing-output",undefined,undefined,undefined),/latent 文件缺失/);
});

test("pinned Tela continuation preview resolves native extend without leaking or submitting source media", async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"tela-video-continuation-http-"));
    const received:string[]=[];
    const upstream=http.createServer((req,res)=>{
        const reply=(value:unknown)=>res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(value));
        if(req.url==="/health")return reply({ok:true,ready:true});
        if(req.url==="/v1/models")return reply({data:[{id:"checkpoint.safetensors",capabilities:{video:true}}]});
        if(req.method==="POST"&&req.url==="/v1/videos") { req.on("data",chunk=>received.push(String(chunk))); req.on("end",()=>reply({id:"unexpected"})); return; }
        return reply({});
    });
    await new Promise<void>(resolve=>upstream.listen(0,"127.0.0.1",resolve));
    const upstreamUrl=`http://127.0.0.1:${(upstream.address() as {port:number}).port}`;
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")},tela:{url:upstreamUrl,model:"checkpoint.safetensors"}});
    const presetId=telaPresetId("native-continuation-fixture");
    const preset=saveTelaPreset(engine.settings,{id:presetId,title:"fixture",sourceWorkflow:"native-continuation-fixture",defaults:{},checkpoint:"checkpoint.safetensors",loras:[]},[]);
    const revision=telaWorkflowRevision(preset,upstreamUrl,false)!;
    const server=createEngineServer(engine);
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;
    const bytes=Buffer.from("selected archived video bytes");
    const sourceVideo=`data:video/mp4;base64,${bytes.toString("base64")}`;
    const sourceSha256=createHash("sha256").update(bytes).digest("hex");
    const post=(pathname:string,continuation:unknown)=>fetch(base+pathname,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        model:presetId,prompt:"next authored shot",seconds:5,audio:"generate",executionOnly:true,expected_workflow_revision:revision,dry_run:true,continuation,
    })});
    t.after(async()=>{server.closeAllConnections();upstream.closeAllConnections();await Promise.all([new Promise<void>(r=>server.close(()=>r())),new Promise<void>(r=>upstream.close(()=>r()))]);engine.close();fs.rmSync(root,{recursive:true,force:true});});

    const valid={mode:"video",save_latent:false,source_video:sourceVideo,source_sha256:sourceSha256,source_frames:39};
    const preview=await post("/v1/videos/pinned-continuation",valid);
    assert.equal(preview.status,200,await preview.clone().text());
    const body=await preview.json() as {workflow_revision:string;values:Record<string,unknown>};
    assert.equal(body.workflow_revision,revision);
    assert.deepEqual(body.values.continuation,{mode:"video",requestedMode:"video",sourceSha256,prefixFrames:39,prefixSeconds:39/24,requestedFrames:120,outputFrames:158,generatedFrames:119,audio:"generate"});
    assert.equal(JSON.stringify(body).includes(bytes.toString("base64")),false);
    assert.equal(received.length,0,"dry run must not submit to Tela");
    assert.equal(engine.tasks.list().length,0,"dry run must not create a task");

    const mismatch=await post("/v1/videos/pinned-continuation",{...valid,source_sha256:"0".repeat(64)});
    assert.equal(mismatch.status,400,"source identity mismatch blocks before provider I/O");
    const unpinned=await post("/v1/videos/continuation",valid);
    assert.equal(unpinned.status,409,"native continuation requires fixed local preset proof");
    assert.equal(received.length,0);
});

test("V17 typed continuation never claims V15 latent compatibility; exact reference fallback has no side effects until execution",async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"video-v17-contract-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
    const server=createEngineServer(engine);
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));engine.close();fs.rmSync(root,{recursive:true,force:true});});
    const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const graph=JSON.parse(fs.readFileSync(new URL("../../workflows/custom/南风V17.json",import.meta.url),"utf8"));
    const {name:wf}=await engine.workflows.upload("v17-fixture.json",graph);
    await engine.workflows.saveConfig(wf,{...(await engine.workflows.get(wf)).config,fields:[]});
    createModel(engine,{name:"v17",workflows:[wf]});
    const model=await (await fetch(base+"/v1/models/v17?video_workflow_plan=1&reference_count=0")).json() as {workflow_revision:string};
    assert.ok(model.workflow_revision);
    const calls:unknown[][]=[];
    t.mock.method(engine.executor,"runBackground",async(...args:unknown[])=>{calls.push(args);return {taskId:"safe-v17"};});
    const submit=(continuation:unknown)=>fetch(base+"/v1/videos/pinned-continuation",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({model:"v17",prompt:"shot",expected_workflow_revision:model.workflow_revision,continuation})});
    const source=await submit({mode:"latent",save_latent:true});
    assert.equal(source.status,202,await source.clone().text());
    const values=calls[0][2] as any;
    assert.equal(values.latent_save,false);
    assert.equal(values.__engineContinuation.latentCapability,"v17_unverified");
    const raw=await submit({mode:"latent",save_latent:false,source_task_id:"earlier",source_sha256:"a".repeat(64)});
    assert.equal(raw.status,400);assert.match(await raw.text(),/latent.*未验证/);
    assert.equal(calls.length,1);
    const video="data:video/mp4;base64,"+Buffer.from("fixture").toString("base64");
    const fallback=await submit({mode:"video",save_latent:true,source_video:video});
    assert.equal(fallback.status,202,await fallback.clone().text());
    assert.equal((calls[1][2] as any).prev_video,video);
    assert.equal((calls[1][2] as any).latent_prev_task,"");
    assert.equal((calls[1][2] as any).latent_save,false);
});

test("V17 actual preparation preserves user video refs and disables only the unverified typed latent descriptor",async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"video-v17-prep-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
    t.after(()=>{engine.close();fs.rmSync(root,{recursive:true,force:true});});
    t.mock.method(engine.bridge,"stageLocalInput",(_data:Uint8Array,label:string)=>label);
    t.mock.method(engine.bridge,"localH3DirectConfig",()=>({ready:true,rootDir:root,inputDir:root,cacheDir:root,mediaDir:root}));
    const graph=JSON.parse(fs.readFileSync(new URL("../../workflows/custom/南风V17.json",import.meta.url),"utf8"));
    // User-provided stale descriptor must not be accidentally used as the
    // gateway's exact source, and other explicit reference slots remain untouched.
    graph.nf_v17.inputs["启用潜空间续写"]=true;
    graph.nf_v17.inputs["潜空间续写任务"]="old descriptor";
    const config={title:"V17 fixture",outputNodes:["nf_output"],fields:[
        {id:"prompt",node:"nf_v17",input:"提示词",name:"Prompt",type:"text"},
        {id:"video1",node:"nf_v17",input:"视频1",name:"Video1",type:"video"},
        {id:"video2",node:"nf_v17",input:"视频2",name:"Video2",type:"video"}
    ]};
    const reference="data:video/mp4;base64,"+Buffer.from("original user reference").toString("base64");
    const prev="data:video/mp4;base64,"+Buffer.from("previous selected video").toString("base64");
    let staged=0;
    t.mock.method(engine.bridge,"stageLocalInput",(_data:Uint8Array,_label:string)=>"input-"+(++staged)+".mp4");
    const exec=engine.executor as unknown as {prepareRun:(...args:unknown[])=>Promise<{prepared:Record<string,{inputs:Record<string,unknown>}>,task:{params:Record<string,unknown>}}>};
    const result=await exec.prepareRun(graph,config,{prompt:"authored",video1:reference,resume_prev:true,prev_video:prev,latent_save:false,
        __engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),saveRequested:true,requestedMode:"video",latentCapability:"v17_unverified"}},"test","http://127.0.0.1:8188","fixture","v17-typed",undefined,undefined,undefined);
    const actual=result.prepared.nf_v17.inputs;
    assert.equal(actual.视频1,"input-1.mp4");assert.equal(actual.视频2,"input-2.mp4");assert.equal(actual.视频3,"未选择");
    assert.equal(actual.提示词,"authored");assert.equal(actual["启用潜空间续写"],false);assert.equal(actual["潜空间续写任务"],"");
    assert.equal((result.task.params.engineContinuation as any).mechanism,"video");
    assert.equal((result.task.params.engineContinuation as any).saved,false);
    assert.equal((result.task.params.engineContinuation as any).latentCapability,"v17_unverified");
    assert.equal(graph.nf_v17.inputs["潜空间续写任务"],"old descriptor");
});
