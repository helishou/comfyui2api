import test from "node:test";
import assert from "node:assert/strict";
import { previewTelaPreset, withTelaPresetDefaults, listTelaPresets, saveTelaPreset, isH3VideoWorkflow } from "../workflows/tela-preset.js";
import { telaH3Input } from "../runtime/tela-h3.js";
import type { WorkflowField } from "../contracts.js";

const node = (class_type: string,inputs: Record<string,unknown>={}) => ({class_type, inputs});
const g = () => ({
    on: node("NanFengH3MultiReferenceGeneratorV15",{"首尾帧":true,"图生视频":false,"文生视频":false,"启用LoRA":true,
        LoRA1:"motion.safetensors",LoRA1启用:true,LoRA1强度:0.75, "时长秒":8,"模型":"active.safetensors",
        "采样器":"er_sde","调度器":"simple","采样步数":8,"V81一采使用手动Sigma":true,"H3完整Sigma序列":"1, 0.8, 0.4, 0"}),
    off: node("NanFengH3MultiReferenceGeneratorV15",{"首尾帧":false,"图生视频":true,"时长秒":3,"模型":"inactive.safetensors","采样器":"euler","调度器":"simple"}),
    flag: node("PrimitiveBoolean",{value:true}),
    sw: node("ComfySwitchNode",{switch:["flag",0],on_true:["on",0],on_false:["off",0]}),
    out:node("SaveVideo",{video:["sw",0]}),
});
const convert = (workflow: ReturnType<typeof g>|Record<string,ReturnType<typeof node>>, fields:WorkflowField[]=[]) =>
    previewTelaPreset({name:"source.json", workflow, config:{title:"",backend:"",operation:"",description:"",fields}},workflow);
