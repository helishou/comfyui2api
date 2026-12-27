import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { createModel, updateModel } from "../models/registry.js";
import { telaPresetId } from "../workflows/tela-preset.js";
import { listRuns } from "../storage/runs.js";

async function listen(server: http.Server) {
    server.listen(0, "127.0.0.2");
    await once(server, "listening");
    return "http://127.0.0.2:" + (server.address() as {port: number}).port;
}
async function stop(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}
const video = fs.readFileSync(new URL("../../assets/mock/video.mp4", import.meta.url));
const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7koAAAAASUVORK5CYII=";
const source = "custom/武戏.json";
const presetId = telaPresetId(source);
const comfyName = "custom/文戏.json";
const savedAt = "2026-01-01T00:00:00.000Z";

test("video submission chooses one actual Omni route, persists it before execution, and reuses the exact receipt", async t => {
    // This fixture uses a Linux/Windows loopback alias on the same host, not
    // actual engine processes. Only use direct local HTTP for this test.
    const originalProxy = process.env.NO_PROXY;
    const originalLowerProxy = process.env.no_proxy;
    process.env.NO_PROXY = [originalProxy, "127.0.0.2"].filter(Boolean).join(",");
    process.env.no_proxy = [originalLowerProxy, "127.0.0.2"].filter(Boolean).join(",");
    t.after(() => {
        if (originalProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = originalProxy;
        if (originalLowerProxy === undefined) delete process.env.no_proxy; else process.env.no_proxy = originalLowerProxy;
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "omni-execution-"));
    const telaPosts: Record<string, unknown>[] = [], comfyPosts: Record<string, unknown>[] = [];
    let llmRequests = 0, llmChoice = comfyName, llmConfidence = "high", telaFail = false;
    let offered = "";
    const tela = http.createServer(async (req,res) => {
        const json = (value: unknown, status = 200) => res.writeHead(status, {"content-type":"application/json"}).end(JSON.stringify(value));
        if (req.url === "/health") return json({ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        if (req.url === "/v1/models") return json({data:[{id:"model.safetensors",capabilities:{video:true}}]});
        if (req.method === "POST" && req.url === "/v1/videos") {
            let body = ""; for await (const chunk of req) body += chunk;
            telaPosts.push(JSON.parse(body));
            return json({id:"native-"+telaPosts.length},202);
        }
        if (req.url?.endsWith("/content")) return res.writeHead(200,{"content-type":"video/mp4"}).end(video);
        return json({status:telaFail ? "failed" : "completed", model:"observed-fixture.safetensors",
            ...(telaFail ? {error:{message:"fixture native failure"}} : {})});
    });
    const comfy = http.createServer(async (req,res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const json = (value: unknown) => res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify(value));
        if (url.pathname === "/prompt" && req.method === "POST") {
            let body = ""; for await (const chunk of req) body += chunk;
            comfyPosts.push(JSON.parse(body));
            return json({prompt_id:"comfy-"+comfyPosts.length});
        }
        if (url.pathname.startsWith("/history/")) {
            const id = url.pathname.slice(9);
            return json({[id]:{status:{status_str:"success",completed:true},outputs:Object.fromEntries(["2","nf_output"].map(k=>[k,{videos:[{filename:"fixture.mp4",type:"output"}]}]))}});
        }
        if (url.pathname === "/view") return res.writeHead(200,{"content-type":"video/mp4"}).end(video);
        if (url.pathname === "/object_info/NanFengH3ReleaseAtStartV15") return json({NanFengH3ReleaseAtStartV15:{input:{required:{}}}});
        if (url.pathname === "/queue") return json({queue_running:[],queue_pending:[]});
        if (url.pathname === "/system_stats") return json({system:{},devices:[]});
        if (url.pathname === "/upload/image") { req.resume(); return json({name:"ref.png",subfolder:"",type:"input"}); }
        return json({});
    });
    const llm = http.createServer(async (req,res) => {
        const json = (value: unknown) => res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify(value));
        if (req.url?.endsWith("/models")) return json({object:"list",data:[{id:"fixture-llm"}]});
        let body = ""; for await (const chunk of req) body += chunk;
        offered = JSON.parse(body).messages.map((m: {content:string}) => m.content).join("\n");
        llmRequests++;
        return json({choices:[{message:{content:JSON.stringify({workflow:llmChoice,matchedTriggers:["争议"],confidence:llmConfidence,reason:"fixture choice"})}}]});
    });
    const [telaUrl,comfyUrl,llmUrl] = await Promise.all([listen(tela),listen(comfy),listen(llm)]);
    const options = { dirs:{dataDir:root}, databaseFile:path.join(root,"route.sqlite"),
        comfyUrl, tela:{url:telaUrl,key:"fixture-provider"} };
    let engine = createEngine(options);
    let server = createEngineServer(engine,{token:"fixture"});
    let base = await listen(server);
    const api = async (route:string, data?:Record<string,unknown>, headers:Record<string,string>={}) =>
        fetch(base+route,{method:data?"POST":"GET",headers:{authorization:"Bearer fixture","content-type":"application/json", ...headers},
            ...(data?{body:JSON.stringify(data)}:{})});
    const json = async (route:string) => {
        const response = await api(route); assert.equal(response.status,200,route); return response.json() as Promise<any>;
    };
    async function submit(prompt:string, model = "全能模型V", requestId?:string, extra:Record<string,unknown>={}) {
        const response=await api("/v1/videos",{model,prompt,...extra},requestId?{"x-canvas-video-request-id":requestId}:{});
        assert.ok(response.ok, await response.clone().text()); return response.json() as Promise<any>;
    }
    async function terminal(id:string) {
        for(let i=0;i<200;i++){
            const row = engine.tasks.get(id);
            if (row && ["succeeded","failed","cancelled"].includes(row.status)) return row;
            await sleep(25);
        }
        assert.fail("Fixture task did not converge "+id+JSON.stringify(engine.tasks.get(id)?.error)+JSON.stringify(engine.tasks.events(id).map(e=>e.type)));
    }
    try {
        // Separate local mock listener identity. Resource coordination is tested
        // elsewhere; both provider protocols here are real HTTP.
        const graph = {"1":{class_type:"PrimitiveString",inputs:{value:"fixture"}},
            "2":{class_type:"SaveVideo",inputs:{filename_prefix:"fiction"}}};
        await engine.workflows.upload("文戏.json",graph);
        await engine.workflows.saveConfig(comfyName,{title:"文戏子流",backend:"comfyui",operation:"video",description:"",
            fields:[{id:"prompt",node:"1",input:"value",type:"text",name:"提示词",isPrompt:true}],outputNodes:["2"]});
        engine.settings.set("tela.presets.v1",[{id:presetId,sourceWorkflow:source,title:"武戏 · Tela",
            checkpoint:"model.safetensors",loras:[],defaults:{seconds:6},createdAt:savedAt,updatedAt:savedAt}]);
        const primary = createModel(engine,{name:"全能模型V",capability:"video",workflows:[comfyName],
            routing:{text:presetId,single:presetId,multi:presetId},omni:{
                enabled:true,indexPrompt:"",model:"fixture-llm",
                candidates:[{workflow:comfyName,triggers:["文戏","争议"],enabled:true},{workflow:presetId,triggers:["武戏","争议"],enabled:true}],
            }});
        const channel = await api("/api/text-channels",{name:"Route mock",baseUrl:llmUrl,apiKey:"fake",models:["fixture-llm"]});
        assert.ok(channel.ok,await channel.text());
        llmChoice=presetId;
        const a = await submit("武戏");
        assert.equal(a.execution_route.workflowId,presetId);
        assert.equal(a.execution_route.requestedModel,"全能模型V");
        assert.equal(a.execution_route.modelId,primary.id);
        assert.equal(a.execution_route.match,"llm"); assert.equal(llmRequests,1);
        assert.equal(a.execution_route.nativeModel,"model.safetensors");
        assert.equal((await terminal(a.id)).status,"succeeded");
        assert.equal(telaPosts.length,1);
        assert.equal(telaPosts[0].model,"model.safetensors");
        assert.equal(Object.hasOwn(telaPosts[0],"executionRoute"),false);
        const row=await json("/api/runs/"+encodeURIComponent("task:"+a.id));
        assert.deepEqual(row.executionRoute,{...a.execution_route,observedModel:"observed-fixture.safetensors"});
        assert.equal(row.model,"全能模型V");
        assert.equal(row.workflow,presetId);
        assert.equal((await json("/api/runs?model="+encodeURIComponent(presetId))).total,1);
        assert.equal((await json("/api/runs?q="+encodeURIComponent("武戏"))).total,1);
        for (const checkpoint of ["model.safetensors","observed-fixture.safetensors"]) {
            const matches = (await json("/api/runs?q="+encodeURIComponent(checkpoint))).data as Array<{id:string}>;
            assert.ok(matches.some((row)=>row.id==="task:"+a.id),`按 checkpoint 搜索应命中：${checkpoint}`);
        }
        assert.equal((await json("/v1/videos/"+a.id)).execution_route.workflowId,presetId);

        // A default Tela scene must not swallow a literal Comfy route.
        llmChoice=comfyName;
        const dialogue=await submit("文戏");
        assert.equal(dialogue.execution_route.workflowId,comfyName);
        assert.equal(dialogue.execution_route.engine,"comfyui");
        assert.equal((await terminal(dialogue.id)).status,"succeeded");
        assert.equal(comfyPosts.length,1);
        const comicRow=await json("/api/runs/"+encodeURIComponent("task:"+dialogue.id));
        assert.deepEqual(comicRow.executionRoute,dialogue.execution_route);
        assert.equal(comicRow.logs.length,1);
        assert.equal(comicRow.logs[0].workflow,comfyName);
        assert.equal(comicRow.logs[0].model,"全能模型V");
        assert.deepEqual(comicRow.logs[0].params.executionRoute,comicRow.executionRoute);

        // Two matching candidates require exactly one routing LLM call. It
        // intentionally picks Comfy against a default Tela scene.
        const multi=await submit("争议");
        assert.equal(multi.execution_route.workflowId,comfyName);
        assert.equal((await terminal(multi.id)).status,"succeeded");
        assert.equal(llmRequests,3);
        assert.equal(comfyPosts.length,2);

        // Low confidence must not swap away from the scene default: the LLM leans
        // Comfy but only reports medium, so the default Tela preset is used.
        llmChoice=comfyName; llmConfidence="medium";
        const unsure=await submit("争议");
        assert.equal(unsure.execution_route.workflowId,presetId);
        assert.equal(unsure.execution_route.match,"default");
        assert.equal(unsure.execution_route.confidence,"medium");
        assert.equal(unsure.execution_route.matchedTriggers?.length ?? 0,0);
        assert.match(String(unsure.execution_route.reason),/置信度中.*默认/);
        assert.equal((await terminal(unsure.id)).status,"succeeded");
        assert.equal(telaPosts.length,2);assert.equal(comfyPosts.length,2);
        assert.equal(llmRequests,4);

        // Picking the default workflow itself is not a swap: low confidence is kept.
        llmChoice=presetId; llmConfidence="low";
        const sameDefault=await submit("武戏");
        assert.equal(sameDefault.execution_route.workflowId,presetId);
        assert.equal(sameDefault.execution_route.match,"llm");
        assert.equal(sameDefault.execution_route.confidence,"low");
        assert.equal((await terminal(sameDefault.id)).status,"succeeded");
        assert.equal(telaPosts.length,3);assert.equal(llmRequests,5);

        // Invalid selection with a usable default falls back to the default,
        // without asking a second time and without claiming a literal match.
        llmConfidence="high"; llmChoice="not-a-configured-workflow";
        const rejected=await submit("争议");
        assert.equal(rejected.execution_route.workflowId,presetId);
        assert.equal(rejected.execution_route.match,"default");
        assert.equal((await terminal(rejected.id)).status,"succeeded");
        assert.equal(telaPosts.length,4);assert.equal(llmRequests,6);
        llmChoice=comfyName;
        // Ordinary non-Omni scene selection still works, including single -> multi.
        const sceneModel = createModel(engine,{name:"场景模型",capability:"video",workflows:[comfyName],
            routing:{text:comfyName,single:"__unsupported__",multi:presetId}});
        const sceneFallback=await submit("场景","场景模型",undefined,{images:[pixel]});
        assert.equal(sceneFallback.execution_route.workflowId,presetId);
        assert.equal(sceneFallback.execution_route.modelId,sceneModel.id);
        assert.equal(sceneFallback.execution_route.requestedScenario,"single");
        assert.equal(sceneFallback.execution_route.scenario,"multi");
        assert.equal(sceneFallback.execution_route.match,"scene");
        assert.equal((await terminal(sceneFallback.id)).status,"succeeded");

        // No literal trigger hit: even an LLM-reported high confidence cannot swap
        // away from the scene default; the default workflow is used instead.
        const scene = await submit("没有任何匹配字串","全能模型V");
        assert.equal(scene.execution_route.match,"default");
        assert.equal(scene.execution_route.workflowId,presetId);
        assert.match(String(scene.execution_route.reason),/未命中其任何触发词/);
        assert.equal(scene.execution_route.confidence,"medium");
        assert.equal((await terminal(scene.id)).status,"succeeded");
        const reqId="12345678-1234-1234-1234-123456789abc";
        llmChoice=presetId;
        const exact = await submit("武戏","全能模型V",reqId);
        assert.equal((await terminal(exact.id)).status,"succeeded");
        const before=telaPosts.length;
        updateModel(engine,primary.id,{name:"全能新名",alias:"全能模型V",routing:{text:comfyName,single:comfyName,multi:comfyName}});
        const replay=await submit("武戏","全能模型V",reqId);
        assert.equal(replay.id,exact.id);
        assert.deepEqual(replay.execution_route,{...exact.execution_route,observedModel:"observed-fixture.safetensors"});
        assert.equal(telaPosts.length,before);
        assert.equal(llmRequests,8);

        // Same real HTTP and task ledger as the user's H3 route; fixtures are the checked-in workflows.
        const repoWorkflow = async (name:string) => {
            const file=new URL("../../workflows/"+name,import.meta.url);
            await engine.workflows.upload(name.split("/").pop()!,JSON.parse(fs.readFileSync(file,"utf8")));
            await engine.workflows.saveConfig(name,JSON.parse(fs.readFileSync(new URL(file.href+".config.json"),"utf8")));
        };
        const h3="custom/H3 展开流.json", viggle="custom/ViggleRemake-画布版.json";
        await repoWorkflow(h3);await repoWorkflow(viggle);
        const refs = (n:number)=>Object.fromEntries(Array.from({length:n},(_,i)=>["reference_image_"+(i+1),pixel]));
        const fixed=await submit("四张分镜参考",h3,undefined,{fields:refs(4),keep_prompt:true});
        assert.deepEqual(fixed.execution_route.inputMedia,{images:4,videos:0,audios:0,firstFrame:0,lastFrame:0});
        assert.equal(fixed.execution_route.match,"direct");assert.equal(fixed.execution_route.scenario,"multi");
        const fixedTask=await terminal(fixed.id);assert.equal(fixedTask.status,"succeeded",JSON.stringify(fixedTask.error));
        assert.equal((await json("/api/runs/"+encodeURIComponent("task:"+fixed.id))).executionRoute.referenceCount,4);
        const graph4=Object.values(comfyPosts.at(-1)!.prompt as Record<string,{class_type:string;inputs: Record<string,unknown>}>);
        assert.equal(graph4.filter(n=>n.class_type==="LoadImage"&&n.inputs.image==="ref.png").length,4);
        assert.equal(llmRequests,8);
        const over=await api("/v1/videos",{model:viggle,fields:refs(5),dry_run:true});
        assert.equal(over.status,422);assert.equal((await over.json()).error.code,"media_inputs_unsupported");
        const collision=await api("/v1/videos",{model:h3,reference_image_1:pixel,fields:refs(1),dry_run:true});
        assert.equal(collision.status,400);assert.equal((await collision.json()).error.code,"invalid_input_media");
        const real = createModel(engine,{name:"路由实测",capability:"video",workflows:[viggle,h3],routing:{text:viggle,single:viggle,multi:viggle},omni:{enabled:true,indexPrompt:"",model:"fixture-llm",candidates:[viggle,h3].map(workflow=>({workflow,enabled:true,triggers:[workflow===viggle?"Viggle Remake":"H3"]}))}});
        llmChoice=h3;
        const selected=await submit("Viggle Remake","路由实测",undefined,{fields:refs(5),keep_prompt:true});
        assert.equal(selected.execution_route.match,"llm"); assert.equal(selected.execution_route.workflowId,h3);
        assert.equal(selected.execution_route.referenceCount,5);assert.equal(llmRequests,9);
        const chosenTask=await terminal(selected.id); assert.equal(chosenTask.status,"succeeded",JSON.stringify(chosenTask.error));
        const graph5=Object.values(comfyPosts.at(-1)!.prompt as Record<string,{class_type:string;inputs:Record<string,unknown>}>);
        assert.equal(graph5.filter(n=>n.class_type==="LoadImage"&&n.inputs.image==="ref.png").length,5);
        const preview=await api("/api/models/omni/route-preview",{prompt:"Viggle Remake",model:"fixture-llm",inputMedia:selected.execution_route.inputMedia,candidates:real.omni!.candidates});
        assert.equal(preview.status,200); const pre=await preview.json();
        assert.equal(pre.match,"llm");assert.equal(pre.workflow,h3);assert.ok(pre.excluded.some((r:any)=>r.workflow===viggle));
        updateModel(engine,real.id,{omni:{...real.omni!,candidates:[{workflow:viggle,enabled:true,triggers:["Viggle Remake"]}]}});
        const beforeReject=llmRequests, beforeSteps=comfyPosts.length;
        const none=await api("/v1/videos",{model:"路由实测",prompt:"Viggle Remake",fields:refs(5)});
        assert.equal(none.status,422);assert.equal(llmRequests,beforeReject);assert.equal(comfyPosts.length,beforeSteps);
        llmChoice=presetId;
        // Multipart roles remain separate: the native dry-run uses the same request that was counted.
        const form=new FormData(); form.append("model",presetId); form.append("dry_run","true");form.append("prompt","mixed");
        for(const name of ["images","first_frame","last_frame"])form.append(name,new Blob([Buffer.from(pixel.split(",")[1],"base64")],{type:"image/png"}),name+".png");
        form.append("videos",new Blob([new Uint8Array(video)],{type:"video/mp4"}),"input.mp4");
        form.append("audios",new Blob([Buffer.from("audio")],{type:"audio/wav"}),"input.wav");
        const mixed=await fetch(base+"/v1/videos",{method:"POST",headers:{authorization:"Bearer fixture"},body:form});
        assert.equal(mixed.status,200,await mixed.clone().text()); const mixedBody=await mixed.json();
        assert.deepEqual(mixedBody.execution_route.inputMedia,{images:1,videos:1,audios:1,firstFrame:1,lastFrame:1});
        assert.equal(mixedBody.execution_route.referenceCount,1);
        assert.deepEqual([mixedBody.values.references,mixedBody.values.videos,mixedBody.values.audios,mixedBody.values.first_frame,mixedBody.values.last_frame],[1,1,1,true,true]);
        const slotsPreset={...engine.settings.get<any[]>("tela.presets.v1")![0],frameSlots:["first_frame","last_frame"]};
        engine.settings.set("tela.presets.v1",[slotsPreset]);
        const anchored=await api("/v1/videos",{model:presetId,prompt:"anchors",images:[pixel,pixel],dry_run:true});
        assert.equal(anchored.status,200);const anchoredBody=await anchored.json();
        assert.deepEqual(anchoredBody.execution_route.inputMedia,{images:0,videos:0,audios:0,firstFrame:1,lastFrame:1});
        assert.equal(anchoredBody.values.references,0);assert.equal(anchoredBody.values.first_frame,true);assert.equal(anchoredBody.values.last_frame,true);
        // The candidates visible to the model must accept the same bytes and options as the provider.
        const ordinaryId=telaPresetId("custom/普通参考.json");
        const ordinary={...slotsPreset,id:ordinaryId,title:"普通参考",sourceWorkflow:"custom/普通参考.json",frameSlots:[]};
        engine.settings.set("tela.presets.v1",[slotsPreset,ordinary]);
        const candidates=[presetId,ordinaryId,h3].map(workflow=>({workflow,enabled:true,triggers:[]}));
        updateModel(engine,real.id,{omni:{...real.omni!,candidates}});
        const secondPixel="data:image/png;base64,Ag==";
        const beforeAlias=llmRequests, beforeAliasPosts=telaPosts.length;
        llmChoice=presetId;
        const fromAliases=await submit("按顺序用作首尾帧","路由实测",undefined,{"image[]":[pixel],images:[secondPixel]});
        assert.ok(offered.includes(presetId)); assert.ok(offered.includes(ordinaryId)); assert.equal(llmRequests,beforeAlias+1);
        assert.equal((await terminal(fromAliases.id)).status,"succeeded");
        assert.equal(fromAliases.execution_route.referenceCount,0);
        assert.deepEqual(fromAliases.execution_route.inputMedia,{images:0,videos:0,audios:0,firstFrame:1,lastFrame:1});
        assert.deepEqual([telaPosts.at(-1)!["first-frame"],telaPosts.at(-1)!["last-frame"],telaPosts.at(-1)!.refs],[pixel,secondPixel,undefined]);
        llmChoice=ordinaryId;
        const modified={data:pixel,prompt_only:true,size:"match",window:"w0-3"};
        const regular=await submit("保留参考图属性","路由实测",undefined,{"refs[]":[modified],"images[]":[secondPixel],audio:"none"});
        assert.equal(llmRequests,beforeAlias+2); assert.ok(offered.includes(ordinaryId));
        assert.equal(offered.includes(presetId),false); assert.equal(offered.includes(h3),false); assert.equal(offered.includes("data:image/"),false);
        assert.ok(offered.includes('"audios":0'),"audio mode is not an input reference");
        assert.equal((await terminal(regular.id)).status,"succeeded");
        assert.equal(regular.execution_route.referenceCount,2);
        assert.deepEqual(regular.execution_route.inputMedia,{images:2,videos:0,audios:0,firstFrame:0,lastFrame:0});
        assert.deepEqual(telaPosts.at(-1)!.refs,[modified,{data:secondPixel}]);
        assert.equal(telaPosts.length,beforeAliasPosts+2);

        // Named anchors plus modified ordinary refs are lossless, even on a frame preset.
        llmChoice=presetId;
        const named=await submit("显式首尾帧","路由实测",undefined,{first_frame:pixel,last_frame:secondPixel,fields:{reference_image_1:modified}});
        assert.ok(offered.includes(presetId));assert.equal((await terminal(named.id)).status,"succeeded");
        assert.deepEqual(telaPosts.at(-1)!.refs,[modified]);
        assert.equal(named.execution_route.referenceCount,1);

        updateModel(engine,real.id,{omni:{...real.omni!,candidates:[candidates[0]]}});
        const calls=llmRequests, posts=telaPosts.length, comfyCount=comfyPosts.length;
        const incompatible=await api("/v1/videos",{model:"路由实测",prompt:"不能丢弃属性",images:[modified,secondPixel]});
        assert.equal(incompatible.status,422);const error=(await incompatible.json()).error;
        assert.equal(error.code,"omni_route_unresolved");assert.ok(JSON.stringify(error).includes("修饰参数"));
        assert.equal(llmRequests,calls);assert.equal(telaPosts.length,posts);assert.equal(comfyPosts.length,comfyCount);
        engine.settings.set("tela.presets.v1",[{...slotsPreset,frameSlots:[]}]);
        // Deliberate native failure remains a failed row owned by this route.
        telaFail=true;
        const bad=await submit("武戏","全能模型V");
        assert.equal((await terminal(bad.id)).status,"failed");
        assert.equal((await json("/api/runs/"+encodeURIComponent("task:"+bad.id))).executionRoute.workflowId,presetId);

        // A version-one projection is safely rebuilt without touching source
        // task or generation-log rows. Unrelated prior snapshots remain exact.
        engine.db.prepare("UPDATE engine_meta SET value='1' WHERE key='run_index_version'").run();

        // No route was stored for old aggregate-only Tela tasks. Do not infer
        // from the new model routing or rewritten preset catalog.
        engine.tasks.create("old-native","tela:video",{},{});engine.tasks.update("old-native",{model:"全能模型V",executor:"tela",status:"succeeded"});
        const legacy = await json("/api/runs/task:old-native");
        assert.equal(legacy.executionRoute,undefined);assert.equal(legacy.workflow,null);
        engine.tasks.create("old-exact","tela:video",{},{});engine.tasks.update("old-exact",{model:presetId,executor:"tela",status:"succeeded"});
        assert.equal((await json("/api/runs/task:old-exact")).workflow,presetId);
        engine.settings.set("tela.presets.v1",[]);
        engine.close(); await stop(server);
        engine = createEngine(options); server=createEngineServer(engine,{token:"fixture"});base=await listen(server);
        assert.equal((await json("/api/runs/"+encodeURIComponent("task:"+a.id))).executionRoute.workflowTitle,"武戏 · Tela");
        assert.equal(listRuns(engine.db,{},100,0).data.find(r=>r.taskId===a.id)?.executionRoute?.workflowId,presetId);
    } finally {
        engine.close();
        await Promise.all([stop(server),stop(tela),stop(comfy),stop(llm)]);
        fs.rmSync(root,{recursive:true,force:true});
    }
});
