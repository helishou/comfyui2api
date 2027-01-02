import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { listTelaPresets, saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";

async function open(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
}
import { once } from "node:events";

/** Minimal Tela stub that can hold a task in running state until released by the test. */
function stubTela(label: string, checkpoint: string) {
    const submitted: Array<Record<string, unknown>> = [];
    const polls: string[] = [];
    let held = false;
    const server = http.createServer(async (req, res) => {
        res.setHeader("content-type", "application/json");
        const url = req.url ?? "";
        if (url === "/health") return res.end(JSON.stringify({ ok: true, ready: true, version: "0.6.3", jobs_queued: 0, jobs_in_progress: held ? 1 : 0, vram_free_mb: 20000 }));
        if (url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: checkpoint, family: label, capabilities: { video: true, audio: true, image: true } }] }));
        if (url === "/v1/videos" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk as Buffer);
            const text = Buffer.concat(chunks).toString("utf8").trim();
            submitted.push(text.startsWith("{") ? JSON.parse(text) : { raw: text });
            return res.writeHead(202).end(JSON.stringify({ id: `${label}-task-${submitted.length}`, status: "queued" }));
        }
        if (/^\/v1\/videos\/[^/]+\/content$/.test(url)) {
            res.setHeader("content-type", "video/mp4");
            return res.end(Buffer.from("000000206674797069736f6d0000020069736f6d69736f320000000000000000", "hex"));
        }
        if (/^\/v1\/videos\/[^/]+$/.test(url)) {
            polls.push(url);
            return res.end(JSON.stringify({ id: `${label}-task-${submitted.length}`, status: held ? "running" : "completed", progress: held ? 5 : 100 }));
        }
        res.statusCode = 404;
        res.end("{}");
    });
    return { server, submitted, polls, hold: () => { held = true; }, release: () => { held = false; } };
}

async function waitFor(check: () => boolean, describe?: () => string, timeoutMs = 8000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 60)); }
    throw new Error("condition not met within timeout" + (describe ? ": " + describe() : ""));
}

