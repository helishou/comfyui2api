import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { h3ContinuationFolder } from "../comfyui/continuation-seed.js";
import { stageH3ContinuationSeed } from "../comfyui/continuation-seed.js";
import { createModel } from "../models/registry.js";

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
    assert.equal((await submit({mode:"latent",save_latent:false,source_task_id:"earlier"})).status,400);
    assert.equal(calls.length,3);
    assert.equal(typeof calls[0][6],"string");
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
    const result=await executor.prepareRun(graph,{title:"latent",fields:[]},{resume_prev:true,prev_video:"data:video/mp4;base64,YQ==",latent_save:true,latent_prev_task:"earlier",
        __engineContinuation:{workflow:"fixture",revision:"v1:"+"a".repeat(64),saveRequested:true,requestedMode:"latent",latentSource:"earlier"}},"test","http://127.0.0.1:8188","fixture","next",undefined,undefined,undefined);
    const descriptor=JSON.parse(String(result.prepared.nf_v15.inputs["潜空间续写任务"]));
    assert.equal(descriptor.index,2);assert.equal(descriptor.run,"next");
    assert.deepEqual(fs.readFileSync(path.join(root,"output",h3ContinuationFolder({...identity,run:"next"}),"clip_00001.safetensors")),latent);
    assert.deepEqual(fs.readFileSync(sourceFile),latent);
    assert.equal((result.task.params.engineContinuation as any).mechanism,"latent");
});
