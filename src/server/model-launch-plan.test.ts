import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { modelHeader, modelLaunchPlan, resolveLaunchModels, telaQuantConflict, workflowLaunchModel } from "./model-launch-plan.js";
import { configuredCommand, localEngineApi } from "./local-engines.js";
import { createEngine } from "./engine.js";
import type { ProvisionNotify } from "../contracts.js";
import http from "node:http";

const profile={device:null,vram:"auto" as const,idleUnload:null};
const makeHeader=async(file:string,header:Record<string,unknown>,size?:number)=>{
    await fs.mkdir(path.dirname(file),{recursive:true});const bytes=Buffer.from(JSON.stringify(header));const len=Buffer.alloc(8);len.writeBigUInt64LE(BigInt(bytes.length));
    await fs.writeFile(file,Buffer.concat([len,bytes]));if(size)await fs.truncate(file,size);
};
const cleanupDir=async(dir:string)=>{
    for(let i=0;i<12;i++){try{await fs.rm(dir,{recursive:true,force:true});return;}catch{await new Promise(r=>setTimeout(r,50));}}
    // Windows can keep a node:sqlite WAL handle briefly after engine.close(); assertions are already recorded.
};
test("actual workflow checkpoint, explicit override and default; no prompt or adapter name guess",()=>{
    const graph={a:{class_type:"UNETLoader",inputs:{unet_name:"H3/base.safetensors"}},b:{class_type:"LoraLoader",inputs:{lora_name:"other.safetensors"}},c:{class_type:"MiniMaxH3MemoryEfficientSageAttentionPatch",inputs:{}},d:{class_type:"CLIPTextEncode",inputs:{text:"do not use fake.safetensors"}}};
    const field={id:"f",node:"a",input:"unet_name",name:"model",type:"dropdown" as const,options:["H3/base.safetensors","H3/new.safetensors"]};
    assert.deepEqual(workflowLaunchModel(graph,[field],{f:"H3/new.safetensors"}),{checkpoints:["H3/new.safetensors"],dedicatedAttention:true,loader:"UNETLoader"});
    assert.equal(workflowLaunchModel(graph,[field],{f:"invalid"})?.checkpoints[0],"H3/base.safetensors");
    assert.equal(workflowLaunchModel({d:graph.d},[],{}),undefined);
});
test("read header and sparse file size; conservative native startup profile preserves overrides",async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"model-plan-"));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const file=path.join(root,"models","diffusion_models","H3","large.safetensors");await makeHeader(file,{"x.weight":{dtype:"F8_E4M3",shape:[3],data_offsets:[0,3]}},21*1024**3);
    const env={COMFYUI2API_LAUNCH_COMFYUI_ROOT:root,COMFYUI2API_LAUNCH_COMFYUI_EXE:process.execPath,COMFYUI2API_LAUNCH_COMFYUI_ARGS:JSON.stringify(["--preview-method","auto","--use-pytorch-cross-attention"])};
    const request={checkpoints:["H3/large.safetensors"],dedicatedAttention:true};
    const e=await resolveLaunchModels("comfyui",request,env);assert.equal(e.length,1);
    const plan=modelLaunchPlan("comfyui",request,e,32)!;assert.equal(plan.vram,"low");assert.equal(plan.quantization,"fp8");
    const args=configuredCommand("comfyui",profile,8188,env,plan).args;
    assert.ok(args.includes("--lowvram"));assert.ok(args.includes("--reserve-vram"));assert.ok(args.includes("--use-pytorch-cross-attention"));assert.ok(!args.includes("--use-sage-attention"));
    const manual=configuredCommand("comfyui",{...profile,vram:"high",reserveVramGb:3},8188,env,plan).args;assert.ok(manual.includes("--highvram"));assert.ok(!manual.includes("--lowvram"));assert.equal(manual[manual.indexOf("--reserve-vram")+1],"3");
    const unknown=modelLaunchPlan("comfyui",request,[],32)!;assert.equal(unknown.evidence,"unknown");assert.equal(unknown.vram,undefined);
    assert.equal(modelLaunchPlan("comfyui",request,e,undefined)?.vram,undefined);
});
test("proven Tela incompatible hybrid model rejects before either engine starts or hooks execute",async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"tela-quant-"));t.after(()=>cleanupDir(root));
    const model="Cobijada_H3_Hybrid_int8_convrot.safetensors",file=path.join(root,"models","diffusion_models","H3",model);
    const stem="model.diffusion_model.blocks.0.attn.qkv_proj";
    await makeHeader(file,{[stem+".weight"]:{dtype:"I8"}, "model.diffusion_model.blocks.1.attn.qkv_proj.comfy_quant":{dtype:"U8"}});
    assert.equal(telaQuantConflict((await modelHeader(file))!),true);
    const reserved=http.createServer((_req,res)=>res.end("{}"));await new Promise<void>(r=>reserved.listen(0,"127.0.0.1",r));
    const url="http://127.0.0.1:"+(reserved.address() as {port:number}).port;await new Promise<void>(r=>reserved.close(()=>r()));
    const engine=createEngine({dirs:{dataDir:path.join(root,"data")},tela:{url}});t.after(()=>engine.close());
    const previous=engine.tasks.create("prior","tela:video",{}, {checkpoint:model});
    engine.tasks.update(previous.id,{status:"failed",error:file+": missing "+stem+".comfy_quant"});
    const env={COMFYUI2API_LAUNCH_TELA_ARGS:JSON.stringify(["--models",path.join(root,"models")]),COMFYUI2API_LAUNCH_TELA_EXE:process.execPath};
    const api=localEngineApi(engine,env);const events:string[]=[];
    const notify:ProvisionNotify=Object.assign((name:string)=>events.push(name),{launchModel:{checkpoints:[model]}});
    await assert.rejects(api.prepareGeneration("tela",url,true,true,new AbortController().signal,notify),/量化格式不兼容/);
    assert.deepEqual(events,["engine_model_incompatible"]);
    const refused = engine.tasks.create("local-refused","tela:video",{}, {checkpoint:model});
    engine.tasks.update(refused.id,{status:"failed",error:"Tela 已证实当前模型的 qkv 量化格式不兼容"});
    await assert.rejects(api.prepareGeneration("tela",url,true,true,new AbortController().signal,notify),/量化格式不兼容/);
    assert.deepEqual(events,["engine_model_incompatible","engine_model_incompatible"]);
    const e=await resolveLaunchModels("tela",notify.launchModel,env);const plan=modelLaunchPlan("tela",notify.launchModel,e)!;
    assert.equal(configuredCommand("tela",profile,8765,env,plan).args.includes(model),true);
    const override={...env,COMFYUI2API_LAUNCH_TELA_ARGS:JSON.stringify(["--models",path.join(root,"models"),"--checkpoint","explicit.safetensors"])};
    assert.ok(!configuredCommand("tela",profile,8765,override,plan).args.includes(model));
});

