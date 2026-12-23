import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/*
 * Integration fixture: the gateway's real launcher spawns this fake Tela, its real runtime
 * submits over HTTP, and callers use its public task API. No GPU, provider or user process.
 * On TERM the listener closes first; the process stays alive until the test releases it.
 */
const fixture = String.raw`const fs = require("node:fs"), http = require("node:http"), {createHash} = require("node:crypto");
const has = k => fs.existsSync(k), emit = (event, data = {}) => fs.appendFileSync("trace", JSON.stringify({event, pid: process.pid, ...data}) + "\n");
const previous = has("original-pid") && Number(fs.readFileSync("original-pid", "utf8"));
let oldAlive = false;
if (previous) { try { process.kill(previous, 0); oldAlive = true; } catch {} }
else fs.writeFileSync("original-pid", String(process.pid));
const keyId = createHash("sha256").update(process.env.TELA_API_KEY || "").digest("hex");
const reusedKey = has("first-key.fingerprint") && fs.readFileSync("first-key.fingerprint","utf8") === keyId;
if (!previous) fs.writeFileSync("first-key.fingerprint", keyId, {mode:0o600});
emit("start", {oldAlive, reusedKey, hasKey:Boolean(process.env.TELA_API_KEY)});
let jobs = [], nonce = 0;
const video = j => ({id:has("wrong-id") ? "not-the-original-job" : j.id, status:has("finish-both") ? "completed" : j.status, progress:0});
const server = http.createServer(async(req,res) => {
    const route = String(req.url).split("?")[0], auth = req.headers.authorization;
    const json = (status, val) => res.writeHead(status, {"content-type":"application/json"}).end(JSON.stringify(val));
    if (route === "/health") return json(200, {ok:true, ready:true, ...(has("unknown") ? {} : {jobs_queued:jobs.filter(j=>j.status==="queued").length,
        jobs_in_progress:has("false-idle")?0:jobs.filter(j=>j.status==="in_progress").length + Number(has("additional"))})});
    if (process.env.TELA_API_KEY && auth !== "Bearer " + process.env.TELA_API_KEY) return json(401, {});
    if (route === "/v1/videos" && req.method === "POST") {
        let body=""; for await (const c of req) body+=c;
        const id="up-"+process.pid+"-"+(++nonce);
        jobs.push({id,status:jobs.length ? "queued" : "in_progress"});
        emit("post", {id, prompt:JSON.parse(body).prompt}); return json(202, {id,status:"queued"});
    }
    if (route === "/v1/videos" && req.method === "GET") return json(200,{object:"list",data:jobs.map(video), has_more:false});
    const m = /^\/v1\/videos\/([^/]+)(\/content)?$/.exec(route), j = m && jobs.find(x => x.id === m[1]);
    if (!j) { if (m) emit("missing", {id:m[1]}); return json(404, {}); }
    if (m[2] && has("false-idle"))return json(409,{});
    if (m[2]) return res.writeHead(200,{"content-type":"video/mp4"}).end(Buffer.from("000000186674797069736f6d0000020069736f6d69736f32","hex"));
    if (req.method === "DELETE") {
        emit("delete",{id:j.id});
        if (has("ambiguous-delete")) return json(502,{});
        if (!has("native")) return json(409,{error:{message:"cannot delete while in_progress",code:"conflict"}});
        jobs=jobs.filter(x=>x.id!==j.id); return json(200,{id:j.id,object:"video.deleted",deleted:true});
    }
    emit("get", {id:j.id}); return json(200, video(j));
});
const host=process.argv[process.argv.indexOf("--listen")+1], port=Number(host.split(":").at(-1));
server.listen(port,"127.0.0.1",()=>emit("ready"));
process.once("SIGTERM",()=>{ emit("term"); server.close(()=>emit("unbound")); server.closeAllConnections(); const t=setInterval(()=>{ if(has("permit-exit")) {clearInterval(t);emit("exit"); process.exit(0);} },10); });
setInterval(()=>{ if(has("cleanup")) process.exit(0); },25);
setTimeout(()=>process.exit(70),45000).unref();
`;

