import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildExpandedNanFengV10Workflow, submitComfyPrompt } from "../comfyui/bridge.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { mapVideoWorkflow } from "./h3-video-size.js";
import { createModel } from "../models/registry.js";
import { estimateH3Dimensions } from "../vendor/h3/runtime-params.js";
import { buildParams, injectParams } from "../workflows/executor.js";
import type { WorkflowConfig } from "../contracts.js";

const expected = [[240,416,256],[480,864,480],[540,960,544],[720,1280,736],[900,1600,896],[1080,1920,1088]];
type Graph = Record<string,{class_type:string;inputs:Record<string,any>}>;
const load = (p:string) => JSON.parse(readFileSync(new URL("./testdata/h3-native-legacy/"+p,import.meta.url),"utf8"));
const config = (fields:WorkflowConfig["fields"]=[]) => ({title:"H3",operation:"video-generation",description:"",backend:"comfyui",fields});
const props = { prompt:"fixture", mode:"ref2va", loraSlots:[], megapixels:0.4, duration:5,
    keepModelCache:false, nativeLoaderCacheSupported:true, latentUpscaleEnabled:false, rtxEnabled:false };
const expanded = () => buildExpandedNanFengV10Workflow({prompt:"fixture",references:["test.png"]},props,async s=>s,"http://unused",new AbortController().signal);

test("all four historical native H3 presets map tier and aspect to base MP without changing optional upscale or authored defaults",()=>{
    for (const variant of ["t2va","i2va","fl2va","ref2va"]) {
        const name="h3-local-"+variant+".json",detail={name,config:load(name+".config.json"),workflow:load(name)};
        const before=JSON.stringify(detail);
        for (const [tier,w,h] of expected) for (const portrait of [false,true]) {
            const {values,detail:d}=mapVideoWorkflow(detail,{resolution:tier+"P",aspect_ratio:portrait?"9:16":"16:9"});
            const posted=injectParams(d.workflow,buildParams(d.config.fields,values,d.workflow)) as Graph;
            const input=posted.nf_v15.inputs;
            const dims=estimateH3Dimensions({aspectRatio:input["画面比例"],megapixels:input["百万像素"]})!;
            assert.deepEqual([dims.width,dims.height],portrait?[h,w]:[w,h]);
            for (const key of ["H3潜空间目标百万像素","二采百万像素","RTX目标宽度","RTX目标高度","参考图最长边"])
                assert.equal(input[key],detail.workflow.nf_v15.inputs[key]);
        }
        const custom=mapVideoWorkflow(detail,{resolution:"1080P",fields:{megapixels:0.4}});
        assert.equal(custom.values.megapixels,0.4);
        assert.equal(JSON.stringify(detail),before);
    }
});

test("public /v1/videos through executor to V17-only /prompt: first-pass dimensions actually feed the sampler, decoder and output",async t=>{
    const graph=await expanded();
    assert.equal(graph.nf_ref_condition.inputs.width,864);
    const posted:Graph[]=[];
    const catalog=Object.fromEntries(Object.values(graph).map(n=>[
        /^(NanFeng|MiniMaxH3).*V15/.test(n.class_type)?n.class_type.replace("V15","V17"):n.class_type,{input:{required:{}},output:[]},
    ]));
    const gpu=createServer(async (req,res)=>{
        res.setHeader("content-type","application/json");
        if(req.url==="/object_info")return res.end(JSON.stringify(catalog));
        if(req.url==="/prompt"){
            const chunks=[]; for await (const chunk of req) chunks.push(chunk);
            posted.push(JSON.parse(Buffer.concat(chunks).toString()).prompt);
            return res.end(JSON.stringify({prompt_id:"fixture-"+posted.length}));
        }
        res.statusCode=404;res.end("{}");
    });
    await new Promise<void>(resolve=>gpu.listen(0,"127.0.0.1",resolve));
    const url="http://127.0.0.1:"+(gpu.address() as {port:number}).port;
    const root=mkdtempSync(join(tmpdir(),"h3-size-"));
    const engine=createEngine({dirs:{dataDir:root,mediaDir:join(root,"media")}});
    const gateway=createEngineServer(engine);
    await new Promise<void>(resolve=>gateway.listen(0,"127.0.0.1",resolve));
    const entry="http://127.0.0.1:"+(gateway.address() as {port:number}).port;
    t.after(async()=>{await Promise.all([gateway,gpu].map(s=>new Promise<void>(r=>s.close(()=>r()))));engine.close();rmSync(root,{force:true,recursive:true});});
    const {name}=await engine.workflows.upload("expanded-size.json",graph);
    await engine.workflows.saveConfig(name,config());
    createModel(engine,{name:"expanded-size",workflows:[name]});
    // Exercise normal preparation and the real wire serializer but stop at a loopback
    // runner receipt; there is nothing to render, charge or poll in a contract test.
    t.mock.method(engine.executor,"runBackground",async (g:Graph,c:WorkflowConfig,v:Record<string,unknown>,clientId:string)=>{
        const run=await (engine.executor as unknown as {prepareRun:(...a:unknown[])=>Promise<{prepared:Graph}>}).prepareRun(g,c,v,clientId,url);
        await submitComfyPrompt({workflow:run.prepared,comfyUrl:url,clientId,signal:new AbortController().signal,attempts:1});
        return {taskId:"test-"+posted.length};
    });
    for(const [tier,w,h] of expected) for(const portrait of [false,true]){
        const response=await fetch(entry+"/v1/videos",{method:"POST",headers:{"content-type":"application/json"},
            body:JSON.stringify({model:"expanded-size",resolution:tier+"P",size:portrait?"9:16":"16:9"})});
        assert.equal(response.status,202,await response.text());
        const p=posted.at(-1)!;
        assert.equal(p.nf_start.class_type,"NanFengH3ReleaseAtStartV17");
        assert.deepEqual([p.nf_ref_condition.inputs.width,p.nf_ref_condition.inputs.height],portrait?[h,w]:[w,h]);
        const latent=p.nf_sample.inputs.latent_image;
        assert.deepEqual(p[latent[0]].inputs.latent,["nf_ref_condition",1]);
        assert.deepEqual(p.nf_image_decode.inputs.samples,["nf_sample",0]);
        assert.deepEqual(p.nf_output.inputs.images,["nf_post",0]);
        assert.ok(Object.values(p.nf_post.inputs).some(v=>Array.isArray(v)&&v[0]==="nf_image_decode"));
    }
    assert.equal(posted.length,12);
});