test("hard-linked duplicate model paths resolve as one installed checkpoint and reach the Tela quant guard",async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"tela-hardlink-"));t.after(()=>cleanupDir(root));
    const model="Cobijada_dup.safetensors",nested=path.join(root,"models","diffusion_models","H3",model),flat=path.join(root,"models","diffusion_models",model);
    const stem="model.diffusion_model.blocks.0.attn.qkv_proj";
    await makeHeader(nested,{[stem+".weight_scale"]:{dtype:"F32",shape:[1],data_offsets:[0,4]}});
    await fs.link(nested,flat);
    const env={COMFYUI2API_LAUNCH_TELA_ARGS:JSON.stringify(["--models",path.join(root,"models")]),COMFYUI2API_LAUNCH_TELA_EXE:process.execPath};
    const evidence=await resolveLaunchModels("tela",{checkpoints:[model]},env);
    assert.equal(evidence.length,1);
    assert.equal(telaQuantConflict(evidence[0]),true);
    const reserved=http.createServer((_req,res)=>res.end("{}"));await new Promise<void>(r=>reserved.listen(0,"127.0.0.1",r));
    const url="http://127.0.0.1:"+(reserved.address() as {port:number}).port;await new Promise<void>(r=>reserved.close(()=>r()));
    const engine=createEngine({dirs:{dataDir:path.join(root,"data")},tela:{url}});t.after(()=>engine.close());
    const prior=engine.tasks.create("prior","tela:video",{}, {checkpoint:model});
    engine.tasks.update(prior.id,{status:"failed",error:evidence[0].file+": missing "+stem+".comfy_quant"});
    const api=localEngineApi(engine,env);
    const notify:ProvisionNotify=Object.assign(()=>{},{launchModel:{checkpoints:[model]}});
    await assert.rejects(api.prepareGeneration("tela",url,true,true,new AbortController().signal,notify),/量化格式不兼容/);
});

