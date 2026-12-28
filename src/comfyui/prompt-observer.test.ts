import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

import { createEngine } from "../server/engine.js";
import { readWorkflowLivePreview } from "../workflows/live-preview.js";

const id = "task-1";
const promptId = "p1";
const image = (filename: string) => ({ images: [{ filename }] });
const good = { "9": image("final.png") };
const status = { status_str: "success", completed: true };
const workflow = { "9": { class_type: "SaveImage", inputs: { filename_prefix: "test" } } };
const queue = { queue_running: [[1, promptId, {}, { client_id: id }]] };
const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

let serial = 0;
function fixture(t: TestContext, respond: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined) {
    const root = mkdtempSync(join(tmpdir(), "prompt-observer-"));
    const endpoint = `http://provider-${++serial}.test`;
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: join(root, "media") }, comfyUrl: endpoint });
    const original = globalThis.WebSocket;
    const previous = process.env.INFINITE_CANVAS_WORKFLOWS;
    process.env.INFINITE_CANVAS_WORKFLOWS = root;
    writeFileSync(join(root, "Z-Image.json"), JSON.stringify(workflow));
    t.after(() => {
        engine.close();
        rmSync(root, { recursive: true, force: true });
        globalThis.WebSocket = original;
        if (previous === undefined) delete process.env.INFINITE_CANVAS_WORKFLOWS;
        else process.env.INFINITE_CANVAS_WORKFLOWS = previous;
    });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    let socket: FakeSocket;
    class FakeSocket {
        constructor() { socket = this; }
        onmessage?: (event: { data: string }) => void;
        onclose?: () => void;
        close() { this.onclose?.(); }
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    function send(type: string, data: Record<string, unknown> = {}) {
        socket.onmessage?.({ data: JSON.stringify({ type, data: { prompt_id: promptId, ...data } }) });
    }
    const events: string[] = [];
    const done = Promise.withResolvers<void>();
    engine.bus.subscribe(event => {
        events.push(event.type);
        if (event.type === "task.completed" || event.type === "task.failed") done.resolve();
    });
    const submitted = Promise.withResolvers<void>();
    const requests: string[] = [];
    const views: string[] = [];
    const cancels: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit = {}) => {
        const url = new URL(input);
        requests.push((init.method || "GET") + " " + url.pathname);
        if (url.pathname === "/prompt") submitted.resolve();
        if (url.pathname === "/view") views.push(url.searchParams.get("filename")!);
        if (init.method === "POST" && ["/queue", "/interrupt"].includes(url.pathname)) cancels.push(JSON.parse(String(init.body)));
        const response = respond(url, init);
        if (response) return response;
        if (url.pathname === "/prompt") return Response.json({ prompt_id: promptId });
        if (url.pathname === "/queue" && !init.method) return Response.json(queue);
        if (url.pathname === "/view") return new Response(png);
        return Response.json({});
    });
    const run = (outputNodes = ["9"], previewNodeId = "") => engine.executor.run(
        workflow, { title: "test", fields: [], outputNodes, previewNodeId, description: "", operation: "", backend: "comfyui" },
        {}, "client", endpoint, "test", id,
    );
    const preset = (params = {}) => engine.bridge.run("z-image", { prompt: "test" }, params, endpoint, id);
    const advance = async (ms: number) => { t.mock.timers.tick(ms); await tick(); };
    return { ...engine, events, requests, views, cancels, send, run, preset, advance, disconnect: () => socket.close(), done: done.promise, submitted: submitted.promise };
}

test("排队轮询不重复查 history；非目标历史和完整文件的运行态都不能抢跑；断开后按 history 补齐缓存节点", { timeout: 5000 }, async t => {
    let round = 0, history = 0;
    const app = fixture(t, url => {
        if (url.pathname === "/queue" && ++round <= 3) return Response.json({ queue_pending: queue.queue_running });
        if (url.pathname === "/history/p1") return Response.json({
            p11: { status, outputs: good },
            p1: ++history === 1 ? { status: { completed: false }, outputs: { "8": image("partial.png") } }
                : { status, outputs: { "8": image("cached.png"), ...good } },
        });
    });
    const running = app.run([]);
    await tick();
    await app.advance(1500);
    await app.advance(1500);
    assert.deepEqual(app.requests, ["GET /object_info", "POST /prompt", "GET /queue", "GET /queue", "GET /queue"]);
    await app.advance(1500);
    app.send("executed", { node: "9", output: image("partial.png") });
    app.send("execution_error", { prompt_id: "p11" });
    assert.deepEqual(app.views, []);
    app.disconnect();
    await app.advance(1500);
    assert.deepEqual((await running).media.map(item => item.filename), ["cached.png", "final.png"]);
    assert.deepEqual(app.events, ["task.updated", "task.completed"]);
});

