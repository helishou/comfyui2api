import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { localEngineApi } from "./local-engines.js";
import { createCustomCalls, type CustomCalls } from "./custom-calls.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type CallsStub = { calls: string[]; logs: string[]; fetchImpl: typeof fetch };
function mockCalls(options: { beforeStatus?: number; afterStatus?: number; afterDelayMs?: number; afterDetail?: string } = {}): CallsStub {
    const calls: string[] = [];
    const logs: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const which = url.includes("/before") ? "before" : url.includes("/after") ? "after" : "other";
        calls.push(`${String(init?.method ?? "GET").toUpperCase()} ${which}`);
        if (which === "after" && options.afterDelayMs) await sleep(options.afterDelayMs);
        const status = which === "before" ? (options.beforeStatus ?? 200) : which === "after" ? (options.afterStatus ?? 200) : 404;
        const detail = status < 400 ? "done" : (options.afterDetail ?? "free RAM 25.1 GiB < 30 GiB needed to load");
        return new Response(JSON.stringify({ ok: status < 400, detail }), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { calls, logs, fetchImpl };
}

const settings = (overrides: Partial<CustomCalls> = {}): CustomCalls => ({
    enabled: true,
    before: { method: "POST", url: "http://127.0.0.1:9/before" },
    after: { method: "POST", url: "http://127.0.0.1:9/after" },
    ...overrides,
});

test("before 幂等触发；after 只在终态配对触发；全程无轮询", async () => {
    const stub = mockCalls();
    const handoff = createCustomCalls({ settings: () => settings(), fetchImpl: stub.fetchImpl, log: (line) => stub.logs.push(line) });
    await handoff.fireBefore();
    await handoff.fireBefore();
    assert.equal(handoff.state, "active");
    assert.deepEqual(stub.calls, ["POST before"], "before 幂等：本轮已成功不重发");
    await sleep(80);
    assert.deepEqual(stub.calls, ["POST before"], "引擎无轮询：before 成功后不得自发任何调用");
    await handoff.fireAfter();
    assert.equal(handoff.state, "idle");
    assert.deepEqual(stub.calls, ["POST before", "POST after"]);
    assert.ok(stub.logs.some((line) => line.includes("after 已触发")));
});

test("before 未成功则 after 永不触发；失败进入退避", async () => {
    const stub = mockCalls({ beforeStatus: 503 });
    let time = 0;
    const handoff = createCustomCalls({ settings: () => settings(), fetchImpl: stub.fetchImpl, now: () => time, log: (line) => stub.logs.push(line) });
    await handoff.fireBefore();
    assert.equal(handoff.state, "idle");
    await handoff.fireAfter();
    assert.deepEqual(stub.calls, ["POST before"], "before 未成功时 after 不得触发");
    await handoff.fireBefore();
    assert.deepEqual(stub.calls, ["POST before"], "退避期内不锤死端点");
    time = 70_000;
    await handoff.fireBefore();
    assert.equal(stub.calls.length, 2, "退避期满允许再试");
    assert.equal(handoff.state, "idle");
});

test("before 遇 4xx 明确拒绝（strata 409 无模型可卸）：不配对 after、不进退避、下轮立即重试", async () => {
    const stub = mockCalls({ beforeStatus: 409 });
    let time = 0;
    const handoff = createCustomCalls({ settings: () => settings(), fetchImpl: stub.fetchImpl, now: () => time, log: (line) => stub.logs.push(line) });
    await handoff.fireBefore();
    assert.equal(handoff.state, "idle", "409 不算卸掉东西，不进 active");
    await handoff.fireAfter();
    assert.deepEqual(stub.calls, ["POST before"], "没卸载时 after 不得强行 load");
    await handoff.fireBefore();
    assert.equal(stub.calls.length, 2, "4xx 不进退避：下轮任务立即重试（条件可能已变）");
    assert.equal(handoff.state, "idle");
});

test("before 传输失败（死端点）：进退避不锤，期满重试", async () => {
    let hits = 0;
    const failingFetch = (async () => { hits += 1; throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    let time = 0;
    const handoff = createCustomCalls({ settings: () => settings(), fetchImpl: failingFetch, now: () => time });
    await handoff.fireBefore();
    assert.equal(handoff.state, "idle");
    await handoff.fireBefore();
    assert.equal(hits, 1, "退避期内不重发");
    time = 70_000;
    await handoff.fireBefore();
    assert.equal(hits, 2, "退避期满允许再试");
});

test("after 被拒（strata 侧判定暂不载入）：原因入日志、本轮结束、等手动恢复", async () => {
    const stub = mockCalls({ afterStatus: 409, afterDetail: "free RAM 25.1 GiB < 30 GiB needed to load" });
    const handoff = createCustomCalls({ settings: () => settings(), fetchImpl: stub.fetchImpl, log: (line) => stub.logs.push(line) });
    await handoff.fireBefore();
    await handoff.fireAfter();
    assert.equal(handoff.state, "idle");
    assert.ok(stub.logs.some((line) => line.includes("free RAM 25.1 GiB < 30 GiB")), "对端的拒绝原因必须进日志");
    await handoff.fireAfter();
    assert.equal(stub.calls.filter((call) => call === "POST after").length, 1, "本轮已结束，重复终态事件不重发");
});

test("after 503 内存闸门明确拒绝：先有界重试（内存回收滞后），仍拒绝则按拒绝结束本轮不锁死", async () => {
    const detail = "free RAM 26.4 GiB < 30 GiB needed to load; click chat mode in the tray once the engine has released memory";
    let afterHits = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/before")) return new Response("{}", { status: 200 });
        afterHits++;
        return new Response(JSON.stringify({ detail }), { status: afterHits <= 1 ? 503 : 200 });
    }) as typeof fetch;
    const records: Array<{ phase: string; outcome: string; status?: number; detail?: string }> = [];
    const logs: string[] = [];
    const handoff = createCustomCalls({
        settings: () => settings(), fetchImpl, gateRetryDelayMs: 1,
        log: (line) => logs.push(line), onCall: (record) => records.push(record),
    });
    await handoff.fireBefore();
    await handoff.fireAfter();
    assert.equal(handoff.state, "idle", "载入未开始，不是交接未知，不得暂停后续提交");
    assert.equal(handoff.pendingReturnId, undefined);
    assert.equal(afterHits, 2, "闸门明确拒绝时自动重试一次即恢复");
    assert.equal(records[1]?.outcome, "rejected");
    assert.equal(records[1]?.status, 503);
    assert.equal(records[2]?.outcome, "accepted");
    assert.ok(logs.some((line) => line.includes("内存闸门拒绝")), "拒绝与重试入日志");
    await handoff.fireBefore();
    assert.equal(afterHits, 2, "本轮恢复后不重复发 after");
});

test("after 持续内存闸门拒绝：有界重试后结束本轮，不进入 after-unknown", async () => {
    const stub = mockCalls({ afterStatus: 503, afterDetail: "free RAM 26.4 GiB < 30 GiB needed to load" });
    const handoff = createCustomCalls({
        settings: () => settings(), fetchImpl: stub.fetchImpl, gateRetryDelayMs: 1,
        log: (line) => stub.logs.push(line),
    });
    await handoff.fireBefore();
    await handoff.fireAfter();
    assert.equal(handoff.state, "idle");
    assert.equal(stub.calls.filter(call => call === "POST after").length, 4, "初次 + 最多 3 次有界重试");
    await handoff.fireBefore();
    assert.equal(stub.calls.length, 6, "下一轮提交不被 UnknownHandoffError 拦截");
});

test("关闭或未配置时从不触发", async () => {
    const stub = mockCalls();
    const disabled = createCustomCalls({ settings: () => settings({ enabled: false }), fetchImpl: stub.fetchImpl });
    await disabled.fireBefore();
    await disabled.fireAfter();
    assert.deepEqual(stub.calls, []);
    const noAfter = createCustomCalls({ settings: () => ({ enabled: true, before: { method: "POST", url: "http://127.0.0.1:9/before" } }), fetchImpl: stub.fetchImpl });
    await noAfter.fireBefore();
    await noAfter.fireAfter();
    assert.deepEqual(stub.calls, ["POST before"], "未配置 after：只发 before");
    const none = createCustomCalls({ settings: () => ({ enabled: true }), fetchImpl: stub.fetchImpl });
    await none.fireBefore();
    await none.fireAfter();
    assert.deepEqual(stub.calls, ["POST before"]);
});

test("通用自定义调用设置校验，兼容从旧 Tela profile 读取", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "custom-calls-settings-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const api = localEngineApi(engine, {});
    const put = (input: unknown) => api("PUT", "/api/local-engines/calls", async () => input as Record<string, unknown>);
    const get = () => api("GET", "/api/local-engines", async () => ({}));
    type List = { data: Array<{ driver: string; profile: { calls?: unknown } }>; calls: CustomCalls; callsHandoff: { state: string } };
    try {
        engine.settings.set("local-engines.tela", { calls: { enabled: true,
            before: { method: "POST", url: "http://127.0.0.1:8080/legacy-before" } } });
        const initial = (await get()).body as List;
        assert.equal(initial.calls.enabled, true, "legacy Tela-stored calls remain effective for all engines");
        assert.deepEqual(initial.callsHandoff, { state: "idle" });

        const saved = await put({
            enabled: true, before: { method: "POST", url: "http://127.0.0.1:8080/router/unload" }, after: { method: "POST", url: "http://127.0.0.1:8080/router/load", timeoutMs: 300_000 },
        });
        assert.equal(saved.status, 200);
        assert.deepEqual((saved.body as { calls: unknown }).calls, {
            enabled: true,
            before: { method: "POST", url: "http://127.0.0.1:8080/router/unload" },
            after: { method: "POST", url: "http://127.0.0.1:8080/router/load", timeoutMs: 300_000 },
        });

        assert.equal((await put({ enabled: false, before: { method: "GET", url: "http://127.0.0.1:8080/unload?wait=1800" } })).status, 200, "查询参数允许");
        assert.equal((await put({ enabled: false, before: { url: "http://evil.example/x" } })).status, 400);
        assert.equal((await put({ enabled: false, before: { url: "http://127.0.0.1:8080/x#frag" } })).status, 400);
        assert.equal((await put({ enabled: false, before: { method: "PUT", url: "http://127.0.0.1:8080/x" } })).status, 400);
        assert.equal((await put({ enabled: false, before: { url: "" } })).status, 400);
        assert.equal((await put({ enabled: false, before: { url: "http://127.0.0.1:8080/x", timeoutMs: 10 } })).status, 400);
        assert.equal((await put({ enabled: true })).status, 400, "启用时必须至少配置一个调用");

        const after = (await get()).body as List;
        assert.equal(after.calls.enabled, false, "无效输入不得破坏已存设置");
    } finally {
        api.disposeCustomCalls();
        engine.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});

test("任务终态编排：一批跑完才触发 after；非 tela 事件与关闭后不触发", async () => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
        hits.push(String(req.url));
        res.end(JSON.stringify({ ok: true, detail: "done" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "custom-calls-flow-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const api = localEngineApi(engine, {});
    const put = (input: unknown) => api("PUT", "/api/local-engines/calls", async () => input as Record<string, unknown>);
    try {
        await put({ enabled: true, before: { method: "POST", url: base + "/before" }, after: { method: "POST", url: base + "/after" } });
        await api.fireCustomBefore();
        assert.deepEqual(hits, ["/before"]);
        // Remote task terminals do not end a local-engine batch.
        engine.bus.publish({ type: "task.updated", entityId: "x", payload: { kind: "workflow", executor: "runninghub", status: "succeeded" } });
        await sleep(60);
        assert.deepEqual(hits, ["/before"], "remote task terminal does not trigger after");
        // A ComfyUI local task terminal uses the same shared after lifecycle.
        engine.bus.publish({ type: "task.updated", entityId: "y", payload: { kind: "workflow", executor: "comfyui", status: "succeeded" } });
        for (let attempt = 0; attempt < 100 && hits.length < 2; attempt++) await sleep(20);
        assert.deepEqual(hits, ["/before", "/after"]);
        const status = (await api("GET", "/api/local-engines", async () => ({}))).body as { callsHandoff: { state: string } };
        assert.equal(status.callsHandoff.state, "idle");
        // 关闭后：before/after 都不再触发。
        await put({ enabled: false, before: { method: "POST", url: base + "/before" }, after: { method: "POST", url: base + "/after" } });
        await api.fireCustomBefore();
        engine.bus.publish({ type: "task.updated", entityId: "z", payload: { kind: "workflow", executor: "comfyui", status: "failed" } });
        await sleep(60);
        assert.deepEqual(hits, ["/before", "/after"], "关闭后不再触发");
    } finally {
        api.disposeCustomCalls();
        engine.close();
        await fs.rm(root, { recursive: true, force: true });
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("ComfyUI 提交也触发通用 before，并等本地批次结束后触发 after", async () => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => { hits.push(String(req.url)); res.end("{}"); });
    const peerBase = await new Promise<string>((resolve) => peer.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(peer.address() as { port: number }).port}`)));
    const comfy = http.createServer((_req, res) => res.end(JSON.stringify({ system: {}, devices: [] })));
    const comfyBase = await new Promise<string>((resolve) => comfy.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(comfy.address() as { port: number }).port}`)));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "custom-calls-comfyui-"));
    const engine = createEngine({ dirs: { dataDir: root }, comfyUrl: comfyBase });
    const api = localEngineApi(engine, {});
    try {
        await api("PUT", "/api/local-engines/calls", async () => ({ enabled: true,
            before: { method: "POST", url: peerBase + "/before" }, after: { method: "POST", url: peerBase + "/after" } }));
        const first = engine.tasks.create("workflow", {}, {});
        const second = engine.tasks.create("workflow", {}, {});
        engine.tasks.update(first.id, { status: "running", executor: "comfyui" });
        engine.tasks.update(second.id, { status: "running", executor: "comfyui" });
        const notify = (event: string, detail?: unknown) => engine.tasks.addEvent(first.id, event, detail ?? {});
        const release = await api.prepareGeneration("comfyui", comfyBase, false, false, new AbortController().signal, notify);
        assert.deepEqual(hits, ["/before"], "ComfyUI submit preparation fires the global before hook");
        const beforeRecord = engine.tasks.events(first.id).find(event => event.type === "custom_http_call")?.payload;
        assert.deepEqual({ ...beforeRecord, durationMs: undefined }, {
            phase: "before", method: "POST", url: peerBase + "/before", outcome: "accepted", status: 200, durationMs: undefined, detail: "{}",
        });
        assert.equal(typeof beforeRecord?.durationMs, "number");

        release();
        const firstDone = engine.tasks.update(first.id, { status: "succeeded" });
        engine.bus.publish({ type: "task.updated", entityId: first.id, payload: firstDone });
        await sleep(60);
        assert.deepEqual(hits, ["/before"], "after waits for the whole ComfyUI batch");
        const secondDone = engine.tasks.update(second.id, { status: "succeeded" });
        engine.bus.publish({ type: "task.updated", entityId: second.id, payload: secondDone });
        for (let attempt = 0; attempt < 100 && hits.length < 2; attempt++) await sleep(20);
        assert.deepEqual(hits, ["/before", "/after"]);
        const afterRecord = engine.tasks.events(second.id).find(event => event.type === "custom_http_call")?.payload;
        assert.deepEqual({ ...afterRecord, durationMs: undefined }, {
            phase: "after", method: "POST", url: peerBase + "/after", outcome: "accepted", status: 200, durationMs: undefined, detail: "{}",
        });
        assert.equal(typeof afterRecord?.durationMs, "number");
    } finally {
        api.disposeCustomCalls(); engine.close();
        await fs.rm(root, { recursive: true, force: true });
        await Promise.all([peer, comfy].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    }
});

