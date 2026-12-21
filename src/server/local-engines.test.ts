import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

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
        assert.equal((await fetch(a + "/api/local-engines")).status, 403);
        assert.equal((await fetch(b + "/api/local-engines?token=demo")).status, 401);
        const headers = { authorization: "Bearer demo" };
        const result = await fetch(b + "/api/local-engines", { headers });
        assert.equal(result.status, 200);
        assert.equal((await result.json()).data.find((r: { driver: string }) => r.driver === "tela").phase, "disabled");
        assert.equal((await fetch(b + "/api/local-engines/tela/start", { method: "POST", headers })).status, 409);
    } finally { await Promise.all([close(unsecured), close(secured)]); engine.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test("local engines save fixed parameters, reject unknown commands, start only once and verify actual readiness", { skip: process.platform === "win32" }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-launch-"));
    const comfyPath = path.join(root, "main.py"), telaPath = path.join(root, "tela");
    const baseScript = `const fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const args = process.argv.slice(2), tela = args[0] === "serve";
const value = flag => args[args.indexOf(flag) + 1];
const port = Number(tela ? value("--listen").split(":").at(-1) : value("--port"));
const pidFile = path.join(process.cwd(), (tela ? "tela" : "comfy") + ".pid");
fs.appendFileSync(pidFile, process.pid + "\\n");
http.createServer((req, res) => res.end(JSON.stringify(tela ? { ok: true, ready: true, args } : { system: {}, devices: [], args }))).listen(port, "127.0.0.1");
setTimeout(() => process.exit(0), 10000).unref();`;
    const comfy = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const tela = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
    const comfyUrl = await listen(comfy), telaUrl = await listen(tela);
    const overrides = {
        COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath,
        COMFYUI2API_LAUNCH_COMFYUI_ROOT: root,
        COMFYUI2API_LAUNCH_TELA_EXE: telaPath,
        COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(["--checkpoint", "with space.safetensors"]),
    };
    const prior = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    await fs.writeFile(comfyPath, baseScript);
    await fs.writeFile(telaPath, `#!${process.execPath}\n${baseScript}`, { mode: 0o700 });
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
        assert.equal((await api("/tela/settings", "PUT", { device: 2, idleUnload: 30 })).status, 200);
        assert.equal((await api("/tela/start", "POST")).status, 409); // Port belongs to another service.
        await Promise.all([close(comfy), close(tela)]);
        for (const key of ["tela", "comfyui"]) {
            const responses = await Promise.all([api(`/${key}/start`, "POST"), api(`/${key}/start`, "POST")]);
            assert.deepEqual(responses.map(r => r.status), [200, 200]);
        }
        let phases: string[] = [];
        for (let i=0; i<30; i++) {
            phases = (await (await api("")).json()).data.map((r: { phase: string }) => r.phase);
            if (phases.every(p => p === "online")) break;
            await wait(50);
        }
        assert.deepEqual(phases, ["online", "online"]);
        const args1 = (await (await fetch(comfyUrl)).json()).args;
        const args2 = (await (await fetch(telaUrl)).json()).args;
        assert.deepEqual(args1.slice(-3), ["--cuda-device", "1", "--lowvram"]);
        assert.deepEqual(args2.slice(-4), ["--device", "2", "--idle-unload-seconds", "30"]);
        assert.equal(args2[2], "with space.safetensors");
        for (const name of ["tela", "comfy"]) assert.equal((await fs.readFile(path.join(root, name + ".pid"), "utf8")).trim().split("\n").length, 1);
    } finally {
        if (comfy.listening) await close(comfy);
        if (tela.listening) await close(tela);
        await close(server);
        engine.close();
        for (const name of ["tela", "comfy"]) {
            const pids = await fs.readFile(path.join(root, name + ".pid"), "utf8").catch(() => "");
            for (const pid of pids.trim().split("\n").filter(Boolean)) { try { process.kill(Number(pid)); } catch {} }
        }
        for (const [key, old] of Object.entries(prior)) { if (old === undefined) delete process.env[key]; else process.env[key] = old; }
        await fs.rm(root, { recursive: true, force: true });
    }
});