type Trace = { event: string; pid: number; prompt?: string; id?: string; oldAlive?: boolean; hasKey?: boolean; reusedKey?: boolean };
const listen = (server: http.Server) => new Promise<string>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + (server.address() as {port:number}).port));
});
const close = (server: http.Server) => new Promise<void>(resolve => {
    server.close(() => resolve()); server.closeAllConnections();
});
async function freeAddress() { const s = http.createServer(); const base = await listen(s); await close(s); return base; }
async function wait<T>(sample: () => Promise<T | undefined | false>, label: string) {
    const until = Date.now() + 8000;
    do { const found = await sample(); if (found) return found; await sleep(20); } while (Date.now() < until);
    throw new Error("Timed out waiting for " + label);
}

async function setup(t: TestContext, opts: { external?: boolean; shared?: "key" | "env"; hookBase?:string } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-managed-cancel-"));
    const tela = await freeAddress();
    const exe = path.join(root, "tela");
    await fs.symlink(process.execPath, exe);
    await fs.writeFile(path.join(root, "serve"), fixture);
    const trace = async (): Promise<Trace[]> => (await fs.readFile(path.join(root, "trace"), "utf8").catch(() => ""))
        .split("\n").filter(Boolean).map(line => JSON.parse(line));
    const flag = (name: string) => fs.writeFile(path.join(root, name), "1");
    const knownKey = opts.external || opts.shared === "key" ? "shared-fixture-only" : undefined;
    const vars: Record<string, string | undefined> = { COMFYUI2API_LAUNCH_TELA_EXE: exe, COMFYUI2API_TELA_API_KEY: knownKey,
        TELA_API_KEY: undefined, COMFYUI2API_TELA_SHARED: opts.shared === "env" ? "1" : undefined, COMFYUI2API_LAUNCH_TELA_ARGS: undefined, COMFYUI2API_LAUNCH_ON_DEMAND: "1", COMFYUI2API_LAUNCH_TIMEOUT_MS: "8000" };
    const saved = Object.entries(vars).map(([k]) => [k, process.env[k]] as const);
    for (const [k,v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    // Set a private loopback endpoint for the other backend too; never touch a developer's running ComfyUI.
    const comfyUrl = await freeAddress();
    const engineOptions = { dirs: { dataDir: root }, comfyUrl, tela: { url: tela, ...(knownKey && { key: knownKey }) } };
    let engine = createEngine(engineOptions);
    let server = createEngineServer(engine, { token: "gateway-fixture" });
    let base = await listen(server);
    const reopenGateway = async () => {
        await close(server); engine.close();
        engine = createEngine(engineOptions);
        server = createEngineServer(engine, {token:"gateway-fixture"});
        base = await listen(server); engine.tela!.recover();
    };
    const call = async (route: string, body?: unknown, headers: Record<string,string> = {}) => {
        const res = await fetch(base + route, { method: body === undefined ? "GET" : "POST",
            headers: { authorization: "Bearer gateway-fixture", "content-type": "application/json", ...headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(12000) });
        const data = await res.json();
        assert.ok(res.ok, route + " returned " + res.status + ": " + JSON.stringify(data));
        return data;
    };
    const tryDuringStop = async (prompt: string) => {
        const res = await fetch(base + "/v1/videos", {method:"POST", headers:{authorization:"Bearer gateway-fixture", "content-type":"application/json"},
            body:JSON.stringify({model:"tela-h3", prompt}), signal:AbortSignal.timeout(12000)});
        return { status:res.status, body:await res.json() };
    };
    const start = () => call("/api/local-engines/tela/start", {});
    const status = async () => (await call("/api/local-engines")).data.find((r: {driver:string}) => r.driver === "tela");
    const submit = async (prompt: string, req = randomUUID()) => {
        const job = await call("/v1/videos", { model: "tela-h3", prompt }, { "x-canvas-video-request-id": req });
        assert.equal(typeof job.id, "string");
        return job.id as string;
    };
    const get = (id: string) => call("/v1/tasks/" + id);
    const cancel = (id: string) => call("/v1/tasks/" + id + "/cancel", {}, { "x-canvas-cancel-once":"1" });
    const receipt = async (id: string) => wait(async () => engine.tasks.events(id).find(e => e.type === "submitted")?.payload.taskId as string | undefined, "the original remote id");
    t.after(async () => {
        // Only test children watch this private filesystem marker. Never kill an unverified/reused PID.
        await flag("cleanup");
        engine.close(); await close(server);
        for (let i = 0; i < 100; i++) {
            const living = (await trace()).filter(r => r.event === "start").some(r => {
                try { process.kill(r.pid, 0); return true; } catch { return false; }
            });
            if (!living) break; await sleep(20);
        }
        for (const [k,v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        await fs.rm(root, { recursive: true, force: true });
    });
    if (opts.hookBase) {
        const res = await fetch(base + "/api/local-engines/tela/settings", {method:"PUT",
            headers:{authorization:"Bearer gateway-fixture","content-type":"application/json"},
            body: JSON.stringify({calls:{enabled:true,before:{url:opts.hookBase + "/before"},after:{url:opts.hookBase + "/after"}}})});
        assert.equal(res.status,200); await res.arrayBuffer();
    }
    if (opts.external) {
        const child = spawn(exe, ["serve", "--listen", new URL(tela).host], { cwd: root, env: { ...process.env, TELA_API_KEY: knownKey }, stdio: "ignore" });
        await wait(async () => (await trace()).find(e => e.event === "ready" && e.pid === child.pid), "external fixture");
    } else {
        await start();
    }
    await wait(async () => (await status()).phase === "online", "ready engine");
    return { tela, status, trace, flag, start, submit, tryDuringStop, cancel, get, receipt, reopenGateway };
}

const posix = { skip: process.platform === "win32" ? "POSIX TERM/exit fixture; Windows requires separate validation" : false };
test("running DELETE succeeds natively without stopping or restarting Tela", posix, async t => {
    const x = await setup(t); await x.flag("native");
    const id = await x.submit("native"); const remote = await x.receipt(id);
    await x.cancel(id);
    const result = await wait(async () => { const row = await x.get(id); return row.status === "cancelled" && row; }, "native cancellation");
    assert.equal(result.remoteCancellation.state, "confirmed");
    const tr = await x.trace();
    assert.deepEqual(tr.filter(e => e.event === "delete").map(e => e.id), [remote]);
    assert.equal(tr.filter(e => e.event === "term").length, 0);
    assert.equal(tr.filter(e => e.event === "start").length, 1);
});

test("running DELETE refused: only original managed child exits; replacement ready, no duplicate submission", posix, async t => {
    const x = await setup(t);
    const request = randomUUID(), id = await x.submit("original", request), remote = await x.receipt(id);
    const old = await x.status();
    const denied = await fetch(x.tela + "/v1/images/generations", { method: "POST", body: "{}" });
    assert.equal(denied.status, 401, "synchronous work is invisible to async health; a private child must reject foreign clients");
    await denied.arrayBuffer();
    const cancelling = x.cancel(id);
    await wait(async () => (await x.trace()).find(r => r.event === "term"), "signal to original child");
    const admission = x.tryDuringStop("during-exit");
    try {
        assert.notEqual((await x.get(id)).status, "cancelled", "signal/closed socket alone is not verified process exit");
        assert.equal((await x.trace()).filter(e => e.event === "start").length, 1);
    } finally { await x.flag("permit-exit"); }
    const during = await admission;
    assert.ok(during.status === 409 || during.status === 200 || during.status === 202, "must reject explicitly or wait for replacement");
    await cancelling;
    const result = await wait(async () => { const row = await x.get(id); return row.status === "cancelled" && row; }, "confirmed task");
    assert.equal(result.remoteCancellation.state, "confirmed");
    assert.equal(result.remoteCancellation.mechanism, "managed_process_exit");
    const successor = during.status === 409 ? await x.submit("during-exit") : during.body.id;
    const fresh = await wait(async () => { const r = await x.status(); return r.phase === "online" && r.managed && r.instanceId !== old.instanceId && r; }, "replacement readiness");
    assert.notEqual(fresh.instanceId, old.instanceId);
    assert.equal(await x.submit("original", request), id, "same gateway idempotency key must keep its terminal task");
    await x.cancel(id);
    assert.notEqual(successor, id); assert.notEqual(await x.receipt(successor), remote);
    await x.flag("finish-both");
    await wait(async () => (await x.get(successor)).status === "succeeded", "new job output after replacement");
    assert.equal((await x.get(id)).status, "cancelled");
    const tr = await x.trace(), starts = tr.filter(r => r.event === "start");
    assert.equal(starts.length, 2);
    assert.equal(starts[1].oldAlive, false, "replacement must not live alongside old process");
    assert.ok(starts.every(s => s.hasKey)); assert.equal(starts[1].reusedKey, false);
    assert.deepEqual(tr.filter(r => r.event === "term").map(r => r.pid), [starts[0].pid]);
    assert.deepEqual(tr.filter(r => r.event === "post").map(r => [r.prompt, r.pid]), [["original", starts[0].pid], ["during-exit", starts[1].pid]]);
    assert.deepEqual(tr.filter(r => r.event === "delete").map(r => r.id), [remote]);
    assert.ok(tr.every(r => !(r.pid === starts[1].pid && r.event === "missing" && r.id === remote)), "old provider ID must not be observed against a new process");
});

test("an actual queued successor at the provider survives cancellation of its running predecessor", posix, async t => {
    const x = await setup(t), a = await x.submit("first"); await x.receipt(a);
    const b = await x.submit("queued"); await x.receipt(b);
    const originalInstance = (await x.status()).instanceId;
    const res = await x.cancel(a);
    assert.notEqual(res.status, "cancelled"); assert.notEqual(res.remoteCancellation.state, "confirmed");
    assert.equal((await x.status()).instanceId, originalInstance);
    const prior = await x.trace();
    assert.deepEqual(prior.filter(r => r.event === "post").map(r => r.prompt), ["first", "queued"]);
    assert.ok(prior.every(r => r.event !== "term"));
    // No manual task-store edit or re-POST: let the same second upstream ID complete.
    await x.flag("finish-both");
    for (const id of [a,b]) await wait(async () => (await x.get(id)).status === "succeeded", "provider completion");
    assert.equal((await x.trace()).filter(r => r.event === "post").length, 2);
});

test("external Tela with only one reported in-progress job must never be signalled", posix, async t => {
    const x = await setup(t, { external: true });
    assert.equal((await x.status()).managed, false);
    const id = await x.submit("external"); await x.receipt(id);
    const res = await x.cancel(id);
    assert.notEqual(res.status, "cancelled");
    assert.equal((await x.status()).phase, "online");
    assert.equal((await x.trace()).some(r => r.event === "term"), false);
});

for (const hazard of ["unknown", "additional", "wrong-id", "ambiguous-delete"] as const) {
    test("managed Tela refuses process fallback when provider evidence is " + hazard, posix, async t => {
        const x = await setup(t), id = await x.submit("only"), remote = await x.receipt(id);
        await x.flag(hazard);
        const instance = (await x.status()).instanceId, res = await x.cancel(id);
        assert.notEqual(res.status, "cancelled");
        assert.notEqual(res.remoteCancellation.state, "confirmed");
        const tr = await x.trace();
        assert.ok(tr.every(r => r.event !== "term"));
        if (hazard === "wrong-id") assert.ok(tr.every(r => r.event !== "delete"));
        else assert.deepEqual(tr.filter(r => r.event === "delete").map(r => r.id), [remote]);
        assert.equal((await x.status()).instanceId, instance);
    });
}

for (const shared of ["key", "env"] as const) {
    test("explicitly shared managed Tela must remain alive after unsupported DELETE: " + shared, posix, async t => {
        const x = await setup(t, {shared}), id = await x.submit("shared"); await x.receipt(id);
        const before = await x.status(); assert.equal(before.managed, true);
        const res = await x.cancel(id);
        assert.notEqual(res.status, "cancelled");
        assert.equal((await x.status()).instanceId, before.instanceId);
        assert.equal((await x.trace()).some(r => r.event === "term"), false);
    });
}

test("reopened gateway follows the surviving child's exact job, but cannot terminate it by saved PID", posix, async t => {
    const x = await setup(t), id = await x.submit("survivor"), remote = await x.receipt(id);
    const reads = (await x.trace()).filter(e => e.event === "get" && e.id === remote).length;
    await x.reopenGateway();
    await wait(async () => (await x.trace()).filter(e => e.event === "get" && e.id === remote).length > reads, "fresh authenticated recovery read");
    const result = await x.cancel(id);
    assert.notEqual(result.status, "cancelled"); assert.notEqual(result.remoteCancellation.state, "confirmed");
    await x.flag("finish-both");
    await wait(async () => (await x.get(id)).status === "succeeded", "archived original on retained ID");
    const tr = await x.trace();
    assert.equal(tr.filter(e => e.event === "post").length, 1);
    assert.deepEqual(tr.filter(e => e.event === "delete").map(e => e.id), [remote]);
    assert.equal(tr.filter(e => e.event === "term").length, 0);
    assert.equal(tr.filter(e => e.event === "start").length, 1);
});

test("a managed child ignoring TERM is reaped before claiming success", posix, async t => {
    const x = await setup(t), id = await x.submit("ignores-term"); await x.receipt(id);
    const original = (await x.trace()).find(e => e.event === "ready")!;
    const result = await x.cancel(id);
    assert.equal(result.status, "cancelled"); assert.equal(result.remoteCancellation.mechanism, "managed_process_exit");
    assert.throws(() => process.kill(original.pid, 0), {code:"ESRCH"});
    const tr = await x.trace();
    assert.equal(tr.some(e => e.event === "exit"), false, "fixture never permitted graceful exit");
    assert.deepEqual(tr.filter(e => e.event === "term").map(e => e.pid), [original.pid]);
    assert.equal(tr.filter(e => e.event === "post").length, 1);
});

test("old child exit with configured port still occupied cannot confirm or stop the new listener", posix, async t => {
    const x = await setup(t), id = await x.submit("old-occupant"); await x.receipt(id);
    const pending = x.cancel(id);
    await wait(async () => (await x.trace()).some(e => e.event === "unbound"), "old fixture listener release");
    const replacement = http.createServer((_req,res) => res.end("unrelated-test-listener"));
    await new Promise<void>((resolve,reject) => replacement.once("error",reject).listen(Number(new URL(x.tela).port), "127.0.0.1", resolve));
    t.after(() => close(replacement));
    await x.flag("permit-exit");
    const result = await pending;
    assert.notEqual(result.status, "cancelled"); assert.notEqual(result.remoteCancellation.state, "confirmed");
    assert.equal(await (await fetch(x.tela)).text(), "unrelated-test-listener");
    const tr = await x.trace();
    assert.equal(tr.filter(e => e.event === "start").length, 1);
    assert.equal(tr.filter(e => e.event === "post").length, 1);
});

test("coordination hook returns resources only once, after original child, port and task have settled", posix, async t => {
    const seen: string[] = [];
    let captureAfter: (() => Promise<void>) | undefined, evidence: { live:boolean; portResponds:boolean; status:string } | undefined;
    const peer = http.createServer(async (req,res) => {
        seen.push(String(req.url));
        if (req.url === "/after") await captureAfter?.();
        res.end("{}");
    });
    const hookBase = await listen(peer);
    t.after(() => close(peer));
    const x = await setup(t, { hookBase }), id = await x.submit("handoff"); await x.receipt(id);
    const original = (await x.trace()).find(e => e.event === "ready")!;
    assert.deepEqual(seen, ["/before"]);
    captureAfter = async () => {
        let live = true;
        try { process.kill(original.pid, 0); } catch { live = false; }
        const portResponds = await fetch(x.tela + "/health", {signal:AbortSignal.timeout(500)}).then(r => r.arrayBuffer().then(()=>true)).catch(()=>false);
        evidence = {live,portResponds,status:(await x.get(id)).status};
    };
    const pending = x.cancel(id);
    await wait(async () => (await x.trace()).some(e => e.event === "unbound"), "released socket while original is still alive");
    assert.deepEqual(seen, ["/before"]);
    assert.notEqual((await x.get(id)).status, "cancelled");
    await x.flag("permit-exit");
    assert.equal((await pending).status, "cancelled");
    await wait(async () => evidence, "after hook evidence");
    assert.deepEqual(evidence, {live:false,portResponds:false,status:"cancelled"});
    await x.cancel(id); await x.get(id);
    assert.deepEqual(seen, ["/before", "/after"]);
});

test("contradictory idle queue retires the receipt without signalling its worker or transferring resources",posix,async t=>{
    const vars={COMFYUI2API_TELA_STALL_WARN_MS:"30",COMFYUI2API_TELA_STALL_LIMIT_MS:"150"};
    const saved=Object.keys(vars).map(k=>[k,process.env[k]] as const);
    Object.assign(process.env,vars);
    t.after(()=>{for(const [k,v] of saved)if(v===undefined)delete process.env[k];else process.env[k]=v;});
    const calls:string[]=[];const hooks=http.createServer((req,res)=>{calls.push(req.url!);res.end("{}");});
    const hookBase=await listen(hooks);t.after(()=>close(hooks));
    const x=await setup(t,{hookBase});await x.flag("false-idle");
    const id=await x.submit("stalled status");await x.receipt(id);
    await wait(async()=>{const row=await x.get(id);return row.status==="failed" && row;},"local archive");
    await sleep(200);
    assert.deepEqual(calls,["/before"]);
    assert.ok(!(await x.trace()).some(row=>row.event==="term"));
    assert.equal((await x.status()).phase,"online");
});