test("WS 执行记录保留阶段、缓存摘要与采样进度，不逐节点写日志", { timeout: 5000 }, async t => {
    // 第一轮 history 故意为空：确保节点消息都在任务结束前到达，而不是先归档再收帧。
    let polls = 0;
    const app = fixture(t, url => url.pathname === "/history/p1" && ++polls > 1 ? Response.json({ p1: { status, outputs: good } }) : undefined);
    const running = app.run([]);
    await app.submitted;
    await tick();
    app.send("execution_start");
    app.send("execution_cached", { nodes: ["1", "2"] });
    app.send("execution_cached", { nodes: ["1", "2"] });
    app.send("executing", { node: "9" });
    app.send("executing", { node: "9" });
    app.send("progress", { value: 1, max: 2, node: "9" });
    app.send("execution_success", { output: good });
    await running;
    const rows = app.tasks.events(id);
    assert.equal(rows.filter(e => e.type === "execution_node_started").length, 0, "ordinary node starts are not persisted individually");
    assert.deepEqual(rows.filter(e => e.type === "execution_cached").map(e => [e.payload.count, e.payload.nodes]), [[2, undefined]], "cache hits keep a count without a node-id list");
    assert.deepEqual(rows.filter(e => e.type === "progress").map(e => [e.payload.value, e.payload.nodeId]), [[1, "9"]]);
});

test("预设的多个同名节点、重复执行、外来回执和迟到帧不会丢产物或重复归档", { timeout: 5000 }, async t => {
    const app = fixture(t, () => undefined);
    await app.preset();
    await app.submitted;
    await tick();
    app.send("executed", { node: "1", output: image("old.png") });
    app.send("executed", { node: "1", output: image("first.png") });
    app.send("executed", { node: "2", output: image("last.png") });
    app.send("execution_success", { prompt_id: "p11", output: { "1": image("wrong.png") } });
    await tick();
    assert.deepEqual(app.views, []);
    app.send("execution_success");
    app.send("executing", { node: null });
    await app.done;
    await tick();
    app.send("kj_preview_override", { image: "aW1n" });
    assert.deepEqual(app.views, ["first.png", "last.png"]);
    assert.equal(app.media.list().length, 2);
    assert.equal(app.bridge.getLivePreview(id), undefined);
    assert.equal(app.bridge.owns(id), false);
    assert.equal(app.tasks.events(id).filter(e => e.type === "result").length, 1);
});

test("指定节点：失败抢救只接受指定节点，不用其他媒体冒充", { timeout: 5000 }, async t => {
    const app = fixture(t, url => url.pathname === "/history/p1" ? Response.json({
        p1: { status: { status_str: "failed", completed: true }, outputs: { "1": image("ignore.png"), ...good } },
    }):undefined);
    const result=await app.run();
    assert.match(result.warning!, /整体失败/);
    assert.deepEqual(app.views,["final.png"]);
    assert.deepEqual(app.tasks.events(id).find(e=>e.type==="submitted")?.payload.outputNodes,["9"]);
});

test("HTTP 200 部分分支校验失败保留 prompt_id、原错误、立即结束，不下载其他结果", { timeout: 5000 }, async t => {
    const app=fixture(t,url=>url.pathname==="/prompt"?Response.json({prompt_id:promptId,node_errors:{
        "818":{class_type:"LoraLoaderModelOnly",errors:[{message:"Required input is missing",details:"lora_name"}],dependent_outputs:["9"]},
    }}):undefined);
    await assert.rejects(app.run(),/818.*LoraLoaderModelOnly.*Required input/);
    assert.equal(app.tasks.get(id)?.status,"failed");
    assert.equal(app.tasks.events(id).find(e=>e.type==="submitted")?.payload.promptId,promptId);
    assert.ok(app.tasks.events(id).some(e=>e.type==="comfy.validation_nodes"));
    assert.deepEqual(app.views,[]);
    assert.equal(app.requests.filter(x=>x==="POST /prompt").length,1);
    assert.deepEqual(app.cancels,[]);
});

