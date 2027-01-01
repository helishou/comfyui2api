import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";
import { setDebugState } from "./debug-mode.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { localEngineApi } from "./local-engines.js";
import { BatchHolds } from "./local-engine-batch-holds.js";
import { CanvasVideoStream } from "./canvas-video-stream.js";
import { telaWorkflowRevision } from "./video-workflow-revision.js";

const listen = (server: http.Server) => new Promise<string>(resolve => server.listen(0, "127.0.0.1", () => {
    resolve("http://127.0.0.1:" + (server.address() as { port: number }).port);
}));
const close = (server: http.Server) => new Promise<void>(resolve => server.close(() => resolve()));
const until = async (check: () => boolean) => {
    for (let i = 0; i < 600; i++) { if (check()) return; await delay(25); }
    assert.fail("condition timed out");
};

test("canvas video stream activates only on consecutive distinct requests and expires after the quiet window", () => {
    let now = 1_000_000;
    const holds = new BatchHolds();
    const stream = new CanvasVideoStream(holds, { COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS: "30000" }, () => now);
    const first = randomUUID(), second = randomUUID(), third = randomUUID();

    assert.equal(stream.noteSubmission(first).active, false, "单条提交不启用隐式持有");
    assert.equal(holds.size, 0);
    assert.equal(stream.noteSubmission(first).submissions, 1, "同一请求回执重放不重复计数");
    assert.equal(stream.noteSubmission(second).active, true, "窗口内第二条不同请求判定为连续提交");
    assert.equal(holds.size, 1);
    assert.equal(stream.noteSubmission(third).submissions, 3);
    assert.equal(stream.noteSubmission(third, { telaContinuation: true }).continuationSubmissions, 1, "Tela 原生视频续接计入连续提交流");
    assert.equal(stream.noteSubmission(third, { telaContinuation: true }).continuationSubmissions, 1, "同一续接请求重放不重复计数");
    stream.noteTerminal();
    assert.equal(stream.status().active, true, "任务终态续期直到静默窗口结束");
    now += 30_000;
    assert.equal(stream.status().active, false);
    assert.equal(stream.status().continuationSubmissions, 0, "静默窗口后续接计数一并过期");
    assert.equal(stream.noteSubmission(randomUUID()).active, false, "静默窗口后重新从单条开始");
});

