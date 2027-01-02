import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { WorkflowExecutor } from "../workflows/executor.js";
import { mapVideoWorkflow, nativeVideoSize } from "./h3-video-size.js";
import { submitComfyPrompt } from "../comfyui/prompt-client.js";
import { requestedResolution } from "../workflows/recorded-resolution.js";
import type { WorkflowConfig } from "../contracts.js";

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
const name = "南风V17.json";
const read = (file: string) => JSON.parse(readFileSync(new URL("../../workflows/custom/" + file, import.meta.url), "utf8"));
const workflow = read(name) as Graph, config = read(name + ".config.json") as WorkflowConfig;
const detail = { name, config, workflow };
const snapshot = JSON.stringify(detail);

test("original NanFeng V17: requested tiers, authored MP curve, explicit overrides, and actual wire", async t => {
    const posted: Graph[] = [], queries: string[] = [];
    const catalog = Object.fromEntries(Object.values(workflow).map(n => [
        n.class_type, {input:{required:{}}, output:[]},
    ]));
    const runner = createServer(async (req,res) => {
        queries.push(req.method + " " + req.url);
        res.setHeader("content-type","application/json");
        if (req.url === "/object_info") return res.end(JSON.stringify(catalog));
        if (req.method === "POST" && req.url === "/prompt") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const body = JSON.parse(Buffer.concat(chunks).toString());
            posted.push(body.prompt);
            return res.end(JSON.stringify({prompt_id:"no-gpu-"+posted.length}));
        }
        res.statusCode=404; res.end("{}");
    });
    await new Promise<void>(resolve => runner.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>(resolve => runner.close(() => resolve())));
    const url = "http://127.0.0.1:" + (runner.address() as {port: number}).port;
    // Real executor preparation, workflow parameters and serializer; only the
    // unrelated task/media persistence is a fixture. No provider render/poll.
    const tasks = {
        create: (_kind: string, input: Record<string,unknown>) => ({id:"native-size-"+posted.length, input}),
        addEvent: () => {},
        update: () => ({ id: "native-size-"+posted.length }),
    };
    const executor = new WorkflowExecutor({localH3DirectConfig:()=>({ready:false})} as never,tasks as never,{} as never);
    const prepare = executor as unknown as {
        prepareRun: (...args: unknown[]) => Promise<{prepared:Graph;task:{input:Record<string,unknown>}}>
    };
    const cases = [
        {request:{resolution:"540P",aspect_ratio:"16:9"},mp:0.5,ar:"16:9 (Widescreen)",estimate:"960x544"},
        {request:{resolution:"540P",aspect_ratio:"9:16"},mp:0.5,ar:"9:16 (Portrait Widescreen)",estimate:"544x960"},
        {request:{resolution:"900P",aspect_ratio:"16:9",fields:{megapixels:0.4,aspect_ratio:"21:9 (Ultrawide)"}}, mp:1.5, ar:"16:9 (Widescreen)", estimate:"1664x928"},
        {request:{resolution:"900P",aspect_ratio:"9:16",fields:{megapixels:0.4,aspect_ratio:"21:9 (Ultrawide)"}}, mp:1.5, ar:"9:16 (Portrait Widescreen)", estimate:"928x1664"},
        {request:{size:"1600x896",fields:{megapixels:0.4}}, mp:1.5, ar:"16:9 (Widescreen)", estimate:"1664x928"},
        {request:{resolution:"1080P",aspect_ratio:"16:9",fields:{megapixels:0.4}}, mp:2, ar:"16:9 (Widescreen)", estimate:"1920x1088"},
        {request:{resolution:"1080P",aspect_ratio:"16:9",fields:{megapixels:0.4},overrides:{"nf_v17.百万像素":0.98}},mp:0.98,ar:"16:9 (Widescreen)",estimate:"1344x768"},
        {request:{size:"1600x896",params:{megapixels:0.98},fields:{megapixels:0.4}},mp:0.98,ar:"16:9 (Widescreen)",estimate:"1344x768"},
        {request:{size:"1344x768"},mp:0.98,ar:"16:9 (Widescreen)",estimate:"1344x768"},
        {request:{size:"864x480"},mp:0.4,ar:"16:9 (Widescreen)",estimate:"864x480"},
    ];
    for(const row of cases) {
        const request={...row.request,prompt:"fixture",seconds:8};
        const mapped=mapVideoWorkflow(detail,request);
        const prepared=await prepare.prepareRun(mapped.detail.workflow,mapped.detail.config,
            {...mapped.values,__requestedResolution:requestedResolution(request)},"fixture",url);
        const receipt=await submitComfyPrompt({workflow:prepared.prepared,comfyUrl:url,clientId:"fixture",signal:new AbortController().signal,attempts:1});
        assert.ok(receipt.prompt_id);
        const captured=posted.at(-1)!;
        assert.equal(captured.nf_v17.class_type,workflow.nf_v17.class_type);
        assert.equal(captured.nf_v17.inputs["百万像素"],row.mp,JSON.stringify(request));
        assert.equal(captured.nf_v17.inputs["画面比例"],row.ar);
        assert.deepEqual(captured.nf_output.inputs.images,["nf_v17",0]);
        assert.deepEqual(captured.nf_output.inputs.audio,["nf_v17",1]);
        for(const key of ["H3完整Sigma序列","手动西格玛","V81一采使用手动Sigma","LoRA1","LoRA1强度","全局修复","RTX目标宽度","RTX目标高度"])
            assert.equal(captured.nf_v17.inputs[key],workflow.nf_v17.inputs[key], key);
        const recorded=prepared.task.input.resolutionSnapshot as Record<string,unknown>;
        assert.equal(recorded.megapixels,row.mp);
        assert.equal(recorded.firstPassEstimate,row.estimate);
        assert.equal(recorded.aspectRatio,row.ar.split(" ")[0]);
        assert.equal(recorded.submittedSize,undefined);
        assert.equal(recorded.requestedTier,(row.request as Record<string,unknown>).resolution);
    }
    assert.equal(posted.length,cases.length);
    assert.ok(queries.includes("GET /object_info"));
    assert.equal(queries.filter(q=>q==="POST /prompt").length,cases.length);
    assert.equal(JSON.stringify(detail),snapshot);
});