async function boot(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-gpu-serial-"));
    const h3Stub = stubTela("h3", "h3-checkpoint.safetensors");
    const magiStub = stubTela("magi2", "model.safetensors.index.json");
    const h3Url = await open(h3Stub.server);
    const magiUrl = await open(magiStub.server);
    const saved = { COMFYUI2API_TELA_URL: process.env.COMFYUI2API_TELA_URL, COMFYUI2API_LAUNCH_ON_DEMAND: process.env.COMFYUI2API_LAUNCH_ON_DEMAND };
    process.env.COMFYUI2API_TELA_URL = h3Url;
    process.env.COMFYUI2API_LAUNCH_ON_DEMAND = "0";
    const dirs = { dataDir: dir, workflowsDir: path.join(dir, "workflows"), mediaDir: path.join(dir, "media") };
    const engine = createEngine({ dirs, tela: { url: h3Url }, telaMagi: { url: magiUrl, model: "model.safetensors.index.json", autostart: false } });
    const server = createEngineServer(engine, { token: "owner" });
    const base = await open(server);
    t.after(async () => {
        await close(server);
        engine.close();
        await close(h3Stub.server);
        await close(magiStub.server);
        if (saved.COMFYUI2API_TELA_URL === undefined) delete process.env.COMFYUI2API_TELA_URL; else process.env.COMFYUI2API_TELA_URL = saved.COMFYUI2API_TELA_URL;
        if (saved.COMFYUI2API_LAUNCH_ON_DEMAND === undefined) delete process.env.COMFYUI2API_LAUNCH_ON_DEMAND; else process.env.COMFYUI2API_LAUNCH_ON_DEMAND = saved.COMFYUI2API_LAUNCH_ON_DEMAND;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const surface = "fixture-h3.json";
    const h3Id = telaPresetId(surface);
    const magiId = "tela-magi2-preset-" + "b1".repeat(12);
    saveTelaPreset(engine.settings, {
        id: magiId, title: "MAGI-2 fixture", sourceWorkflow: "AIwood-MAGI2/model.safetensors.index.json", family: "magi2",
        defaults: { size: "608x352", seconds: 1, fps: 12.5, steps: 8 }, frameSlots: [], loras: [],
        checkpoint: "model.safetensors.index.json", sourceCheckpoints: ["model.safetensors.index.json"],
    }, []);
    saveTelaPreset(engine.settings, {
        id: h3Id, title: "H3 fixture", sourceWorkflow: surface,
        defaults: { size: "864x480", seconds: 5, steps: 8 }, frameSlots: [], loras: [],
        checkpoint: "h3-checkpoint.safetensors", sourceCheckpoints: ["h3-checkpoint.safetensors"],
    }, listTelaPresets(engine.settings));
    const submit = (workflow: string) => fetch(`${base}/v1/videos`, {
        method: "POST", headers: { authorization: "Bearer owner", "content-type": "application/json" },
        body: JSON.stringify({ model: workflow, prompt: "a quiet chamber" }),
    }).then(async response => ({ status: response.status, body: await response.json() as { id?: string } }));
    return { engine, h3Id, magiId, submit, h3Stub, magiStub };
}

test("MAGI-2 waits for a running H3 job on the same GPU", async t => {
    const ctx = await boot(t);
    ctx.h3Stub.hold();
    const first = await ctx.submit(ctx.h3Id);
    assert.equal(first.status, 200);
    await waitFor(() => ctx.h3Stub.submitted.length === 1 && ctx.engine.tasks.get(first.body.id!)?.status === "running",
        () => JSON.stringify({ sub: ctx.h3Stub.submitted.length, task: ctx.engine.tasks.get(first.body.id!), events: ctx.engine.tasks.events(first.body.id!) }));
    let secondResponse: Awaited<ReturnType<typeof ctx.submit>> | undefined;
    const second = ctx.submit(ctx.magiId).then(value => { secondResponse = value; return value; });
    // Even after the first task's polling has started, MAGI-2 must not submit concurrently.
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(ctx.magiStub.submitted.length, 0, "MAGI-2 submitted while H3 was still running");
    assert.equal(secondResponse, undefined);
    ctx.h3Stub.release();
    await waitFor(() => ctx.engine.tasks.get(first.body.id!)?.status === "succeeded",
        () => JSON.stringify({ task: ctx.engine.tasks.get(first.body.id!), events: ctx.engine.tasks.events(first.body.id!), polls: ctx.h3Stub.polls.length }));
    const magiDone = await second;
    assert.equal(magiDone.status, 200);
    await waitFor(() => ctx.magiStub.submitted.length === 1);
    assert.equal(ctx.h3Stub.submitted.length, 1);
});

test("H3 waits for a running MAGI-2 job on the same GPU", async t => {
    const ctx = await boot(t);
    ctx.magiStub.hold();
    const first = await ctx.submit(ctx.magiId);
    assert.equal(first.status, 200);
    await waitFor(() => ctx.magiStub.submitted.length === 1 && ctx.engine.tasks.get(first.body.id!)?.status === "running",
        () => JSON.stringify({ sub: ctx.magiStub.submitted.length, task: ctx.engine.tasks.get(first.body.id!), events: ctx.engine.tasks.events(first.body.id!) }));
    let secondResponse: Awaited<ReturnType<typeof ctx.submit>> | undefined;
    const second = ctx.submit(ctx.h3Id).then(value => { secondResponse = value; return value; });
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.equal(ctx.h3Stub.submitted.length, 0, "H3 submitted while MAGI-2 was still running");
    assert.equal(secondResponse, undefined);
    ctx.magiStub.release();
    await waitFor(() => ctx.engine.tasks.get(first.body.id!)?.status === "succeeded",
        () => JSON.stringify({ task: ctx.engine.tasks.get(first.body.id!), events: ctx.engine.tasks.events(first.body.id!), polls: ctx.magiStub.polls.length }));
    const h3Done = await second;
    assert.equal(h3Done.status, 200);
    await waitFor(() => ctx.h3Stub.submitted.length === 1);
    assert.equal(ctx.magiStub.submitted.length, 1);
});
