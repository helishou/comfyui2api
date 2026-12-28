import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { comfyWorkflowSwitch } from "./workflow-switch.js";
import { createEngine } from "../server/engine.js";
import { createEngineServer } from "../server/http.js";
import { removeEmptyMediaNodes } from "../workflows/executor.js";
import { prepareComfyPrompt, readPromptSubmission, submitComfyPrompt } from "./prompt-client.js";
import { MISSING_REQUIRED_NODE, MissingRequiredNodeError, videoFailureCode } from "./required-node.js";

const schema = { input: { required: {} }, output: [] };
const graph = { out: { class_type: "SaveImage", inputs: {} } };
const opts = (comfyUrl: string, workflow: unknown = graph) => ({ comfyUrl, workflow, clientId: "fixture", signal: new AbortController().signal, attempts: 1 });

async function listen(t: TestContext, server: http.Server) {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}
async function runner(t: TestContext, info: unknown) {
    const requests: string[] = [];
    const url = await listen(t, http.createServer((req, res) => {
        requests.push(req.method + " " + req.url);
        res.writeHead(req.url === "/object_info" ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(req.url === "/object_info" ? info : {}));
    }));
    return { url, requests };
}

test("selected runner B missing a required class: fail the workflow and expose its typed video status without a prompt", async t => {
    const a = await runner(t, { SaveImage: schema });
    const b = await runner(t, { LoadImage: schema });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-node-status-"));
    const engine = createEngine({ dirs: { dataDir: dir }, comfyUrl: a.url });
    t.after(() => { engine.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const base = await listen(t, createEngineServer(engine, {}));
    engine.bridge.setReleaseBeforeRepeat(true);
    await comfyWorkflowSwitch.submit(b.url, "workflow:previous", async () => {});
    const id = "selected-runner-test";
    const config = { title: "test", backend: "comfyui", operation: "t2i", description: "", fields: [] };
    await assert.rejects(engine.executor.run(graph, config, {}, "fixture", b.url, "test", id), MissingRequiredNodeError);
    const response = await fetch(base + "/v1/videos/" + id);
    assert.equal(response.status, 200);
    const video = await response.json();
    assert.equal(video.status, "failed");
    assert.equal(video.error.code, MISSING_REQUIRED_NODE);
    assert.match(video.error.message, /SaveImage.*out/);
    assert.deepEqual(a.requests, []);
    assert.deepEqual(b.requests, ["GET /object_info"]);
    assert.ok(!engine.tasks.events(id).some(x => x.type === "submitted"));
});

test("unavailable, empty, failed or malformed metadata is unknown; do not consult a default or start generation", async t => {
    const selected = "http://127.0.0.1:30102";
    const answers = [() => { throw new Error("offline"); }, () => new Response(null, { status: 404 }), () => Response.json({}),
        () => Response.json({ error: "offline" }), () => Response.json([{ input: {}, output: [] }]),
        () => Response.json({ SaveImage: schema, problem: null }), () => new Response("{broken")];
    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", (url: string) => { seen.push(url); return answers.shift()!(); });
    while (answers.length) assert.deepEqual(await prepareComfyPrompt(opts(selected)), { workflow: graph, compatibility: "unknown" });
    assert.deepEqual([...new Set(seen)], [selected + "/object_info"]);
});

test("only surviving classes of the prepared graph are required", async t => {
    const r = await runner(t, { SaveImage: schema });
    const full = { ...graph, ref: { class_type: "LoadImage", inputs: { image: null } } };
    const prepared = removeEmptyMediaNodes(full, [{ id: "ref", node: "ref", input: "image", type: "image", name: "optional" }], {});
    assert.deepEqual(prepared, graph);
    assert.equal((await prepareComfyPrompt(opts(r.url, prepared))).compatibility, "compatible");
    assert.ok(Object.hasOwn(full, "ref"));
    assert.deepEqual(r.requests, ["GET /object_info"]);
});

test("V17 fallback validates the rewritten graph using the same selected catalog", async t => {
    const c = "NanFengH3ReleaseAtStart";
    const workflow = { nf_start: { class_type: c + "V15", inputs: { keep_loader_cache: true } } };
    const b = await runner(t, { [c + "V17"]: schema });
    const result = await prepareComfyPrompt(opts(b.url, workflow));
    assert.deepEqual(result, { compatibility: "compatible", workflow: { nf_start: { class_type: c + "V17", inputs: {} } } });
    assert.equal(workflow.nf_start.inputs.keep_loader_cache, true);
    assert.deepEqual(b.requests, ["GET /object_info"]);
});

test("no ledger transition before proof; re-enter send window on every definitely-not-sent retry", async t => {
    const selected = "http://127.0.0.1:30103";
    const order: string[] = [];
    let installed = false;
    let sent = 0;
    t.mock.method(globalThis, "fetch", (url: string) => {
        if (url === selected + "/object_info") return Response.json(installed ? { SaveImage: schema } : { LoadImage: schema });
        assert.equal(url, selected + "/prompt");
        order.push("post");
        if (++sent === 1) throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
        return Promise.resolve(Response.json({ prompt_id: "fake-only" }));
    });
    const run = () => submitComfyPrompt({ ...opts(selected), attempts: 2, delayMs: 0,
        beforeSend: () => { order.push("before"); }, onNotSent: () => { order.push("not-sent"); } });
    await assert.rejects(run(), MissingRequiredNodeError);
    assert.deepEqual(order, []);
    installed = true;
    await run();
    assert.deepEqual(order, ["before", "post", "not-sent", "before", "post"]);
});

test("only structured missing-node rejection yields its retry-suppressing code", async () => {
    const native = { error: { type: "missing_node_type", extra_info: { class_type: "Missing", node_id: "2" } } };
    await assert.rejects(readPromptSubmission(Response.json(native, { status: 400 })), MissingRequiredNodeError);
    await assert.rejects(readPromptSubmission(Response.json({ error: { message: MISSING_REQUIRED_NODE } }, { status: 400 })),
        e => e instanceof Error && !(e instanceof MissingRequiredNodeError));
    assert.equal(videoFailureCode({ status: "failed", error: "new error", result: { comfyFailure: { code: MISSING_REQUIRED_NODE, message: "stale" } } }), "generation_failed");
});

test("caller cancellation during metadata read does not open the send window", async t => {
    const signal = new AbortController();
    let checks = 0;
    t.mock.method(globalThis, "fetch", (_: string, init: RequestInit) => {
        checks++;
        signal.abort(new Error("stopped"));
        init.signal!.throwIfAborted();
    });
    await assert.rejects(submitComfyPrompt({ ...opts("http://127.0.0.1:30104"), signal: signal.signal, beforeSend: () => assert.fail("no POST") }), /stopped/);
    assert.equal(checks, 1);
});

test("preset failure stays definitely not submitted, retains ledger and does not call the default runner", { timeout: 5000 }, async t => {
    const a = await runner(t, { SaveImage: schema });
    const b = await runner(t, { LoadImage: schema });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-preset-missing-"));
    const old = process.env.INFINITE_CANVAS_WORKFLOWS;
    process.env.INFINITE_CANVAS_WORKFLOWS = dir;
    fs.writeFileSync(path.join(dir, "Z-Image.json"), JSON.stringify(graph));
    const engine = createEngine({ dirs: { dataDir: dir }, comfyUrl: a.url });
    t.after(() => {
        engine.close(); fs.rmSync(dir, { recursive: true, force: true });
        if (old === undefined) delete process.env.INFINITE_CANVAS_WORKFLOWS; else process.env.INFINITE_CANVAS_WORKFLOWS = old;
    });
    const id = "preset-missing";
    const done = Promise.withResolvers<void>();
    engine.bus.subscribe(event => { if (event.entityId === id && event.type === "task.failed") done.resolve(); });
    await engine.bridge.run("z-image", { prompt: "fixture" }, {}, b.url, id);
    await done.promise;
    const task = engine.tasks.get(id)!;
    assert.equal(task.status, "failed");
    assert.equal((task.result?.submission as { outcome?: string })?.outcome, "not_submitted");
    assert.equal(videoFailureCode(task), MISSING_REQUIRED_NODE);
    assert.deepEqual(a.requests, []);
    assert.deepEqual(b.requests, ["GET /object_info"]);
});

test("a stalled metadata response is bounded and remains unknown without starting a job", { timeout: 30000 }, async t => {
    // 上限要能容下大节点包（这是机器上 object_info 有 19 MB、要 5 秒才答完的实测）；
    // 这里只验证它是“有界的”——留在 30 秒测试上限内返回 unknown 即可。
    const requests: string[] = [];
    const url = await listen(t, http.createServer((req, res) => {
        requests.push(req.method + " " + req.url);
        res.writeHead(200, { "content-type": "application/json" }); res.write("{");
    }));
    assert.equal((await prepareComfyPrompt(opts(url))).compatibility, "unknown");
    assert.deepEqual(requests, ["GET /object_info"]);
});

test("overlapping clips share only the same runner's live read; cancellation is per reader; later jobs see restarts", async t => {
    const a = "http://127.0.0.1:30105", b = "http://127.0.0.1:30106";
    const wait = Promise.withResolvers<Response>();
    const calls: string[] = [];
    let restarted = false;
    t.mock.method(globalThis, "fetch", async (raw: string) => {
        calls.push(raw);
        if (raw === a + "/object_info") return Response.json({ Other: schema });
        assert.equal(raw, b + "/object_info");
        return restarted ? Response.json({ Other: schema }) : wait.promise;
    });
    const cancel = new AbortController();
    const first = prepareComfyPrompt({ ...opts(b), signal: cancel.signal });
    const other = prepareComfyPrompt(opts(b + "/"));
    await assert.rejects(prepareComfyPrompt(opts(a)), MissingRequiredNodeError);
    cancel.abort(new Error("first cancelled"));
    await assert.rejects(first, /first cancelled/);
    wait.resolve(Response.json({ SaveImage: schema }));
    assert.equal((await other).compatibility, "compatible");
    restarted = true;
    await assert.rejects(prepareComfyPrompt(opts(b)), MissingRequiredNodeError);
    restarted = false;
    // The previous response body has been consumed. A fresh healthy response must be read after reinstall.
    t.mock.restoreAll();
    t.mock.method(globalThis, "fetch", async (raw: string) => { calls.push(raw); return Response.json({ SaveImage: schema }); });
    assert.equal((await prepareComfyPrompt(opts(b))).compatibility, "compatible");
    assert.deepEqual(calls, [b + "/object_info", a + "/object_info", b + "/object_info", b + "/object_info"]);
});

test("oversized metadata with or without Content-Length stays unknown; no partial negative verdict", async t => {
    let header = true, cancelled = 0;
    t.mock.method(globalThis, "fetch", async () => {
        const body = new ReadableStream<Uint8Array>({
            pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
            cancel() { cancelled++; },
        });
        return new Response(body, { headers: header ? { "content-length": String(16 * 1024 * 1024) } : {} });
    });
    const base = opts("http://127.0.0.1:30107");
    assert.equal((await prepareComfyPrompt(base)).compatibility, "unknown");
    header = false;
    assert.equal((await prepareComfyPrompt(base)).compatibility, "unknown");
    assert.equal(cancelled, 2);
});

test("a long switch queue revalidates the runner before any release or POST", async t => {
    const url = "http://127.0.0.1:30108";
    const lock = Promise.withResolvers<void>();
    const prior = comfyWorkflowSwitch.submit(url, "prior", () => lock.promise);
    const seen = Promise.withResolvers<void>();
    let installed = true, reads = 0;
    t.mock.method(globalThis, "fetch", async (raw: string) => {
        assert.equal(raw, url + "/object_info");
        reads++;
        seen.resolve();
        return Response.json(installed ? { SaveImage: schema } : { Other: schema });
    });
    const next = submitComfyPrompt({ ...opts(url), switchKey: "next" });
    await seen.promise;
    await new Promise(resolve => setTimeout(resolve, 650));
    installed = false;
    lock.resolve();
    await prior;
    await assert.rejects(next, MissingRequiredNodeError);
    assert.equal(reads, 2);
});

test("UI workflow runtime conversion reads selected runner schema and preserves the actual submitted scalar controls", async t=>{
    const catalog={
        Int:{input:{required:{Number:["INT"]}},output:["INT"]},
        EmptyLatentImage:{input:{required:{width:["INT",{forceInput:true}],height:["INT"],batch_size:["INT"]}},output:["LATENT"]},
        SaveImage:{input:{required:{images:["IMAGE"],filename_prefix:["STRING"]}},output:[],output_node:true},
        Decode:{input:{required:{samples:["LATENT"]}},output:["IMAGE"]},
    };
    const source={nodes:[
        {id:816,type:"Int",inputs:[],widgets_values:[512]},
        {id:717,type:"EmptyLatentImage",inputs:[{name:"width",link:1}],widgets_values:[768,1]},
        {id:720,type:"Decode",inputs:[{name:"samples",link:2}],widgets_values:[]},
        {id:743,type:"SaveImage",inputs:[{name:"images",link:3}],widgets_values:["actual"]},
    ],links:[[1,816,0,717,0],[2,717,0,720,0],[3,720,0,743,0]]};
    const before=structuredClone(source);
    let submitted:Record<string,any>|undefined,posts=0;
    const endpoint=await listen(t,http.createServer(async(req,res)=>{
        let result:unknown={};
        if(req.url==="/object_info")result=catalog;
        else if(req.url==="/prompt"){posts++;let body="";for await(const c of req)body+=String(c);submitted=JSON.parse(body).prompt;result={prompt_id:"fixture-743"};}
        else if(req.url==="/queue")result={queue_running:[[0,"fixture-743",{},{}]]};
        else if(req.url==="/history/fixture-743")result={"fixture-743":{status:{status_str:"success",completed:true},outputs:{"743":{images:[{filename:"a.png"}]}}}};
        else if(req.url?.startsWith("/view?")){res.end(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489","hex"));return;}
        res.setHeader("content-type","application/json");res.end(JSON.stringify(result));
    }));
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"runner-ui-"));const engine=createEngine({dirs:{dataDir:dir},comfyUrl:endpoint});
    t.after(()=>{engine.close();fs.rmSync(dir,{recursive:true,force:true})});
    const config={title:"test",backend:"comfyui",operation:"t2i",description:"",fields:[],outputNodes:["743"]};
    const result=await engine.executor.run(source,config,{},"fixture",endpoint,"test","ui-controls");
    assert.equal(result.promptId,"fixture-743");
    assert.deepEqual(submitted?.["816"].inputs,{Number:512});
    assert.deepEqual(submitted?.["717"].inputs,{width:["816",0],height:768,batch_size:1});
    assert.deepEqual(submitted?.["743"].inputs,{images:["720",0],filename_prefix:"actual"});
    assert.deepEqual(source,before);
    const invalid=structuredClone(submitted!);delete invalid["816"].inputs.Number;
    await assert.rejects(engine.executor.run(invalid,config,{},"fixture",endpoint,"test","bad-controls"),/816.*Number/);
    assert.equal(posts,1);
});