test("derived native video capability advertises canonical request grid separately from estimated render",()=>{
    const cap = nativeVideoSize(detail)!;
    assert.equal(cap.mode,"native_h3_megapixels");
    assert.deepEqual(cap.geometry_field_ids,["megapixels","aspect_ratio"]);
    assert.equal(cap.tiers.length,10);
    assert.equal(cap.tiers.some(t=>t.tier==="240p"),false);
    assert.deepEqual(cap.tiers.find(t=>t.tier==="540p"&&t.aspect_ratio==="16:9"),
        {tier:"540p",aspect_ratio:"16:9",width:960,height:544,megapixels:0.5,estimated_width:960,estimated_height:544});
    assert.deepEqual(cap.tiers.find(t=>t.tier==="900p"&&t.aspect_ratio==="16:9"),
        {tier:"900p",aspect_ratio:"16:9",width:1600,height:896,megapixels:1.5,estimated_width:1664,estimated_height:928});
    assert.equal(nativeVideoSize({...detail,workflow:{x:{class_type:"NotH3",inputs:{width:512,height:512}}}}),undefined);
    assert.equal(nativeVideoSize({...detail,config:{...config,runTarget:"cloud"}}),undefined);
    const reduced={...config,fields:config.fields.map(f=>f.id==="aspect_ratio"?{...f,options:["16:9 (Widescreen)"]}:f)};
    assert.equal(nativeVideoSize({...detail,config:reduced})!.tiers.length,5);
    assert.equal(JSON.stringify(detail),snapshot);
});