const img=(s:string) => "data:image/png;base64,"+Buffer.from(s).toString("base64");
test("saved output switch controls checkpoint, frame slots, LoRA, sampler, duration and exact sigma sequence together",()=>{
    const graph=g(), p=convert(graph).preset;
    assert.deepEqual(p.frameSlots,["first_frame","last_frame"]);assert.deepEqual(p.sourceCheckpoints,["active.safetensors"]);
    assert.deepEqual(p.loras,[{file:"motion.safetensors",strength:0.75}]);
    assert.equal(p.defaults.knots,"1,0.8,0.4,0");assert.equal(p.defaults.steps,undefined);assert.equal(p.defaults.sampler,"er_sde");assert.equal(p.defaults.seconds,8);
    const f={id:"choice",name:"Use opening mode",node:"flag",input:"value",type:"boolean",default:false} satisfies WorkflowField;
    const alternate=convert(graph,[f]);assert.deepEqual(alternate.preset.sourceCheckpoints,["inactive.safetensors"]);assert.deepEqual(alternate.preset.frameSlots,["first_frame"]);
    assert.deepEqual(alternate.preset.loras,[]);assert.equal(alternate.preset.defaults.sampler,"euler");assert.equal(alternate.preset.defaults.seconds,3);assert.match(alternate.warnings.join(" "),/调度器/);
    graph.flag.class_type="UnknownDynamic";assert.throws(()=>convert(graph),/开关无法/);
    graph.flag=node("PrimitiveBoolean",{value:false});graph.off=node("SaveImage");assert.equal(isH3VideoWorkflow(graph),false);
});
test("expanded conditioning, manual SIGMAS and selected sampler are read from actual consumer pins",()=>{
    const graph={image:node("LoadImage",{image:"private.png"}),condition:node("MiniMaxH3ImageToVideo",{first_frame:["image",0],last_frame:["image",0]}),
        algorithm:node("KSamplerSelect",{sampler_name:"euler"}),knots:node("ManualSigmas",{sigmas:"1, .5,0"}),
        render:node("SamplerCustomAdvanced",{sampler:["algorithm",0],sigmas:["knots",0],latent_image:["condition",1]}),
        out:node("SaveVideo",{video:["render",0]})};
    let result=convert(graph);assert.deepEqual(result.preset.frameSlots,["first_frame","last_frame"]);assert.equal(result.preset.defaults.sampler,"euler");assert.equal(result.preset.defaults.knots,"1,0.5,0");assert.doesNotMatch(JSON.stringify(result),/private\.png/);
    graph.algorithm.inputs.sampler_name="unknown";graph.knots.inputs.sigmas="1,.7,.7,0";
    result=convert(graph);assert.equal(result.preset.defaults.sampler,undefined);assert.equal(result.preset.defaults.knots,undefined);assert.match(result.warnings.join(" "),/未能静态验证/);
});
test("named and ordered inputs assign pins exactly once, retain independent refs and reject incomplete mixed input",()=>{
    const p=convert(g()).preset, slots=p.frameSlots!, first=img("FIRST"),last=img("LAST"),extra=img("REF"), b={prompt:"x"};
    const run=(x:Record<string,unknown>)=>telaH3Input(withTelaPresetDefaults({...b,...x},p.defaults),[],slots);
    const result=run({images:[first,last]});assert.equal(result["first-frame"],first);assert.equal(result["last-frame"],last);assert.equal(result.refs,undefined);
    assert.equal(result.knots,"1,0.8,0.4,0");assert.equal(result.steps,undefined);assert.equal(result.sampler,"er_sde");
    const named=run({first_frame:first,last_frame:last,images:[extra],steps:12});assert.deepEqual(named.refs,[{data:extra}]);assert.equal(named.knots,undefined);assert.equal(named.steps,12);
    assert.throws(()=>run({images:[first]}),/first_frame/);assert.throws(()=>run({first_frame:first,images:[last]}),/last_frame/);
    const multipart=telaH3Input(b,[{field:"images",sourceField:"last_frame",mimeType:"image/png",data:Buffer.from("LAST")},{field:"images",sourceField:"first_frame",mimeType:"image/png",data:Buffer.from("FIRST")}],slots);
    assert.equal(multipart["first-frame"],first);assert.equal(multipart["last-frame"],last);assert.equal(multipart.refs,undefined);
    assert.throws(()=>run({first_frame:first,last_frame:last,knots:"1,0.4,0",steps:6}),/只能指定一项/);
});
test("persist and replace keyframe contract without changing model id",()=>{
    const values=new Map<string,unknown>(),settings={get:(k:string)=>values.get(k),set:(k:string,v:unknown)=>values.set(k,v)} as Parameters<typeof listTelaPresets>[0];
    const p=convert(g()).preset;saveTelaPreset(settings,p,[]);const [stored]=listTelaPresets(settings);
    assert.deepEqual(stored.frameSlots,p.frameSlots);assert.deepEqual(stored.defaults,p.defaults);
    const changed=saveTelaPreset(settings,{...p,frameSlots:["first_frame"]},[stored]);assert.equal(changed.id,stored.id);assert.deepEqual(listTelaPresets(settings)[0].frameSlots,["first_frame"]);
});
test("reference sizing inherits active graph, projects only ordinary images after anchor binding, and respects explicit sizes",()=>{
    const workflow=g(); Object.assign(workflow.on.inputs,{"参考图尺寸":"max"});
    Object.assign(workflow.off.inputs,{"参考图尺寸":"match"});
    const preset=convert(workflow).preset;
    assert.equal(preset.defaults.ref_image_size,"max");
    const first=img("first"), last=img("last"), ref=img("ref"), video="data:video/mp4;base64,AA==";
    const run=(body:Record<string,unknown>)=>telaH3Input(withTelaPresetDefaults({prompt:"fixture",...body},preset.defaults),[],preset.frameSlots);
    const anchors=run({images:[first,last]});
    assert.equal(anchors["first-frame"],first);assert.equal(anchors["last-frame"],last);assert.equal(anchors.refs,undefined);
    const actual=run({first_frame:first,last_frame:last,refs:[ref,{data:ref,size:"match",window:"w0"},video]});
    assert.deepEqual(actual.refs,[{data:ref,size:"max"},{data:ref,size:"match",window:"w0"}]);
    assert.deepEqual(actual.videos,[{data:video}]);
    assert.equal(actual["first-frame"],first);
    assert.deepEqual(run({first_frame:first,last_frame:last,refs:[ref],ref_image_size:"match"}).refs,[{data:ref,size:"match"}]);
    assert.deepEqual(run({first_frame:first,last_frame:last,refs:[ref],ref_image_size:null}).refs,[{data:ref}]);
    assert.throws(()=>run({first_frame:first,last_frame:last,ref_image_size:"invalid"}),/ref_image_size/);
    workflow.flag.inputs.value=false;
    assert.equal(convert(workflow).preset.defaults.ref_image_size,"match");
});
