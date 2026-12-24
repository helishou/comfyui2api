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
test("settlement retried after the fresh-engine guard instead of leaving after pending", async t => {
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
    engine.bus.publish({ type: "task.completed", entityId: "job-guard-1", payload: { kind: "tela:video", executor: "tela", status: "succeeded" } });
    await delay(Math.min(800, guardMs / 2));
    assert.deepEqual(hits, ["/before"], "刚启动的进程在闸门内不得被协调归还停掉");

    // 闸门过去后应自动重试：停掉受管进程（SIGTERM → 300ms 退出）再补发 after。
    await until(() => hits.includes("/after"), guardMs + 8000);
    assert.deepEqual(hits, ["/before", "/after"]);
    const status = (await call("GET", "/api/local-engines")).body as { callsHandoff: { state: string }, data: Array<{ driver: string; phase: string }> };
    assert.equal(status.callsHandoff.state, "idle");
    assert.notEqual(status.data.find(row => row.driver === "tela")?.phase, "online", "重试归还后受管进程应已停止");
});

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