test("parallel submissions share a single in-flight before, including a rejected attempt", async () => {
    for (const status of [200, 409]) {
        let releases!: () => void;
        const latch = new Promise<void>(resolve => { releases = resolve; });
        let hits = 0;
        const calls = createCustomCalls({ settings: () => settings(), fetchImpl: async () => {
            hits++; await latch; return new Response("{}", { status });
        } });
        const attempts = Array.from({ length: 12 }, () => calls.fireBefore());
        releases(); await Promise.all(attempts);
        assert.equal(hits, 1);
        assert.equal(calls.state, status === 200 ? "active" : "idle");
        await calls.fireBefore();
        assert.equal(hits, status === 200 ? 1 : 2);
    }
});

test("unconfirmed return survives SQLite restart; HTTP rejects before executor and records not_submitted", async () => {
    const hits: string[] = [];
    const peer = http.createServer((req, res) => {
        const route = String(req.url);
        if (route === "/before" || route === "/after" || req.method === "POST") hits.push(route);
        res.writeHead(route === "/after" ? 202 : 200, { "content-type": "application/json" }).end(
            JSON.stringify({ ready: true, jobs_queued: 0, jobs_in_progress: 0 }));
    });
    const listen = async (server: http.Server) => {
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    };
    const close = (server: http.Server) => new Promise<void>(resolve => {
        server.close(() => resolve()); server.closeAllConnections();
    });
    const origin = await listen(peer);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "custom-calls-restart-"));
    const opts = { dirs: { dataDir: root }, tela: { url: origin }, comfyUrl: origin };
    let engine = createEngine(opts), gateway: http.Server | undefined;
    const api = localEngineApi(engine, {});
    try {
        const cfg = { enabled: true, before: { method: "POST", url: origin + "/before" },
            after: { method: "POST", url: origin + "/after" } };
        assert.equal((await api("PUT", "/api/local-engines/calls", async () => cfg)).status, 200);
        await api.fireCustomBefore();
        engine.bus.publish({ type: "task.updated", entityId: "finished", payload: { kind: "tela:video", status: "succeeded" } });
        let id = "";
        for (let i = 0; i < 100 && !id; i++) {
            const { body } = await api("GET", "/api/local-engines", async () => ({}));
            id = (body as { callsHandoff?: { pendingReturnId?: string } }).callsHandoff?.pendingReturnId || "";
            if (!id) await sleep(10);
        }
        assert.ok(id); assert.deepEqual(hits, ["/before", "/after"]);
        api.disposeCustomCalls(); engine.close();
        engine = createEngine(opts);
        gateway = createEngineServer(engine, { token: "test" });
        const base = await listen(gateway);
        const requestId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        const headers = { authorization: "Bearer test", "content-type": "application/json", "x-canvas-video-request-id": requestId };
        const post = (url: string, body: unknown) => fetch(base + url, { method: "POST", headers, body: JSON.stringify(body) });
        const result = await post("/v1/videos", { model: "tela-h3", prompt: "fixture" });
        assert.equal(result.status, 409);
        assert.equal((await result.json() as { error: { code: string } }).error.code, "local_engine_handoff_unknown");
        const receipt = await fetch(base + "/v1/video-submissions/" + requestId, { headers });
        assert.equal((await receipt.json() as { outcome: string }).outcome, "not_submitted");
        assert.equal((await post("/api/local-engines/calls/confirm-return", { pendingReturnId: "stale" })).status, 409);
        assert.equal((await post("/api/local-engines/calls/confirm-return", { pendingReturnId: id })).status, 200);
        assert.equal((await post("/api/local-engines/calls/confirm-return", { pendingReturnId: id })).status, 409);
        assert.deepEqual(hits, ["/before", "/after"], "neither a withheld submission nor a confirmation invokes the peer");
    } finally {
        if (gateway) await close(gateway);
        api.disposeCustomCalls(); engine.close();
        await close(peer); await fs.rm(root, { recursive: true, force: true });
    }
});

