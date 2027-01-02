import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowField } from "../contracts.js";
import { historicalResolution, requestedResolution, workflowResolution } from "./recorded-resolution.js";
const fields:WorkflowField[]=["width","height"].map(k=>({id:k,node:"1",input:k,name:k,type:"number",role:k} as WorkflowField));
test("separate requested tier/size from submitted literal pixels and ratio",()=>{
    const request=requestedResolution({resolution:"1080p",size:"1920x1080",aspect_ratio:"16:9 (Widescreen)"});
    assert.deepEqual(workflowResolution(fields,{"1":{inputs:{width:864,height:480}}},request), {
        requestedTier:"1080P",requestedSize:"1920x1080",aspectRatio:"16:9",submittedSize:"864x480"});
    for(const p of [240,480,540,720,900,1080])assert.equal(requestedResolution({size:p+"p"}).requestedTier,p+"P");
    assert.deepEqual(workflowResolution(fields,{"1":{inputs:{width:["2",0],height:480}}},{submittedSize:"8192x8192"}),{});
    assert.deepEqual(workflowResolution(fields.map(f=>({...f,node:"1,2"})),{"1":{inputs:{width:100,height:80}},"2":{inputs:{width:60,height:80}}},{}),{});
});
test("native H3 snapshot needs both recorded ratio and MP; distinguishes first-pass estimate",()=>{
    const h3=(data:object)=>({"1":{class_type:"NanFengH3MultiReferenceGeneratorV15",inputs:data}});
    assert.deepEqual(workflowResolution([],h3({"画面比例":"16:9 (Widescreen)","百万像素":0.4}),{}),
        {megapixels:0.4,firstPassEstimate:"864x480",aspectRatio:"16:9"});
    assert.deepEqual(workflowResolution([],h3({"画面比例":"16:9"}),{}),{aspectRatio:"16:9"});
    assert.deepEqual(workflowResolution([],h3({"画面比例":"原图比例","百万像素":0.4}),{}),{megapixels:0.4});
});
test("legacy dimensions from recorded facts only; never invent a tier from aspect or opaque fields",()=>{
    assert.deepEqual(historicalResolution({fields:{f_123:1,aspect_ratio:"16:9 (Widescreen)"}}),{aspectRatio:"16:9"});
    assert.deepEqual(historicalResolution({generationSettings:{resolution:"900P"},actualSubmission:{width:1600,height:896}}),{requestedTier:"900P",submittedSize:"1600x896"});
    assert.deepEqual(historicalResolution({resolutionSnapshot:{aspectRatio:"16:9",secret:"hidden",requestedSize:"bogus"}}),{aspectRatio:"16:9"});
});

test("the executor persists the request alongside the real prepared graph after custom overrides",async()=>{
    const { WorkflowExecutor } = await import("./executor.js");
    const { fieldValuesForDetailed } = await import("../server/openai-mapping.js");
    const typedFields=fields.map(f=>({...f,id:"opaque_"+f.id}));
    const input={resolution:"1080P",size:"1920x1080",overrides:{"1.width":864,"1.height":480}};
    const config={title:"分辨率验收",fields:typedFields} as import("../contracts.js").WorkflowConfig;
    const values=fieldValuesForDetailed(config,input).values;
    const e=new WorkflowExecutor({localH3DirectConfig:()=>({ready:false})} as never,{
        create: (_kind:string,input:Record<string,unknown>)=>({id:"t-resolution",input}),
        addEvent:()=>{}
    } as never,{} as never);
    const prepared=await (e as unknown as {prepareRun:(...a:unknown[])=>Promise<{task:{input:Record<string,unknown>},prepared:Record<string,{inputs:Record<string,unknown>}>}>})
        .prepareRun({"1":{class_type:"EmptyLatentImage",inputs:{width:512,height:512}},"2":{class_type:"SaveImage",inputs:{images:["1",0]}}},
                    config,{...values,__requestedResolution:requestedResolution(input)},"test","http://localhost:8188");
    assert.deepEqual(prepared.prepared["1"].inputs,{width:864,height:480});
    assert.deepEqual(prepared.task.input.resolutionSnapshot,{requestedTier:"1080P",requestedSize:"1920x1080",submittedSize:"864x480"});
    assert.ok(!JSON.stringify(prepared.prepared).includes("__requestedResolution"));
});
