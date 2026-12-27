import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createEngine } from "./engine.js";
import { localEngineApi } from "./local-engines.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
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

async function until(check: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await delay(25);
    }
    throw new Error("condition timed out");
}

test("batch hold suppresses coordination after across sequential terminals until the last hold releases", async () => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => {
        hits.push(String(req.url));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, detail: "done" }));
    });
    const peerUrl = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-batch-hold-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const api = localEngineApi(engine, {});
    const call = (method: string, route: string, input: Record<string, unknown> = {}) =>
        api(method, route, async () => input);

    try {
        await call("PUT", "/api/local-engines/calls", {
            enabled: true,
            before: { method: "POST", url: `${peerUrl}/before` },
            after: { method: "POST", url: `${peerUrl}/after` },
        });
        await api.fireCustomBefore();
        assert.deepEqual(hits, ["/before"]);

        assert.equal((await call("POST", "/api/local-engines/calls/batch-hold", {})).status, 400);
        assert.equal((await call("POST", "/api/local-engines/calls/batch-hold", { id: "p1", ttlMs: 100 })).status, 400);
        assert.equal((await call("POST", "/api/local-engines/calls/batch-hold/release", {})).status, 400);

        assert.deepEqual((await call("POST", "/api/local-engines/calls/batch-hold", { id: "parent-a", ttlMs: 60_000 })).body, { ok: true, holds: 1 });
        assert.deepEqual((await call("POST", "/api/local-engines/calls/batch-hold", { id: "parent-b" })).body, { ok: true, holds: 2 });

        for (let i = 0; i < 3; i++) {
            engine.bus.publish({ type: "task.completed", entityId: `job-${i}`, payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
            await sleep(20);
        }
        await sleep(60);
        assert.deepEqual(hits, ["/before"], "批次持有期间连续段终态不得触发归还停止或 after");

        assert.deepEqual((await call("POST", "/api/local-engines/calls/batch-hold/release", { id: "parent-a" })).body, { ok: true, holds: 1 });
        await sleep(50);
        assert.deepEqual(hits, ["/before"], "仍有一批未释放时不得触发 after");

        assert.deepEqual((await call("POST", "/api/local-engines/calls/batch-hold/release", { id: "parent-b" })).body, { ok: true, holds: 0 });
        await until(() => hits.includes("/after"));
        assert.deepEqual(hits, ["/before", "/after"], "全部批次持有释放后立即完成一次资源归还");
        const status = (await call("GET", "/api/local-engines")).body as { callsHandoff: { state: string } };
        assert.equal(status.callsHandoff.state, "idle");
    } finally {
        api.disposeCustomCalls();
        engine.close();
        await close(peer);
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("prepareGeneration waits out coordination Tela exit and restarts it without 409 even when onDemand is off", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-coord-wait-"));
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
process.on("SIGTERM", () => { if (!closing) { closing = true; setTimeout(() => process.exit(0), 400); } });
http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: !closing, ready: !closing, jobs_queued: 0, jobs_in_progress: 0 }));
}).listen(port, "127.0.0.1");
`;
    await fs.writeFile(path.join(root, "serve"), script);
    const peer = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    const peerUrl = await listen(peer);

    const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        COMFYUI2API_LAUNCH_TELA_EXE: telaExe,
        COMFYUI2API_LAUNCH_TIMEOUT_MS: "15000",
        COMFYUI2API_FRESH_ENGINE_GUARD_MS: "0",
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

    const firstRelease = await api.prepareGeneration("tela", telaUrl, true, true, new AbortController().signal);
    firstRelease();

    // 本地任务终态触发协调归还：旧实例收到 SIGTERM 后延迟 400ms 退出。
    engine.bus.publish({ type: "task.completed", entityId: "job-coord-1", payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
    await until(async () => {
        const body = (await call("GET", "/api/local-engines")).body as { data: Array<{ driver: string; phase: string }> };
        return body.data.find(row => row.driver === "tela")?.phase === "stopping";
    });

    // 协调退出尚未完成时提交下一段（onDemand 关闭也应自动重启）：不得返回 409 local_engine_stopping。
    const releaseNext = await api.prepareGeneration("tela", telaUrl, true, false, new AbortController().signal);
    releaseNext();
    const pids = (await fs.readFile(path.join(root, "tela.pids"), "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(pids.length, 2, "旧协调退出实例结束后应重启新实例承载下一段");
    const status = (await call("GET", "/api/local-engines")).body as { data: Array<{ driver: string; phase: string }> };
    assert.equal(status.data.find(row => row.driver === "tela")?.phase, "online");
});

test("shared hold renewal and abandoned expiry wake ordinary settlement without another task event", async () => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const peerUrl = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-hold-expiry-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const a = localEngineApi(engine, {}), b = localEngineApi(engine, {});
    const hold = (id: string) => a("POST", "/api/local-engines/calls/batch-hold", async () => ({ id, ttlMs: 10_000 }));
    try {
        await a("PUT", "/api/local-engines/calls", async () => ({
            enabled: true, before: { method: "POST", url: peerUrl + "/before" }, after: { method: "POST", url: peerUrl + "/after" },
        }));
        await a.fireCustomBefore();
        await hold("abandoned"); await hold("renewed");
        engine.bus.publish({ type: "task.completed", entityId: "terminal", payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
        assert.deepEqual(hits, ["/before"]);
        await delay(3000);
        assert.deepEqual((await hold("renewed")).body, { ok: true, holds: 2 });
        a.disposeCustomCalls(); // disposing one gateway must not clear another's lease barrier
        await delay(7500);
        assert.deepEqual(hits, ["/before"]);
        await until(() => hits.includes("/after"));
        assert.deepEqual(hits, ["/before", "/after"]);
    } finally {
        a.disposeCustomCalls(); b.disposeCustomCalls(); engine.close();
        await close(peer); await fs.rm(root, { recursive: true, force: true });
    }
});

test("explicit remote preparations and terminal receipts never use the local resource lane", async () => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const peerUrl = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-remote-scope-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const a = localEngineApi(engine, {});
    try {
        await a("PUT", "/api/local-engines/calls", async () => ({
            enabled: true, before: { method: "POST", url: peerUrl + "/before" }, after: { method: "POST", url: peerUrl + "/after" },
        }));
        for (const driver of ["comfyui", "tela"] as const) {
            const release = await a.prepareGeneration(driver, "http://remote.example.invalid", true, true, new AbortController().signal);
            release();
        }
        assert.deepEqual(hits, []);
        await a.fireCustomBefore();
        const remote = engine.tasks.create("remote", "workflow", {}, {});
        engine.tasks.update(remote.id, { status: "running", executor: "comfyui" });
        engine.tasks.addEvent(remote.id, "engine_resource.remote", { driver: "comfyui" });
        const done = engine.tasks.create("remote-done", "tela:video", {}, {});
        engine.tasks.update(done.id, { status: "succeeded", executor: "tela" });
        engine.tasks.addEvent(done.id, "submitted", { provider: "tela", origin: "http://remote.example.invalid/v1/videos" });
        engine.bus.publish({ type: "task.completed", entityId: done.id, payload: {} });
        await delay(50);
        assert.deepEqual(hits, ["/before"]);
        engine.bus.publish({ type: "task.completed", entityId: "local-done", payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
        await until(() => hits.includes("/after"));
        assert.deepEqual(hits, ["/before", "/after"], "a proved remote running task cannot prevent a local batch return");
    } finally {
        a.disposeCustomCalls(); engine.close();
        await close(peer); await fs.rm(root, { recursive: true, force: true });
    }
});