test("history 只有非目标文字和辅助预览时不归档，宽限后报告实际输出", {timeout:5000},async t=>{
    const app=fixture(t,url=>url.pathname==="/history/p1"?Response.json({p1:{status,outputs:{"768":{text:["ok"]},"770":image("preview.png")}}}):undefined);
    const running=assert.rejects(app.run(),/指定.*9.*实际.*768.*770/);
    await app.submitted;await tick();
    await app.advance(65_000);await running;
    assert.deepEqual(app.views,[]);
    assert.equal(app.tasks.get(id)?.status,"failed");
});

test("恢复观察：同一 clientId 的上一段不能掩盖本段；按本段声明的节点回收，绝不重提", { timeout: 5000 }, async t => {
    let polls = 0;
    const app = fixture(t, url => {
        if (url.pathname === "/queue") return Response.json({ queue_running: [[0, "old", {}, { client_id: id }], ...queue.queue_running] });
        if (url.pathname === "/history/p1") return ++polls === 1 ? new Response(null, { status: 404 })
            : Response.json({ p1: { status, outputs: { "1": image("ignore.png"), ...good } } });
    });
    app.tasks.create(id, "workflow", {}, {});
    app.tasks.addEvent(id, "submitted", { promptId: "old", outputNodes: ["1"] });
    app.tasks.addEvent(id, "submitted", { promptId, outputNodes: ["9"] });
    app.bridge.resume(id);
    await app.advance(2000);
    await app.advance(2000);
    await app.done;
    await tick();
    assert.deepEqual(app.views, ["final.png"]);
    assert.deepEqual(app.requests, ["GET /history/p1", "GET /queue", "GET /history/p1", "GET /view"]);
    assert.equal(app.tasks.get(id)?.status, "succeeded");
});

for (const path of ["preset", "workflow"]) test(`${path}：回执之前取消，拿到身份后只中断目标一次；远端响应前保持跟踪`, { timeout: 5000 }, async t => {
    const receipt = Promise.withResolvers<Response>();
    const interrupt = Promise.withResolvers<Response>();
    const app = fixture(t, (url, init) => {
        if (url.pathname === "/prompt") {
            init.signal?.addEventListener("abort", () => receipt.reject(new Error("lost receipt")));
            return receipt.promise;
        }
        if (url.pathname === "/interrupt") return interrupt.promise;
    });
    const owner = path === "preset" ? app.bridge : app.executor;
    const run = path === "preset" ? app.preset() : assert.rejects(app.run());
    await app.submitted;
    app.cancelTask(id);
    app.cancelTask(id);
    assert.deepEqual(app.cancels, []);
    receipt.resolve(Response.json({ prompt_id: promptId }));
    await tick();
    assert.deepEqual(app.cancels, [{ delete: [promptId] }, { prompt_id: promptId }]);
    assert.ok(owner.owns(id));
    interrupt.resolve(Response.json({}));
    await run;
    await tick();
    assert.equal(owner.owns(id), false);
    assert.equal(app.tasks.get(id)?.status, "cancelled");
    assert.deepEqual(app.requests, ["GET /object_info", "POST /prompt", "POST /queue", "POST /interrupt"]);
});

test("取消时服务端始终不回提交 ID，5 秒结束跟踪；无目标绝不发中断", { timeout: 5000 }, async t => {
    const app = fixture(t, (url, init) => {
        if (url.pathname === "/prompt") return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("timeout"))));
    });
    const run = assert.rejects(app.run());
    await app.submitted;
    app.cancelTask(id);
    await app.advance(4999);
    assert.ok(app.executor.owns(id));
    await app.advance(1);
    await run;
    assert.equal(app.executor.owns(id), false);
    assert.deepEqual(app.requests, ["GET /object_info", "POST /prompt"]);
});

test("归档后等待 /free 时取消，迟到的成功与预览不得复活任务或覆盖取消日志", { timeout: 5000 }, async t => {
    const free = Promise.withResolvers<Response>();
    const releasing = Promise.withResolvers<void>();
    const preview = Promise.withResolvers<Response>();
    const app = fixture(t, url => {
        if (url.pathname === "/queue") return Response.json({ queue_running: [], queue_pending: [] });
        if (url.pathname === "/free") { releasing.resolve(); return free.promise; }
        if (url.pathname === "/view" && url.searchParams.get("filename") === "preview.png") return preview.promise;
    });
    app.bridge.setReleaseBeforeRepeat(true);
    const run = assert.rejects(app.run(["9"], "9"));
    await tick();
    app.send("executed", { node: "9", output: image("preview.png") });
    app.send("execution_success", { output: good });
    await releasing.promise;
    app.cancelTask(id);
    free.resolve(Response.json({}));
    await run;
    preview.resolve(new Response(png));
    app.send("kj_preview_override", { image: "aW1n" });
    await tick();
    assert.equal(readWorkflowLivePreview(id), null);
    assert.equal(app.tasks.get(id)?.status, "cancelled");
    assert.deepEqual(app.persistence.listGenerationLogs({ runtimeTaskId: id }).map(log => log.status), ["cancelled"]);
    assert.equal(app.requests.filter(r => r === "POST /free").length, 1);
    assert.ok(!app.events.includes("task.completed") && !app.events.includes("task.failed"));
});

