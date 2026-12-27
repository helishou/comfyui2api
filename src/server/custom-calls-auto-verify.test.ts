import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createCustomCalls, type CustomCalls } from "./custom-calls.js";
import { createStrataReturnVerifier } from "./strata-return-verifier.js";

const config = (): CustomCalls => ({
    enabled: true,
    before: { method: "POST", url: "http://127.0.0.1:8080/router/unload" },
    after: { method: "POST", url: "http://127.0.0.1:8080/router/load" },
});

async function until(check: () => boolean, label: string, timeoutMs = 2_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (check()) return;
        await sleep(10);
    }
    assert.fail(`等待超时：${label}`);
}

test("after 结果未确认时，可证明的对端完成证据自动解除暂停且不重发 after", async () => {
    const hits: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
        const url = String(input);
        hits.push(url);
        if (url.endsWith("/unload")) return new Response("{}", { status: 200 });
        return new Response("gateway reply", { status: 202 });
    }) as typeof fetch;
    let marker: string | undefined;
    let startedAt: number | undefined;
    let proven = false;
    const logs: string[] = [];
    const calls = createCustomCalls({
        settings: config,
        fetchImpl,
        log: (line) => logs.push(line),
        pendingReturn: { read: () => marker, write: (id) => { marker = id; } },
        pendingReturnStartedAt: { read: () => startedAt, write: (at) => { startedAt = at; } },
        verifyReturn: async ({ returnId, startedAt: at }) => {
            assert.equal(returnId, marker);
            assert.ok(at && at > 0, "after 发起时刻必须落盘并传给核验器");
            return proven;
        },
        autoVerifyIntervalMs: 5,
        autoVerifyMaxMs: 1_000,
    });
    await calls.fireBefore();
    await calls.fireAfter();
    assert.equal(calls.state, "after-unknown");
    assert.ok(calls.autoVerifying);
    assert.ok(marker && startedAt);
    proven = true;
    await until(() => calls.state === "idle", "自动核验解除暂停");
    assert.equal(calls.pendingReturnId, undefined);
    assert.equal(marker, undefined);
    assert.equal(startedAt, undefined);
    assert.equal(hits.filter(u => u.endsWith("/load")).length, 1, "自动核验不重发 after");
    assert.ok(logs.some(line => line.includes("已自动核对对端状态")), "自动解除写入日志");
    await calls.fireBefore();
    assert.equal(hits.filter(u => u.endsWith("/unload")).length, 2, "下一轮正常触发 before");
    calls.close();
});

test("网关重启后从持久化交接恢复，自动核对并解除暂停", async () => {
    const marker = "return-after-restart";
    const startedAt = Date.now();
    const store = { marker: marker as string | undefined, startedAt: startedAt as number | undefined };
    let seenAt = 0;
    const calls = createCustomCalls({
        settings: config,
        pendingReturn: { read: () => store.marker, write: (id) => { store.marker = id; } },
        pendingReturnStartedAt: { read: () => store.startedAt, write: (at) => { store.startedAt = at; } },
        verifyReturn: async ({ startedAt: at }) => { seenAt = at; return true; },
        autoVerifyIntervalMs: 5,
        autoVerifyMaxMs: 1_000,
    });
    assert.equal(calls.state, "after-unknown");
    await until(() => calls.state === "idle", "重启后自动核对解除暂停");
    assert.equal(seenAt, startedAt);
    assert.equal(store.marker, undefined);
    assert.equal(store.startedAt, undefined);
    calls.close();
});

test("证据不足时保持保守暂停，核验器不误放行，人工确认仍有效", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/unload")) return new Response("{}", { status: 200 });
        return new Response("gateway reply", { status: 502 });
    }) as typeof fetch;
    let marker: string | undefined;
    const calls = createCustomCalls({
        settings: config,
        fetchImpl,
        pendingReturn: { read: () => marker, write: (id) => { marker = id; } },
        verifyReturn: async () => false,
        autoVerifyIntervalMs: 5,
        autoVerifyMaxMs: 80,
    });
    await calls.fireBefore();
    await calls.fireAfter();
    assert.equal(calls.state, "after-unknown");
    await assert.rejects(calls.fireBefore(), /解除暂停/);
    await sleep(120);
    assert.equal(calls.state, "after-unknown", "证据不足绝不自动解锁");
    assert.equal(calls.confirmReturn("wrong-id"), false);
    assert.equal(calls.confirmReturn(marker!), true);
    assert.equal(calls.state, "idle");
    calls.close();
});

test("Strata /status 核验器：仅当本轮 after 之后成功载入且无在途请求才放行", async t => {
    const clock = new Date(2026, 11, 27, 21, 30, 0).getTime();
    const status = {
        inflight: 0,
        target: "qwen4-35b-a3b-nvfp4",
        last_load: { at: "21:30:00", ok: true, model: "qwen4-35b-a3b-nvfp4" },
    };
    let statusCalls = 0;
    const server = http.createServer((req, res) => {
        if (req.url === "/status") {
            statusCalls++;
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(status));
        } else {
            res.writeHead(404).end();
        }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const verify = createStrataReturnVerifier(fetch, () => clock);
    const ctx = {
        returnId: "r1", startedAt: clock - 5_000,
        after: { method: "POST" as const, url: `http://127.0.0.1:${port}/router/load` },
        signal: new AbortController().signal,
    };
    t.after(() => { server.closeAllConnections(); server.close(); });

    assert.equal(await verify(ctx), true, "本轮之后成功载入 + inflight=0 可证明完成");
    assert.equal(await verify({ ...ctx, startedAt: clock + 10_000 }), false, "早于 after 发起的旧载入不放行");
    assert.equal(await verify({ ...ctx, after: { method: "POST", url: `http://127.0.0.1:${port}/router/unload` } }), false, "非 load 端点不核验");
    assert.equal(statusCalls, 2, "非 load 端点不请求 /status");

    status.inflight = 1;
    assert.equal(await verify({ ...ctx, startedAt: clock - 5_000 }), false, "有在途请求不放行");
    status.inflight = 0;
    status.last_load = { at: "21:30:00", ok: false, model: status.target };
    assert.equal(await verify({ ...ctx, startedAt: clock - 5_000 }), false, "载入失败不放行");
    status.last_load = { at: "21:00:00", ok: true, model: status.target };
    assert.equal(await verify({ ...ctx, startedAt: 0 }), false, "超过 10 分钟的旧记录不放行");
    status.last_load = { at: "21:30:00", ok: true, model: "other-model" };
    assert.equal(await verify({ ...ctx, startedAt: clock - 5_000 }), false, "载入非目标模型不放行");
});
