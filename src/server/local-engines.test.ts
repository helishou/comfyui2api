import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { localEngineApi } from "./local-engines.js";

async function listen(server: http.Server) {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const close = (server: http.Server) => new Promise<void>(resolve => server.close(() => resolve()));
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("local engines require header auth and are disabled unless configured", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-launch-auth-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const unsecured = createEngineServer(engine);
    const secured = createEngineServer(engine, { token: "demo" });
    try {
        const a = await listen(unsecured), b = await listen(secured);
        for (const [route, method] of [["", "GET"], ["/comfyui/start", "POST"], ["/tela/settings", "PUT"]]) {
            const locked = await fetch(a + "/api/local-engines" + route, { method, headers: { authorization: "Bearer browser-only" } });
            assert.equal(locked.status, 403);
            const payload = await locked.json();
            assert.equal(payload.error.code, "local_engine_server_token_missing");
            assert.equal(payload.data, undefined);
            for (const headers of [{}, { authorization: "Bearer wrong" }] as HeadersInit[]) {
                assert.equal((await fetch(b + "/api/local-engines" + route, { method, headers })).status, 401);
            }
        }
        assert.equal((await fetch(b + "/api/local-engines?token=demo")).status, 401);
        const headers = { authorization: "Bearer demo" };
        const result = await fetch(b + "/api/local-engines", { headers });
        assert.equal(result.status, 200);
        assert.equal((await result.json()).data.find((r: { driver: string }) => r.driver === "tela").phase, "disabled");
        assert.equal((await fetch(b + "/api/local-engines/tela/start", { method: "POST", headers })).status, 409);
    } finally { await Promise.all([close(unsecured), close(secured)]); engine.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("local engines save fixed parameters, reject unknown commands, start only once and verify actual readiness", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-launch-"));
    const comfyPath = path.join(root, "main.py"), telaPath = path.join(root, process.platform === "win32" ? "fixture tela.exe" : "fixture tela");
    const baseScript = `const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const tela = path.basename(process.argv[1]) === "serve";
const args = [...(tela ? ["serve"] : []), ...process.argv.slice(2)];
const value = flag => args[args.indexOf(flag) + 1];
const port = Number(tela ? value("--listen").split(":").at(-1) : value("--port"));
const pidFile = path.join(process.cwd(), (tela ? "tela" : "comfy") + ".pid");
fs.appendFileSync(pidFile, process.pid + "\\n");
http.createServer((req, res) => res.end(JSON.stringify(tela ? { ok: true, ready: true, jobs_queued:0, jobs_in_progress:0, args } : req.url === "/queue" ? {queue_running:[],queue_pending:[]} : { system: {}, devices: [], args }))).listen(port, "127.0.0.1");
setTimeout(() => process.exit(0), 10000).unref();`;
    const comfy = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const tela = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const comfyUrl = await listen(comfy), telaUrl = await listen(tela);
    const hits: string[] = [];
    const router = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const routerUrl = await listen(router);
    const overrides = {
        COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath,
        // This fixture tests manual switching, not the production 60 s startup guard.
        COMFYUI2API_FRESH_ENGINE_GUARD_MS: "0",
        COMFYUI2API_LAUNCH_COMFYUI_ROOT: root,
        COMFYUI2API_LAUNCH_TELA_EXE: telaPath,
        COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(["--checkpoint", "with space.safetensors"]),
    };
    const prior = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    await fs.writeFile(comfyPath, baseScript);
    // Node interprets Tela's fixed first argument ("serve") as a script in the configured cwd.
    // On Windows use a real .exe; nothing here requires an installed GPU engine or shell shim.
    if (process.platform === "win32") await fs.copyFile(process.execPath, telaPath);
    else await fs.symlink(process.execPath, telaPath);
    await fs.writeFile(path.join(root, "serve"), baseScript);
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl, tela: { url: telaUrl } });
    const server = createEngineServer(engine, { token: "demo" });
    try {
        const base = await listen(server);
        const api = (route: string, method = "GET", input?: unknown) => fetch(base + "/api/local-engines" + route, {
            method, headers: { authorization: "Bearer demo", "content-type": "application/json" },
            ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
        });
        assert.equal((await api("/comfyui/start", "POST", { command: "ignored" })).status, 400);
        assert.equal((await api("/tela/settings", "PUT", { device: 1, idleUnload: 30, args: ["no"] })).status, 400);
        assert.equal((await api("/comfyui/settings", "PUT", { device: 1, vram: "low" })).status, 200);
        assert.equal((await api("/tela/settings", "PUT", { device: 2, idleUnload: 30, calls: { enabled: true,
            before: { method: "POST", url: routerUrl + "/before" }, after: { method: "POST", url: routerUrl + "/after" } } })).status, 200);
        await close(comfy);
        assert.equal((await api("/tela/start", "POST")).status, 409); // Target port belongs to another service.
        const failed = (await (await api("")).json()).data.find((v: { driver: string }) => v.driver === "tela");
        assert.equal(failed.phase, "failed");
        assert.match(failed.error, /端口已被占用/);
        assert.deepEqual(hits, []);
        await close(tela);
        for (const key of ["tela", "comfyui"]) {
            const responses = await Promise.all([api(`/${key}/start`, "POST"), api(`/${key}/start`, "POST")]);
            assert.deepEqual(responses.map(r => r.status), [200, 200]);
            let phases: string[] = [];
            for (let i=0; i<40; i++) {
                phases = (await (await api("")).json()).data.map((r: { phase: string }) => r.phase);
                if (phases[key === "tela" ? 1 : 0] === "online") break;
                await wait(50);
            }
            // The previous managed process exited before this one was launched.
            assert.deepEqual(phases, key === "tela" ? ["offline","online"] : ["online","offline"]);
            const args = (await (await fetch(key === "tela" ? telaUrl : comfyUrl)).json()).args;
            if (key === "tela") {
                assert.deepEqual(args.slice(-4), ["--device","2","--idle-unload-seconds","30"]);
                assert.equal(args[2], "with space.safetensors");
            } else assert.deepEqual(args.slice(-3), ["--cuda-device","1","--lowvram"]);
        }
        assert.deepEqual(hits, ["/before"]);
        for (const name of ["tela", "comfy"]) assert.equal((await fs.readFile(path.join(root, name + ".pid"), "utf8")).trim().split("\n").length, 1);
    } finally {
        if (comfy.listening) await close(comfy);
        if (tela.listening) await close(tela);
        await close(router);
        await close(server);
        engine.close();
        for (const name of ["tela", "comfy"]) {
            const pids = await fs.readFile(path.join(root, name + ".pid"), "utf8").catch(() => "");
            for (const pid of pids.trim().split("\n").filter(Boolean)) { try { process.kill(Number(pid)); } catch {} }
        }
        for (const [key, old] of Object.entries(prior)) { if (old === undefined) delete process.env[key]; else process.env[key] = old; }
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

for (const concurrent of [false, true]) {
    test(`Tela exits before readiness: restore once ${concurrent ? "after concurrent tasks finish" : "without a task event"}`, async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-handoff-"));
        const exe = path.join(root, "fixture.exe");
        if (process.platform === "win32") await fs.copyFile(process.execPath, exe);
        else await fs.symlink(process.execPath, exe);
        await fs.writeFile(path.join(root, "serve"), 'console.error("checkpoint not found"); process.exit(1);');
        const port = http.createServer();
        const url = await listen(port);
        await close(port);
        const hits: string[] = [];
        const router = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
        const base = await listen(router);
        const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: base, tela: { url } });
        const api = localEngineApi(engine, { COMFYUI2API_LAUNCH_TELA_EXE: exe });
        try {
            engine.settings.set("local-engines.tela", { calls: { enabled: true,
                before: { method: "POST", url: base + "/before" }, after: { method: "POST", url: base + "/after" } } });
            const tela = concurrent && engine.tasks.create("tela:video", {}, {});
            const comfy = concurrent && engine.tasks.create("workflow", {}, {});
            if (comfy) engine.tasks.update(comfy.id, { status: "running" });
            const release = api.beginUse("tela", url);
            await assert.rejects(api.ensureReady("tela", url, true), /引擎已退出（1）/);
            assert.deepEqual(hits, ["/before"]);
            release();
            if (tela && comfy) {
                await wait(30);
                assert.ok(!hits.includes("/after"));
                const failed = engine.tasks.update(tela.id, { status: "failed" });
                engine.bus.publish({ type: "task.updated", entityId: tela.id, payload: failed });
                await wait(30);
                assert.ok(!hits.includes("/after"));
                engine.cancelTask(comfy.id);
            }
            for (let i = 0; i < 50 && !hits.includes("/after"); i++) await wait(20);
            assert.deepEqual(hits, ["/before", "/after"]);
            const result = await api("GET", "/api/local-engines", async () => ({}));
            const body = result.body as { callsHandoff?: { state: string } };
            assert.equal(body.callsHandoff?.state, "idle");
        } finally {
            api.disposeCustomCalls();
            engine.close();
            await close(router);
            await fs.rm(root, { recursive: true, force: true });
        }
    });
}

