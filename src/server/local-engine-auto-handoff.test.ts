import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after } from "node:test";
import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

const roots: string[] = [];
after(async () => {
    for (const root of roots) await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const listen = (server: http.Server) => new Promise<string>(done => server.listen(0, "127.0.0.1",
    () => done("http://127.0.0.1:" + (server.address() as { port: number }).port)));
const close = (server: http.Server) => new Promise<void>(done => server.close(() => done()));
async function freeAddress() { const s = http.createServer(); const url = await listen(s); await close(s); return url; }
async function waitFor<T>(fn: () => Promise<T>) {
    for (let attempt = 0; attempt < 400; attempt++) {
        const result = await fn();
        if (result) return result;
        await sleep(25);
    }
    throw Error("fixture did not settle");
}

const processCode = String.raw`
const http = require("node:http");
const fs = require("node:fs");
const tela = require("node:path").basename(process.argv[1]) === "serve";
const name = tela ? "tela" : "comfyui", args = process.argv.slice(2), opt = k => args[args.indexOf(k) + 1];
const port = Number(tela ? opt("--listen").split(":").at(-1) : opt("--port"));
const exists = k => fs.existsSync(name + "." + k), log = k => fs.appendFileSync(name + "." + k, "1\n");
fs.writeFileSync(name + ".pid", String(process.pid));
log("starts");
const server = http.createServer((req, res) => {
    const json = body => res.end(JSON.stringify(body)), ready = exists("ready"), busy = exists("busy");
    if (req.url === "/system_stats") return ready ? json({ system: {}, devices: [] }) : res.writeHead(503).end();
    if (req.url === "/health") return json({ ok: true, ready, jobs_queued: busy ? 1 : 0, jobs_in_progress: 0 });
    if (req.url === "/queue") return json({ queue_pending: [], queue_running: [] });
    if (req.method === "POST" && (req.url === "/v1/videos" || req.url === "/prompt")) {
        log("submit"); req.resume(); return json(tela ? { id: "v1" } : { prompt_id: "p1" });
    }
    if (tela) return json({ status: "in_progress" });
    return json({});
});
if (exists("delayexit")) process.once("SIGTERM", () => { log("term"); server.close(); setTimeout(() => process.exit(0), 500); });
server.listen(port, "127.0.0.1");
setTimeout(() => process.exit(0), 120_000).unref();
`;

async function setup(t: import("node:test").TestContext, handoffTimeoutMs = 10_000) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "local-auto-handoff-")); roots.push(root);
    const comfy = await freeAddress(), tela = await freeAddress();
    const exe = path.join(root, process.platform === "win32" ? "tela.exe" : "tela");
    await fs.copyFile(process.execPath, exe);
    if (process.platform !== "win32") await fs.chmod(exe, 0o755);
    for (const file of ["main.py", "serve"]) await fs.writeFile(path.join(root, file), processCode);
    const env = {
        COMFYUI2API_LAUNCH_ON_DEMAND: "1", COMFYUI2API_LAUNCH_TIMEOUT_MS: "6000", COMFYUI2API_HANDOFF_TIMEOUT_MS:String(handoffTimeoutMs),
        COMFYUI2API_LAUNCH_TELA_EXE: exe, COMFYUI2API_LAUNCH_COMFYUI_ROOT: root,
        COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath,
    };
    const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]])); Object.assign(process.env, env);
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: comfy, tela: { url: tela } });
    const server = createEngineServer(engine, { allowLocalEngineControl: true }); const url = await listen(server);
    const read = (file: string) => fs.readFile(path.join(root, file), "utf8").catch(() => "");
    const flag = (name: string) => fs.writeFile(path.join(root, name), "");
    t.after(async () => {
        engine.close();
        for (const name of ["comfyui", "tela"]) {
            const pid = Number(await read(name + ".pid"));
            if (pid > 0) try { process.kill(pid); } catch { /* already gone */ }
        }
        server.closeAllConnections?.();
        await close(server);
        for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    });
    await fs.mkdir(path.join(root, "workflows"), { recursive: true });
    await fs.writeFile(path.join(root, "workflows", "pipe.json"), '{"1":{"class_type":"SaveImage","inputs":{"filename_prefix":"x"}}}');
    createModel(engine, {name:"pipe.json",workflows:["pipe.json"]});
    return { engine, url, root, comfy, tela, exe, read, flag };
}

test("严格核验通过的外部空闲 Tela 自动交接，ComfyUI 提交放行", async t => {
    const { url, tela, exe, read, flag, root } = await setup(t);
    // 由本服务以外的进程启动、但与配置启动器完全一致的 Tela。
    const external = spawn(exe, ["serve", "--listen", "127.0.0.1:" + new URL(tela).port], { cwd: root, stdio: "ignore" });
    t.after(() => { if (external.exitCode === null && external.signalCode === null) external.kill(); });
    await flag("tela.ready"); await flag("comfyui.ready");
    await waitFor(async () => fetch(tela + "/health").then(r => r.ok, () => false));
    const { identifyLocalEngine } = await import("./external-engine-stop.js");
    assert.ok(await identifyLocalEngine({ driver: "tela", base: tela, executable: exe }), "外部实例应通过严格身份核验");

    // 浏览器形态的本机回环请求（不带控制台头）也具备引擎切换控制权。
    const ac = new AbortController();
    const pending = fetch(url + "/v1/images/generations", {
        method: "POST", signal: ac.signal,
        headers: { "content-type": "application/json", origin: url, "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ model: "pipe.json", prompt: "fixture" }),
    }).catch(() => null);
    await waitFor(async () => external.exitCode !== null || external.signalCode !== null);
    await waitFor(async () => Boolean(await read("comfyui.pid")));
    ac.abort();
    await pending;
});

test("身份已核实的忙碌外部 Tela 保持运行，等待超时绝不启动 ComfyUI", async t => {
    const { url, tela, exe, flag, root, read } = await setup(t, 1_000);
    const external = spawn(exe, ["serve", "--listen", "127.0.0.1:" + new URL(tela).port], { cwd: root, stdio: "ignore" });
    t.after(() => { if (external.exitCode === null && external.signalCode === null) external.kill(); });
    await flag("tela.ready"); await flag("tela.busy");
    await waitFor(async () => fetch(tela + "/health").then(r => r.ok, () => false));

    const res = await fetch(url + "/v1/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json", "x-comfyui2api-local-engine": "1" },
        body: JSON.stringify({ model: "pipe.json", prompt: "fixture" }),
    });
    assert.equal(res.status, 504);
    assert.equal((await res.json())?.error?.code, "local_engine_handoff_timeout");
    assert.equal(await read("comfyui.starts"),"");
    assert.equal(external.exitCode, null, "忙碌实例不得被终止");
    assert.equal(external.signalCode, null);
    assert.equal((await fetch(tela + "/health")).status, 200);
});