test("custom HTTP call records include the response body or transport error as detail, bounded", async () => {
    const records: Array<{ outcome: string; status?: number; detail?: string }> = [];
    const cases = [
        { body: JSON.stringify({ detail: "unloaded strata" }), status: 200, expect: "unloaded strata" },
        { body: JSON.stringify({ error: { message: "insufficient free RAM" } }), status: 409, expect: "insufficient free RAM" },
        { body: "x".repeat(500), status: 200, expect: "x".repeat(200) },
    ];
    for (const item of cases) {
        const calls = createCustomCalls({
            settings: () => ({ enabled: true, before: { method: "POST", url: "http://127.0.0.1:9/before" } }),
            fetchImpl: async () => new Response(item.body, { status: item.status }),
            onCall: (record) => records.push(record),
        });
        await calls.fireBefore();
    }
    const failing = createCustomCalls({
        settings: () => ({ enabled: true, before: { method: "POST", url: "http://127.0.0.1:9/before" } }),
        fetchImpl: async () => { throw new Error("connect ECONNREFUSED"); },
        onCall: (record) => records.push(record),
    });
    await failing.fireBefore();

    assert.deepEqual(records.map(r => [r.status, r.outcome, r.detail]), [
        [200, "accepted", "unloaded strata"],
        [409, "rejected", "insufficient free RAM"],
        [200, "accepted", "x".repeat(200)],
        [undefined, "unknown", "Error: connect ECONNREFUSED"],
    ]);
});