// No global environment changes: these diagnostics also work for embedded Engine users.
test("status reports the exact missing launch prerequisite before start and leaves independent healthy engines online", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-preflight-"));
    const comfy = http.createServer((_req, res) => { res.statusCode = 503; res.end(); });
    const tela = http.createServer((req, res) => {
        assert.equal(req.url, "/health");
        res.end(JSON.stringify({ ok: true, ready: true }));
    });
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: await listen(comfy), tela: { url: await listen(tela) } });
    const env: NodeJS.ProcessEnv = {};
    const api = localEngineApi(engine, env);
    const read = async () => (await api("GET", "/api/local-engines", async () => ({}))).body as {
        data: Array<{ driver: string; configured: boolean; reason?: string; phase: string }> };
    try {
        const initial = await read();
        assert.match(initial.data[0].reason!, /COMFYUI2API_LAUNCH_COMFYUI_EXE/);
        assert.deepEqual([initial.data[1].phase, initial.data[1].configured], ["online", false]);
        env.COMFYUI2API_LAUNCH_COMFYUI_EXE = path.join(root, "does-not-exist.exe");
        env.COMFYUI2API_LAUNCH_COMFYUI_ROOT = root;
        const missing = (await read()).data[0];
        assert.equal(missing.configured, false);
        assert.match(missing.reason!, /COMFYUI2API_LAUNCH_COMFYUI_EXE/);
        assert.equal(missing.reason!.includes(root), false);
        env.COMFYUI2API_LAUNCH_COMFYUI_EXE = process.execPath;
        assert.match((await read()).data[0].reason!, /main\.py/);
        await fs.writeFile(path.join(root, "main.py"), "");
        assert.equal((await read()).data[0].configured, true);
        env.COMFYUI2API_LAUNCH_COMFYUI_ARGS = "not-json";
        assert.match((await read()).data[0].reason!, /JSON/);
    } finally { await Promise.all([close(comfy), close(tela)]); engine.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("stale managed-child PID recycled by another process is not treated as a live engine", async () => {
    if (process.platform !== "win32") return;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-pid-recycle-"));
    const exe = path.join(root, "fixture tela.exe");
    await fs.copyFile(process.execPath, exe);
    await fs.writeFile(path.join(root, "serve"), `const http = require("node:http");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--listen") + 1].split(":").at(-1));
http.createServer((_req, res) => res.end(JSON.stringify({ ok: true, ready: true, jobs_queued: 0, jobs_in_progress: 0 }))).listen(port, "127.0.0.1");`);
    const probe = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const url = await listen(probe);
    await close(probe);
    const engine = createEngine({ dirs: { dataDir: root }, tela: { url } });
    const api = localEngineApi(engine, { COMFYUI2API_LAUNCH_TELA_EXE: exe });
    try {
        // The current test process stands in for a recycled PID: alive, but not the configured tela executable.
        engine.settings.set("local-engines.managed-child.tela", { instanceId: "stale-instance", pid: process.pid, base: url });
        await api.ensureReady("tela", url, true);
        const record = engine.settings.get("local-engines.managed-child.tela") as { instanceId?: string; pid?: number } | undefined;
        assert.ok(record && record.instanceId !== "stale-instance");
        if (record?.pid) { try { process.kill(record.pid); } catch {} }
    } finally {
        engine.close();
        await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

const killRecordedPids = async (root: string) => {
    const pids = await fs.readFile(path.join(root, "pids.txt"), "utf8").catch(() => "");
    for (const pid of pids.trim().split("\n").filter(Boolean)) { try { process.kill(Number(pid)); } catch {} }
};

test("managed ComfyUI spawn strips foreign PYTHON* overrides while keeping encoding flags", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-env-isolation-"));
    await fs.writeFile(path.join(root, "main.py"), `const fs=require("node:fs"),path=require("node:path"),http=require("node:http");
fs.appendFileSync(path.join(process.cwd(),"pids.txt"),process.pid+"\\n");
fs.writeFileSync(path.join(process.cwd(),"child-env.json"),JSON.stringify({PYTHONPATH:process.env.PYTHONPATH??null,PYTHONHOME:process.env.PYTHONHOME??null,VIRTUAL_ENV:process.env.VIRTUAL_ENV??null,PYTHONIOENCODING:process.env.PYTHONIOENCODING??null}));
const args=process.argv.slice(2);const port=Number(args[args.indexOf("--port")+1]);
http.createServer((_q,r)=>r.end(JSON.stringify({system:{},devices:[]}))).listen(port,"127.0.0.1");`);
    const probe = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const comfyUrl = await listen(probe);
    await close(probe);
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl });
    const api = localEngineApi(engine, {
        COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath, COMFYUI2API_LAUNCH_COMFYUI_ROOT: root,
        PYTHONPATH: "C:\\hermes\\installs\\venv\\Lib\\site-packages", PYTHONHOME: "C:\\hermes\\venv",
        VIRTUAL_ENV: "C:\\hermes\\venv", PYTHONIOENCODING: "utf-8",
    });
    try {
        await api.ensureReady("comfyui", comfyUrl, true);
        const childEnv = JSON.parse(await fs.readFile(path.join(root, "child-env.json"), "utf8"));
        assert.equal(childEnv.PYTHONPATH, null);
        assert.equal(childEnv.PYTHONHOME, null);
        assert.equal(childEnv.VIRTUAL_ENV, null);
        assert.equal(childEnv.PYTHONIOENCODING, "utf-8");
    } finally {
        api.disposeCustomCalls();
        await killRecordedPids(root);
        engine.close();
        await wait(400);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    }
});

test("instant managed-child boot failure surfaces a sanitized log summary in status", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-boot-failure-"));
    await fs.writeFile(path.join(root, "main.py"),
        'console.error("Traceback (most recent call last):\\n  from PIL import Image\\n'
        + "ImportError: cannot import name '_imaging' from 'PIL' (C:\\\\fake\\\\venv\\\\PIL\\\\__init__.py)\"); process.exit(1);");
    const probe = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const comfyUrl = await listen(probe);
    await close(probe);
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl });
    const api = localEngineApi(engine, { COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath, COMFYUI2API_LAUNCH_COMFYUI_ROOT: root });
    try {
        await assert.rejects(api.ensureReady("comfyui", comfyUrl, true), /日志摘要：ImportError: cannot import name '_imaging'/);
        const result = await api("GET", "/api/local-engines", async () => ({}));
        const row = (result.body as { data: Array<{ phase: string; error?: string }> }).data[0];
        assert.equal(row.phase, "failed");
        assert.match(row.error!, /日志摘要：ImportError/);
        assert.equal(row.error!.includes("C:\\fake"), false);
        const persisted = engine.settings.get("local-engines.boot-failure.comfyui") as { message?: string } | undefined;
        assert.match(persisted?.message ?? "", /日志摘要：ImportError/);
    } finally {
        api.disposeCustomCalls();
        engine.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("restart replaces only an owned managed child after identity checks", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-restart-"));
    await fs.writeFile(path.join(root, "main.py"), `const fs=require("node:fs"),path=require("node:path"),http=require("node:http");
fs.writeFileSync(path.join(process.cwd(),"pid-"+process.pid+".txt"),"1");
const args=process.argv.slice(2);const port=Number(args[args.indexOf("--port")+1]);
http.createServer((q,r)=>r.end(q.url==="/queue"?JSON.stringify({queue_running:[],queue_pending:[]}):JSON.stringify({system:{},devices:[]}))).listen(port,"127.0.0.1");`);
    const probe = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const comfyUrl = await listen(probe);
    await close(probe);
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl });
    const api = localEngineApi(engine, { COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath, COMFYUI2API_LAUNCH_COMFYUI_ROOT: root });
    const call = (route: string, input?: unknown) => api("POST", "/api/local-engines/comfyui" + route, async () => input ?? {});
    try {
        const started = await call("/start");
        assert.equal(started.status, 200);
        const first = started.body as { instanceId?: string; managed?: boolean };
        assert.equal(first.managed, true);
        assert.ok(first.instanceId);
        await wait(150); // 让旧 fixture 完成启动写入，再执行重启
        const wrong = await call("/restart", { instanceId: "wrong-instance" });
        assert.equal(wrong.status, 409);
        assert.equal((wrong.body as { error: { code: string } }).error.code, "local_engine_not_owned");
        const restarted = await call("/restart", { instanceId: first.instanceId });
        assert.equal(restarted.status, 200);
        const second = restarted.body as { instanceId?: string; managed?: boolean; phase?: string };
        assert.equal(second.managed, true);
        assert.equal(second.phase, "online");
        assert.notEqual(second.instanceId, first.instanceId);
        const pidFiles = (await fs.readdir(root)).filter(name => /^pid-\d+\.txt$/.test(name));
        assert.equal(pidFiles.length, 2);
        assert.notEqual(pidFiles[0], pidFiles[1]);
    } finally {
        api.disposeCustomCalls();
        for (const name of await fs.readdir(root).catch(() => [] as string[])) {
            const match = /^pid-(\d+)\.txt$/.exec(name);
            if (match) { try { process.kill(Number(match[1])); } catch {} }
        }
        engine.close();
        await wait(400);
        await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    }
});