test("consecutive canvas submissions suppress coordination after across task terminals until hold expiry", async t => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const peerUrl = await listen(peer);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-video-stream-"));
    const previous = process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS;
    process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS = "10000";
    t.after(() => {
        if (previous === undefined) delete process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS;
        else process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS = previous;
    });
    const engine = createEngine({ dirs: { dataDir: root } });
    const api = localEngineApi(engine, process.env);
    const call = (method: string, route: string, input: Record<string, unknown> = {}) => api(method, route, async () => input);
    try {
        await call("PUT", "/api/local-engines/calls", {
            enabled: true, before: { method: "POST", url: `${peerUrl}/before` }, after: { method: "POST", url: `${peerUrl}/after` },
        });
        await api.fireCustomBefore();
        assert.deepEqual(hits, ["/before"]);

        api.noteCanvasVideoSubmission(randomUUID());
        engine.bus.publish({ type: "task.completed", entityId: "clip-1", payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
        await until(() => hits.includes("/after"));
        assert.deepEqual(hits, ["/before", "/after"], "单条提交后的终态仍按原逻辑归还");

        // 引擎归还后，画布连续提交第二段；持有效期内不应反复触发 before/after。
        await api.fireCustomBefore();
        api.noteCanvasVideoSubmission(randomUUID());
        api.noteCanvasVideoSubmission(randomUUID());
        engine.bus.publish({ type: "task.completed", entityId: "clip-2", payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
        await delay(150);
        assert.deepEqual(hits, ["/before", "/after", "/before"], "连续视频提交之间的终态不得触发 after");
        const status = (await call("GET", "/api/local-engines")).body as { canvasVideoStream: { active: boolean; submissions: number } };
        assert.equal(status.canvasVideoStream.active, true);
        assert.equal(status.canvasVideoStream.submissions, 3, "静默窗口内的三次不同画布请求都可见");

        await until(() => hits.length === 4);
        assert.deepEqual(hits, ["/before", "/after", "/before", "/after"], "静默窗口结束后只归还一次");
        const idle = (await call("GET", "/api/local-engines")).body as { canvasVideoStream: { active: boolean } };
        assert.equal(idle.canvasVideoStream.active, false);
    } finally {
        api.disposeCustomCalls();
        engine.close();
        await close(peer);
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("HTTP video submissions with canvas request IDs expose consecutive stream status without counting dry runs", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-video-http-"));
    const previous = process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS;
    process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS = "10000";
    t.after(() => {
        if (previous === undefined) delete process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS;
        else process.env.COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS = previous;
    });
    const upstream = http.createServer((req, res) => {
        const json = (data: unknown, code = 200) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
        if (req.url === "/v1/models") return json({ data: [{ id: "checkpoint.safetensors", capabilities: { video: true } }] });
        if (req.url === "/health") return json({ ok: true, ready: true });
        return json({});
    });
    const upstreamUrl = await listen(upstream);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, tela: { url: upstreamUrl, model: "checkpoint.safetensors" } });
    setDebugState(engine, { enabled: true });
    const { name: wf } = await engine.workflows.upload("canvas-stream.json", {
        "1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
        "4": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "out" } },
    });
    const preset = telaPresetId(wf);
    saveTelaPreset(engine.settings, { id: preset, title: "fixture", sourceWorkflow: wf, defaults: {}, checkpoint: "checkpoint.safetensors", loras: [] }, []);
    const gateway = createEngineServer(engine, { allowLocalEngineControl: true });
    const base = await listen(gateway);
    t.after(async () => {
        engine.close();
        gateway.closeAllConnections();
        upstream.closeAllConnections();
        await Promise.all([close(gateway), close(upstream)]);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const post = (body: Record<string, unknown>, requestId?: string) => fetch(base + "/v1/videos", {
        method: "POST", headers: { "content-type": "application/json", ...(requestId ? { "x-canvas-video-request-id": requestId } : {}) },
        body: JSON.stringify({ model: preset, prompt: "authored", ...body }),
    });
    const status = async () => (await (await fetch(base + "/api/local-engines")).json()) as { canvasVideoStream: { active: boolean; submissions: number } };

    const first = randomUUID(), second = randomUUID();
    assert.equal((await post({ dry_run: true }, first)).status, 200);
    assert.equal((await status()).canvasVideoStream.submissions, 0, "dry_run 不登记连续提交");

    const firstReceipt = await post({}, first);
    assert.equal(firstReceipt.status, 200, await firstReceipt.clone().text());
    assert.equal((await status()).canvasVideoStream.active, false);
    assert.equal((await status()).canvasVideoStream.submissions, 1);
    assert.ok([200, 202].includes((await post({}, first)).status), "同请求回执重放");
    assert.equal((await status()).canvasVideoStream.submissions, 1);
    const firstDetail = await (await fetch(base + `/api/runs/task:${(await firstReceipt.json()).id as string}`)).json() as { canvasVideoStream?: { consecutive: boolean; mode: string } };
    assert.deepEqual(firstDetail.canvasVideoStream, { consecutive: false, mode: "video" }, "plain canvas submission records its auto format for task detail");

    const secondReceipt = await post({}, second);
    assert.equal(secondReceipt.status, 200, await secondReceipt.clone().text());
    const stream = (await status()).canvasVideoStream;
    assert.equal(stream.active, true);
    assert.equal(stream.submissions, 2);
    assert.equal(stream.gapMs, 10_000);
    const secondDetail = await (await fetch(base + `/api/runs/task:${(await secondReceipt.json()).id as string}`)).json() as { canvasVideoStream?: { consecutive: boolean; mode: string } };
    assert.deepEqual(secondDetail.canvasVideoStream, { consecutive: true, mode: "latent" }, "consecutive submission records latent auto format");
    assert.equal((await post({}, undefined)).status, 200, "非画布来源不参与连续提交识别");
    assert.equal((await status()).canvasVideoStream.submissions, 2);
});

test("pinned Tela native continuation is tracked as part of the canvas consecutive video stream", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-video-tela-continuation-"));
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const json = (data: unknown, code = 200) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
        if (req.url === "/v1/models") return json({ data: [{ id: "checkpoint.safetensors", capabilities: { video: true } }] });
        if (req.url === "/health") return json({ ok: true, ready: true });
        if (req.method === "POST" && req.url === "/v1/videos") {
            const chunks: Buffer[] = [];
            req.on("data", chunk => chunks.push(Buffer.from(chunk)));
            req.on("end", () => { upstreamBodies.push(Buffer.concat(chunks).toString("utf8")); json({ id: "stub-remote-task", status: "queued" }); });
            return;
        }
        return json({ id: "stub-remote-task", status: "queued" });
    });
    const upstreamUrl = await listen(upstream);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, tela: { url: upstreamUrl, model: "checkpoint.safetensors" } });
    const preset = telaPresetId("tela-continuation-stream");
    saveTelaPreset(engine.settings, { id: preset, title: "fixture", sourceWorkflow: "tela-continuation-stream", defaults: {}, checkpoint: "checkpoint.safetensors", loras: [] }, []);
    const pinned = telaWorkflowRevision(saveTelaPreset(engine.settings, { id: preset, title: "fixture", sourceWorkflow: "tela-continuation-stream", defaults: {}, checkpoint: "checkpoint.safetensors", loras: [] }, []), upstreamUrl, false)!;
    assert.match(pinned, /^v1:[a-f0-9]{64}$/);
    const gateway = createEngineServer(engine, { allowLocalEngineControl: true });
    const base = await listen(gateway);
    t.after(async () => {
        engine.close();
        gateway.closeAllConnections();
        upstream.closeAllConnections();
        await Promise.all([close(gateway), close(upstream)]);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const bytes = Buffer.from("selected archived predecessor mp4");
    const sourceVideo = `data:video/mp4;base64,${bytes.toString("base64")}`;
    const continuation = { mode: "video", save_latent: false, source_frames: 39, source_video: sourceVideo,
        source_sha256: createHash("sha256").update(bytes).digest("hex") };
    const status = async () => (await (await fetch(base + "/api/local-engines")).json()) as { canvasVideoStream: { active: boolean; submissions: number; continuationSubmissions: number; lastContinuationAt?: number } };
    const first = randomUUID(), second = randomUUID();
    const post = (pathname: string, body: Record<string, unknown>, requestId?: string) => fetch(base + pathname, {
        method: "POST", headers: { "content-type": "application/json", ...(requestId ? { "x-canvas-video-request-id": requestId } : {}) },
        body: JSON.stringify({ model: preset, prompt: "authored next shot", seconds: 5, executionOnly: true, ...body }),
    });
    // dry run and unpinned requests do not enter the stream.
    assert.equal((await post("/v1/videos/pinned-continuation", { expected_workflow_revision: pinned, dry_run: true, continuation }, randomUUID())).status, 200);
    assert.equal((await status()).canvasVideoStream.submissions, 0);
    assert.equal((await post("/v1/videos/continuation", { continuation }, randomUUID())).status, 409);
    assert.equal((await status()).canvasVideoStream.submissions, 0);

    const firstReceipt = await post("/v1/videos/pinned-continuation", { expected_workflow_revision: pinned, continuation }, first);
    assert.equal(firstReceipt.status, 200, await firstReceipt.clone().text());
    assert.equal((await status()).canvasVideoStream.active, false);
    assert.equal((await status()).canvasVideoStream.continuationSubmissions, 1);
    assert.equal(upstreamBodies.length, 1);
    assert.equal(JSON.stringify(upstreamBodies[0]).includes(bytes.toString("base64")) ? 1 : 0, 1, "native extend carries the archived prefix");
    assert.equal((engine.tasks.get((await firstReceipt.json()).id as string)?.params as { telaVideoContinuation?: { prefixFrames?: number } } | undefined)?.telaVideoContinuation?.prefixFrames, 39);

    const secondReceipt = await post("/v1/videos/pinned-continuation", { expected_workflow_revision: pinned, continuation }, second);
    assert.equal(secondReceipt.status, 200, await secondReceipt.clone().text());
    const stream = (await status()).canvasVideoStream;
    assert.equal(stream.active, true, "连续 Tela 续接提交激活隐式批次持有");
    assert.equal(stream.submissions, 2);
    assert.equal(stream.continuationSubmissions, 2);
    assert.equal(stream.lastContinuationAt !== undefined, true);
    assert.ok([200, 202].includes((await post("/v1/videos/pinned-continuation", { expected_workflow_revision: pinned, continuation }, second)).status), "同请求回执重放");
    assert.equal((await status()).canvasVideoStream.continuationSubmissions, 2);
});
