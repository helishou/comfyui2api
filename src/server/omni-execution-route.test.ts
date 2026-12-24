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
    let llmRequests = 0, llmChoice = comfyName, telaFail = false;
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
            return json({[id]:{status:{status_str:"success",completed:true},outputs:{"2":{videos:[{filename:"fixture.mp4",type:"output"}]}}}});
        }
        if (url.pathname === "/view") return res.writeHead(200,{"content-type":"video/mp4"}).end(video);
        if (url.pathname === "/queue") return json({queue_running:[],queue_pending:[]});
        if (url.pathname === "/system_stats") return json({system:{},devices:[]});
        if (url.pathname === "/upload/image") { req.resume(); return json({name:"ref.png",subfolder:"",type:"input"}); }
        return json({});
    });
    const llm = http.createServer(async (req,res) => {
        req.resume();
        const json = (value: unknown) => res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify(value));
        if (req.url?.endsWith("/models")) return json({object:"list",data:[{id:"fixture-llm"}]});
        llmRequests++;
        return json({choices:[{message:{content:JSON.stringify({workflow:llmChoice,matchedTriggers:["争议"],reason:"fixture choice"})}}]});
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
        const a = await submit("武戏");
        assert.equal(a.execution_route.workflowId,presetId);
        assert.equal(a.execution_route.requestedModel,"全能模型V");
        assert.equal(a.execution_route.modelId,primary.id);
        assert.equal(a.execution_route.match,"literal");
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
        assert.equal((await json("/v1/videos/"+a.id)).execution_route.workflowId,presetId);

        // A default Tela scene must not swallow a literal Comfy route.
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
        assert.equal(llmRequests,1);
        assert.equal(comfyPosts.length,2);

        // LLM veto/invalid selection falls back; do not claim the fallback
        // workflow won a literal match, and do not ask a second time.
        llmChoice="not-a-configured-workflow";
        const fallback=await submit("争议");
        assert.equal(fallback.execution_route.workflowId,presetId);
        assert.equal(fallback.execution_route.match,"default");
        assert.equal((await terminal(fallback.id)).status,"succeeded");
        assert.equal(llmRequests,2);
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

        const scene = await submit("没有任何匹配字串","全能模型V");
        assert.equal(scene.execution_route.match,"default");
        assert.equal((await terminal(scene.id)).status,"succeeded");
        const reqId="12345678-1234-1234-1234-123456789abc";
        const exact = await submit("武戏","全能模型V",reqId);
        assert.equal((await terminal(exact.id)).status,"succeeded");
        const before=telaPosts.length;
        updateModel(engine,primary.id,{name:"全能新名",alias:"全能模型V",routing:{text:comfyName,single:comfyName,multi:comfyName}});
        const replay=await submit("武戏","全能模型V",reqId);
        assert.equal(replay.id,exact.id);
        assert.deepEqual(replay.execution_route,{...exact.execution_route,observedModel:"observed-fixture.safetensors"});
        assert.equal(telaPosts.length,before);
        assert.equal(llmRequests,2);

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
