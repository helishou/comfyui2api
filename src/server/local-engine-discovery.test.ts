import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { createEngine } from "./engine.js";
import { localEngineApi } from "./local-engines.js";

const defaultBase = "http://127.0.0.1:8765";
const currentHealth = { ok: true, ready: true, status: "ok", version: "fixture", jobs_queued: 0, jobs_in_progress: 0 };

async function fixture(t: TestContext, url?: string, key?: string) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "tela-discovery-"));
    // No ComfyUI discovery on this remote fixture. Intercept HTTP so a real
    // user's default Tela port is never contacted or reserved by the tests.
    const engine = createEngine({ dirs: { dataDir }, comfyUrl: "https://comfy.invalid", tela: url ? { url, key } : undefined });
    t.after(async () => { engine.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
    const ctl = localEngineApi(engine, { COMFYUI2API_LAUNCH_TELA_EXE: process.execPath });
    const probes: Array<{ url: string; method: string; auth: string | null }> = [];
    let reply: () => Response = () => Response.json(currentHealth);
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        probes.push({ url: input, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
        return reply();
    });
    const read = async () => {
        const payload = await ctl("GET", "/api/local-engines", async () => ({}));
        assert.equal(payload.status, 200);
        const { data } = payload.body as { data: Array<{ driver: string; phase: string; url?: string; configured: boolean;
            managed: boolean; canStop: boolean; instanceId?: string; reason?: string }> };
        return data.find(row => row.driver === "tela")!;
    };
    return { engine, ctl, probes, read, setReply: (f: () => Response) => { reply = f; } };
}

test("without a Tela URL, status recognizes an independently running default server but never adopts or starts it", async t => {
    const { engine, ctl, probes, read, setReply } = await fixture(t);
    const external = await read();
    assert.equal(external.phase, "online");
    assert.equal(external.url, defaultBase);
    assert.equal(external.configured, false, "a launcher binary alone does not configure the adapter/destination");
    assert.equal(external.managed, false);
    assert.equal(external.canStop, false);
    assert.equal(external.instanceId, undefined);
    assert.equal(engine.tela, undefined, "status discovery must not register a generation adapter");
    setReply(() => Response.json({ ...currentHealth, ready: false, status: "loading" }));
    assert.equal((await read()).phase, "starting");
    setReply(() => Response.json({ ...currentHealth, ready: false, status: "draining" }));
    assert.equal((await read()).phase, "stopping");
    assert.equal((await ctl("POST", "/api/local-engines/tela/start", async () => ({}))).status, 409);
    assert.equal((await ctl("POST", "/api/local-engines/tela/stop", async () => ({ instanceId: "external" }))).status, 409);
    await assert.rejects(ctl.ensureReady("tela", defaultBase, true), /地址已变更/);
    assert.deepEqual(probes, Array.from({ length: 3 }, () => ({ url: defaultBase + "/health", method: "GET", auth: null })));
});

test("an unrelated or unavailable service on the default port is never identified as Tela", async t => {
    const { read, setReply } = await fixture(t);
    for (const response of [() => Response.json({ ok: true, ready: true }), () => Response.json({ status: "ok" }),
        () => Response.json({ ...currentHealth, jobs_queued: -1 }), () => new Response("<html>OK</html>"),
        () => Response.json(currentHealth, { status: 503 }), () => { throw new TypeError("connection refused"); }]) {
        setReply(response);
        const row = await read();
        assert.equal(row.phase, "disabled");
        assert.equal(row.configured, false);
        assert.equal(row.managed, false);
    }
});

test("a configured local endpoint is probed exclusively, even if its health check fails", async t => {
    const local = "http://127.0.0.1:28765";
    const { read, probes, setReply } = await fixture(t, local + "/v1");
    setReply(() => Response.json({ ok: true, ready: false }));
    assert.equal((await read()).phase, "starting");
    setReply(() => Response.json({}, { status: 404 }));
    assert.equal((await read()).phase, "offline");
    assert.deepEqual(probes.map(request => request.url), [local + "/health", local + "/health"]);
});

for (const url of ["https://tela.invalid", "http://127.0.0.1:28765/custom-path"]) {
    test(`no default discovery or network probe for explicit non-launchable endpoint: ${url}`, async t => {
        const { probes, read } = await fixture(t, url);
        assert.equal((await read()).phase, "disabled");
        assert.deepEqual(probes, []);
    });
}

test("configured Tela uses the same authentication as generation and does not report active unverified work as offline", async t => {
    const { engine, read, probes, setReply } = await fixture(t, "http://127.0.0.1:28765/v1", "fixture-secret");
    assert.equal((await read()).phase, "online");
    assert.equal(probes.at(-1)?.auth, "Bearer fixture-secret");
    const task = engine.tasks.create("tela:video", {}, {});
    engine.tasks.update(task.id, { status: "running", executor: "tela", progress: 0.49 });
    setReply(() => { throw new TypeError("fetch failed"); });
    const unavailable = await read();
    assert.equal(unavailable.phase, "unreachable");
    assert.equal(unavailable.managed, false);
    assert.equal(unavailable.canStop, false);
    engine.tasks.update(task.id, { status: "failed" });
    assert.equal((await read()).phase, "offline");
});
