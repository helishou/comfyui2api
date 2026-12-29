import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createEngine } from "./engine.js";
import { localEngineApi } from "./local-engines.js";

const close = (server: http.Server) => new Promise<void>(resolve => server.close(() => resolve()));

async function listen(server: http.Server) {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function freeUrl() {
    const server = http.createServer();
    const url = await listen(server);
    await close(server);
    return url;
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await delay(25);
    }
    throw new Error("condition timed out");
}

// 复现 2026-12-24 14:44 那次：受管进程刚起来 < 60 s 就跑到任务终态，stop() 的
// local_engine_starting 闸门把协调归还拒掉，after 再没事件来重试、一直挂着。
// 修好后应按闸门剩余时间自动重试，闸一过就停进程并补发 after。
for (const terminal of ["succeeded", "failed"] as const) {
test(`settlement retried after the fresh-engine guard (${terminal}) instead of leaving after pending`, async t => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => {
        hits.push(String(req.url));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, detail: "done" }));
    });
    const peerUrl = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-settle-retry-"));
    const telaUrl = await freeUrl();
    const comfyUrl = await freeUrl();
    const telaExe = path.join(root, process.platform === "win32" ? "tela.exe" : "tela");
    await fs.copyFile(process.execPath, telaExe);
    if (process.platform !== "win32") await fs.chmod(telaExe, 0o755);
    const script = `
const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--listen") + 1].split(":").at(-1));
fs.appendFileSync(path.join(__dirname, "tela.pids"), process.pid + "\\n");
let closing = false;
process.on("SIGTERM", () => { if (!closing) { closing = true; setTimeout(() => process.exit(0), 300); } });
http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: !closing, ready: !closing, jobs_queued: 0, jobs_in_progress: 0 }));
}).listen(port, "127.0.0.1");
`;
    await fs.writeFile(path.join(root, "serve"), script);

    const guardMs = 2000;
    const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        COMFYUI2API_LAUNCH_TELA_EXE: telaExe,
        COMFYUI2API_LAUNCH_TIMEOUT_MS: "15000",
        COMFYUI2API_FRESH_ENGINE_GUARD_MS: String(guardMs),
    };
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl, tela: { url: `${telaUrl}/v1` } });
    const api = localEngineApi(engine, testEnv);
    t.after(async () => {
        api.disposeCustomCalls();
        const pids = (await fs.readFile(path.join(root, "tela.pids"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
        for (const pid of pids) { try { process.kill(Number(pid), "SIGKILL"); } catch { /* already exited */ } }
        engine.close();
        await close(peer);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    const call = (method: string, route: string, input: Record<string, unknown> = {}) =>
        api(method, route, async () => input);
    await call("PUT", "/api/local-engines/calls", {
        enabled: true,
        before: { method: "POST", url: `${peerUrl}/before` },
        after: { method: "POST", url: `${peerUrl}/after` },
    });

    const release = await api.prepareGeneration("tela", telaUrl, true, true, new AbortController().signal);
    release();
    assert.deepEqual(hits, ["/before"], "prepareGeneration 应已触发 before");
    const pids = (await fs.readFile(path.join(root, "tela.pids"), "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(pids.length, 1);

    // 任务在闸门内终态：此刻不得停进程、不得发 after。
    engine.bus.publish({ type: terminal === "failed" ? "task.failed" : "task.completed", entityId: "job-guard-1", payload: { kind: "tela:video", executor: "tela", status: terminal } });
    await delay(Math.min(800, guardMs / 2));
    assert.deepEqual(hits, ["/before"], "刚启动的进程在闸门内不得被协调归还停掉");

    // 闸门过去后应自动重试：停掉受管进程（SIGTERM → 300ms 退出）再补发 after。
    await until(() => hits.includes("/after"), guardMs + 8000);
    assert.deepEqual(hits, ["/before", "/after"]);
    const status = (await call("GET", "/api/local-engines")).body as { callsHandoff: { state: string }, data: Array<{ driver: string; phase: string }> };
    assert.equal(status.callsHandoff.state, "idle");
    assert.notEqual(status.data.find(row => row.driver === "tela")?.phase, "online", "重试归还后受管进程应已停止");
});
}

test("workflow terminal event with minimal payload still triggers after once the batch is idle", async t => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => {
        hits.push(String(req.url));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
    });
    const peerUrl = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-settle-workflow-"));
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: await freeUrl(), tela: { url: await freeUrl() } });
    const api = localEngineApi(engine, { ...process.env });
    t.after(async () => {
        api.disposeCustomCalls();
        engine.close();
        await close(peer);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await api("PUT", "/api/local-engines/calls", async () => ({
        enabled: true,
        before: { method: "POST", url: `${peerUrl}/before` },
        after: { method: "POST", url: `${peerUrl}/after` },
    }));
    await api.fireCustomBefore();
    assert.deepEqual(hits, ["/before"]);

    // 同批里 ComfyUI 工作流先跑着，Tela 任务先结束：结算被 busy 挡住。
    const workflow = engine.tasks.create("workflow", {}, {});
    engine.tasks.update(workflow.id, { status: "running", executor: "comfyui" });
    const telaTask = engine.tasks.create("tela:video", {}, {});
    engine.tasks.update(telaTask.id, { status: "succeeded", executor: "tela" });
    engine.bus.publish({ type: "task.completed", entityId: telaTask.id, payload: engine.tasks.get(telaTask.id)! });
    await delay(100);
    assert.deepEqual(hits, ["/before"], "同批工作流仍在跑时不应归还");

    // 真实 WorkflowExecutor 只发 finalResult 作为 payload（无 status/executor）：仍需按持久化任务行结算。
    engine.tasks.update(workflow.id, { status: "succeeded", result: { phase: "complete", media: [] } });
    engine.bus.publish({ type: "task.completed", entityId: workflow.id, payload: { phase: "complete", media: [] } });
    await until(() => hits.includes("/after"), 5000);
    assert.deepEqual(hits, ["/before", "/after"]);
});

test("temporary unknown native queue after a terminal is rechecked without new submissions", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-settle-unknown-"));
    const telaUrl = await freeUrl(), comfyUrl = await freeUrl();
    const exe = path.join(root, process.platform === "win32" ? "tela.exe" : "tela");
    if (process.platform === "win32") await fs.copyFile(process.execPath, exe);
    else await fs.symlink(process.execPath, exe);
    const script = `
const fs = require("node:fs"), http = require("node:http");
const args = process.argv.slice(2), port = Number(args[args.indexOf("--listen") + 1].split(":").at(-1));
fs.writeFileSync("pid", String(process.pid));
http.createServer((req, res) => {
    const unknown = fs.existsSync("unknown"), busy = fs.existsSync("busy");
    if (unknown) fs.appendFileSync("unknown-probes", "1\\n");
    if (busy) fs.appendFileSync("busy-probes", "1\\n");
    res.end(JSON.stringify({ ok: true, ready: true, ...(unknown ? {} : { jobs_queued: busy ? 1 : 0, jobs_in_progress: 0 }) }));
}).listen(port, "127.0.0.1");
`;
    await fs.writeFile(path.join(root, "serve"), script);
    const hits: string[] = [];
    const peer = http.createServer((req, res) => { hits.push(req.url!); res.end("{}"); });
    const peerUrl = await listen(peer);
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl, tela: { url: telaUrl + "/v1" } });
    const api = localEngineApi(engine, { ...process.env, COMFYUI2API_LAUNCH_TELA_EXE: exe,
        COMFYUI2API_LAUNCH_TIMEOUT_MS: "7000", COMFYUI2API_FRESH_ENGINE_GUARD_MS: "0" });
    t.after(async () => {
        api.disposeCustomCalls();
        const pid = Number(await fs.readFile(path.join(root, "pid"), "utf8").catch(() => ""));
        if (pid > 0) try { process.kill(pid); } catch {}
        engine.close(); await close(peer);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    await api("PUT", "/api/local-engines/calls", async () => ({ enabled: true,
        before: { method: "POST", url: peerUrl + "/before" }, after: { method: "POST", url: peerUrl + "/after" } }));
    const release = await api.prepareGeneration("tela", telaUrl, true, true, new AbortController().signal);
    release();
    await fs.writeFile(path.join(root, "unknown"), "");
    const task = engine.tasks.create("tela:video", {}, {});
    engine.tasks.update(task.id, { status: "succeeded", executor: "tela" });
    engine.bus.publish({ type: "task.completed", entityId: task.id, payload: engine.tasks.get(task.id)! });
    await until(async () => (await fs.readFile(path.join(root, "unknown-probes"), "utf8").catch(() => "")).length > 0);
    assert.deepEqual(hits, ["/before"]);
    // No event will be published on queue recovery. Busy must also never authorize exit.
    await fs.writeFile(path.join(root, "busy"), "");
    await fs.unlink(path.join(root, "unknown"));
    await until(async () => (await fs.readFile(path.join(root, "busy-probes"), "utf8").catch(() => "")).length > 0);
    assert.deepEqual(hits, ["/before"]);
    await fs.unlink(path.join(root, "busy"));
    await until(() => hits.includes("/after"), 6000);
    assert.deepEqual(hits, ["/before", "/after"]);
    assert.equal(engine.tasks.list().length, 1);
});

test("successful before followed by abort before any task row returns exactly once", async t => {
    const controller = new AbortController();
    const hits: string[] = [];
    const peer = http.createServer((req, res) => {
        hits.push(req.url!);
        if (req.url === "/before") controller.abort(new Error("cancelled before readiness"));
        res.end("{}");
    });
    const peerUrl = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-settle-before-abort-"));
    const telaUrl = await freeUrl();
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: await freeUrl(), tela: { url: telaUrl } });
    const api = localEngineApi(engine, {});
    t.after(async () => {
        api.disposeCustomCalls();
        engine.close(); await close(peer);
        await fs.rm(root, { recursive: true, force: true });
    });
    await api("PUT", "/api/local-engines/calls", async () => ({
        enabled: true, before: { method: "POST", url: peerUrl + "/before" }, after: { method: "POST", url: peerUrl + "/after" },
    }));
    await assert.rejects(api.prepareGeneration("tela", telaUrl, true, true, controller.signal), /cancelled before readiness/);
    assert.equal(engine.tasks.list().length, 0);
    await until(() => hits.includes("/after"));
    assert.deepEqual(hits, ["/before", "/after"]);
});