test("explicit pixels/field overrides survive, ratio-only calls keep MP, and non-H3 or image-driven sizing is not rewritten",async()=>{
    const graph=await expanded();
    const detail={name:"expanded",config:config(),workflow:graph};
    const pixel=mapVideoWorkflow(detail,{resolution:"480P",size:"1600x896"});
    const prepared=injectParams(graph,buildParams(pixel.detail.config.fields,pixel.values,graph)) as Graph;
    assert.deepEqual([prepared.nf_ref_condition.inputs.width,prepared.nf_ref_condition.inputs.height],[1600,896]);
    const original=structuredClone(graph); original.nf_ref_condition.inputs.width=["size",0];original.nf_ref_condition.inputs.height=["size",1];
    assert.equal(mapVideoWorkflow({...detail,workflow:original},{resolution:"1080P"}).detail.workflow,original);
    assert.equal(mapVideoWorkflow({...detail,workflow:{x:{class_type:"Unrelated",inputs:{width:512,height:512}}}},{resolution:"1080P"}).detail.config.fields.length,0);
    const nativeName="h3-local-ref2va.json",n={name:nativeName,config:load(nativeName+".config.json"),workflow:load(nativeName)};
    assert.equal(mapVideoWorkflow(n,{aspect_ratio:"9:16"}).values.megapixels,undefined);
});

test("an optional second pass inherits orientation and retains its own MP budget; explicit RTX output dimensions survive", async () => {
    const g = await buildExpandedNanFengV10Workflow({prompt:"test",references:["test.png"]},
        {...props,latentUpscaleEnabled:true,latentUpscaleMegapixels:2,rtxEnabled:true,rtxResizeMode:"目标尺寸",rtxWidth:2560,rtxHeight:1440},
        async f=>f,"http://unused",new AbortController().signal);
    const detail = {name:"two-pass",config:config(),workflow:g};
    const mapped = mapVideoWorkflow(detail,{resolution:"900P",aspect_ratio:"9:16"});
    const p=injectParams(g,buildParams(mapped.detail.config.fields,mapped.values,g)) as Graph;
    assert.deepEqual([p.nf_ref_condition.inputs.width,p.nf_ref_condition.inputs.height],[896,1600]);
    assert.equal(p.nf_latent_upscale.inputs.aspect_ratio,"9:16 (Portrait Widescreen)");
    assert.equal(p.nf_latent_upscale.inputs.target_megapixels,2);
    assert.deepEqual(p.nf_latent_upscale.inputs.latent,["nf_sample_first",1]);
    assert.deepEqual(p.nf_image_decode.inputs.samples,["nf_sample_second",0]);
    assert.deepEqual(p.nf_rtx.inputs.images,["nf_image_decode",0]);
    assert.deepEqual([p.nf_rtx.inputs.width,p.nf_rtx.inputs.height],[2560,1440]);
    assert.ok(Object.values(p.nf_post.inputs).some(v=>Array.isArray(v)&&v[0]==="nf_rtx"));
});