test("cold on-demand ComfyUI actually receives resolved weight-based flags; running instance stays in place", {skip:process.platform==="win32"},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"model-launch-process-"));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const checkpoint="large.safetensors";
    await makeHeader(path.join(root,"models","diffusion_models",checkpoint),{"x.weight":{dtype:"F8_E4M3"}},21*1024**3);
    // A fake local NVIDIA observation and engine, not real GPU or model loading.
    const probe=path.join(root,"nvidia-smi");await fs.writeFile(probe,"#!/bin/sh\nprintf '0, 32768\\n'\n",{mode:0o700});
    const argsFile=path.join(root,"args.json");const main=path.join(root,"main.py");
    await fs.writeFile(main,`const http=require("node:http"),fs=require("node:fs");const args=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(argsFile)},JSON.stringify(args));http.createServer((q,r)=>r.end(JSON.stringify(q.url==="/queue"?{queue_running:[],queue_pending:[]}:{system:{argv:args},devices:[]}))).listen(Number(args[args.indexOf("--port")+1]),"127.0.0.1");`);
    const reserved=http.createServer();await new Promise<void>(r=>reserved.listen(0,"127.0.0.1",r));const port=(reserved.address() as {port:number}).port;await new Promise<void>(r=>reserved.close(()=>r()));
    const url="http://127.0.0.1:"+port;
    const engine=createEngine({dirs:{dataDir:path.join(root,"data")},comfyUrl:url});
    const env={...process.env,PATH:root+path.delimiter+process.env.PATH,COMFYUI2API_LAUNCH_COMFYUI_ROOT:root,COMFYUI2API_LAUNCH_COMFYUI_EXE:process.execPath,COMFYUI2API_LAUNCH_TIMEOUT_MS:"8000"};
    const api=localEngineApi(engine,env);let pid:number|undefined;
    t.after(()=>{if(pid)try{process.kill(pid)}catch{/* exited */}engine.close();});
    const events:Array<{name:string;detail?:Record<string,unknown>}>=[];
    const notify:ProvisionNotify=Object.assign((name:string,detail?:Record<string,unknown>)=>{events.push({name,detail});if(name==="engine_spawned"&&typeof detail?.pid==="number")pid=detail.pid;},{launchModel:{checkpoints:[checkpoint]}});
    const release=await api.prepareGeneration("comfyui",url,true,true,new AbortController().signal,notify);
    const argv=JSON.parse(await fs.readFile(argsFile,"utf8"));assert.ok(argv.includes("--lowvram"));assert.equal(argv[argv.indexOf("--reserve-vram")+1],"2");
    assert.ok(events.some(e=>e.name==="engine_spawned"&&(e.detail?.launchPlan as any)?.actualVram==="low"));
    const second=await api.prepareGeneration("comfyui",url,true,true,new AbortController().signal,notify);assert.equal(events.filter(e=>e.name==="engine_spawned").length,1);
    second();release();
});