test("看门狗检查队列期间收到新进度不应中断；后续真正停滞时仅中断一次", { timeout: 5000 }, async t => {
    let queries = 0;
    const app = fixture(t, url => {
        if (url.pathname === "/queue" && ++queries === 2) app.send("progress", { value: 1, max: 2 });
        return undefined;
    });
    await app.preset({ stallTimeoutMs: 60_000 });
    await app.submitted;
    await tick();
    await app.advance(60_000);
    assert.equal(app.tasks.get(id)?.status, "running");
    assert.deepEqual(app.cancels, []);
    await app.advance(60_000);
    await app.done;
    await tick();
    assert.equal(app.tasks.get(id)?.status, "failed");
    assert.deepEqual(app.cancels, [{ delete: [promptId] }, { prompt_id: promptId }]);
    assert.equal(app.tasks.events(id).filter(e => e.type === "watchdog_stalled").length, 1);
});

test("WS 提前完成但 history 只有占位符：不跑嵌套重试，后续 VHS 产物只取一次", { timeout: 5000 }, async t => {
    let polls = 0;
    const app = fixture(t, url => {
        if (url.pathname !== "/history/p1") return;
        if (++polls === 1) return Response.json({});
        const outputs = polls === 2 ? {} : polls === 3 ? { "1": { text: ["placeholder"] } } : good;
        return Response.json({ p1: { status, outputs } });
    });
    await app.preset();
    await app.submitted;
    await tick();
    app.send("execution_success");
    await tick();
    assert.equal(polls, 2);
    await app.advance(1500);
    assert.equal(polls, 3);
    assert.deepEqual(app.views, []);
    await app.advance(1500);
    await app.done;
    await tick();
    assert.deepEqual(app.views, ["final.png"]);
    assert.equal(app.tasks.get(id)?.status, "succeeded");
});

test("WS 完成后重复通知不能无限续期，宽限从首次完成起算", { timeout: 5000 }, async t => {
    const app = fixture(t, () => undefined);
    const run = assert.rejects(app.run([]), /完成信号不等于指定分支成功/);
    await tick();
    await app.advance(90_000); // 提交已超过 1 分钟
    app.send("execution_success");
    await tick();
    await app.advance(59_999);
    assert.equal(app.tasks.get(id)?.status, "running");
    app.send("execution_success");
    await app.advance(1500);
    await run;
    assert.equal(app.tasks.get(id)?.status, "failed");
    assert.deepEqual(app.views, []);
});

test("历史回执网络抖动或 JSON 不完整不能触发重提，也不能抢救非指定节点", { timeout: 5000 }, async t => {
    let polls = 0;
    const app = fixture(t, url => {
        if (url.pathname !== "/history/p1") return;
        if (++polls === 1) return new Response(null, { status: 503 });
        if (polls === 2) return new Response("{");
        return Response.json({ p1: { status: { status_str: "error" }, outputs: { "1": image("wrong.png") } } });
    });
    const run = assert.rejects(app.run(), /执行失败/);
    await tick();
    await app.advance(1500);
    await app.advance(1500);
    await run;
    assert.equal(app.requests.filter(r => r === "POST /prompt").length, 1);
    assert.deepEqual(app.views, []);
    assert.equal(app.tasks.get(id)?.status, "failed");
});

test("history 正在请求时收到 WS 成功回执，服务随后离线仍可按回执归档", { timeout: 5000 }, async t => {
    const app = fixture(t, url => {
        if (url.pathname !== "/history/p1") return undefined;
        app.send("execution_success", { output: good });
        throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
    });
    const result = await app.run();
    assert.equal(result.promptId, promptId);
    assert.deepEqual(app.views, ["final.png"]);
    assert.equal(app.tasks.events(id).some(event => event.type === "comfy_offline"), false);
});
