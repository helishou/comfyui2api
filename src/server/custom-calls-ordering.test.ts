import assert from "node:assert/strict";
import http from "node:http";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { createCustomCalls, UnknownHandoffError, type CustomCalls } from "./custom-calls.js";

function gate() {
    let open!: () => void;
    const wait = new Promise<void>(resolve => { open = resolve; });
    return { wait, open };
}
const config = (base: string): CustomCalls => ({
    enabled: true, before: { url: base + "/unload", method: "POST" },
    after: { url: base + "/load", method: "POST", timeoutMs: 5000 },
});

test("no unload can interrupt a load; admission bursts coalesce per completed cycle", async () => {
    const loads = [gate(), gate()], entered = [gate(), gate()];
    const events: string[] = [], sent: string[] = [];
    let loading = false, round = 0, interrupted = false;
    const server = http.createServer(async (req, res) => {
        if (req.url === "/unload") {
            interrupted ||= loading;
            events.push("unload");
        } else {
            const index = round++;
            events.push("load:start"); loading = true; entered[index]?.open();
            res.writeHead(200); res.write("start"); // Headers alone are not a completed stream.
            await loads[index]?.wait;
            events.push("load:done"); loading = false;
        }
        res.end("done");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const calls = createCustomCalls({ settings: () => config(base), fetchImpl: (url, init) => {
        sent.push(new URL(String(url)).pathname); return fetch(url, init);
    } });
    try {
        await calls.fireBefore();
        for (let i = 0; i < loads.length; i++) {
            const returning = calls.fireAfter();
            await entered[i].wait;
            const duplicateTerminal = calls.fireAfter();
            let dispatched = 0;
            const admissions = Array.from({ length: 12 }, () => calls.fireBefore().then(() => { dispatched++; }));
            await turn();
            assert.equal(dispatched, 0);
            assert.equal(sent.filter(p => p === "/unload").length, i + 1, "no destructive request left the gateway");
            assert.equal(calls.state, "calling-after");
            loads[i].open();
            await Promise.all([returning, duplicateTerminal, ...admissions]);
            assert.equal(calls.state, "active");
            assert.equal(dispatched, 12);
        }
        assert.equal(interrupted, false);
        assert.deepEqual(events, ["unload", "load:start", "load:done", "unload", "load:start", "load:done", "unload"]);
    } finally {
        for (const load of loads) load.open();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test("timeouts, truncated responses, 202, 408, 429 and 5xx cannot unlock a return, even after restart", async () => {
    for (const kind of ["timeout", "body", "202", "408", "429", "500", "502", "503", "504"]) {
        const hits: string[] = [];
        const began = gate(), fail = gate();
        let marker: string | undefined;
        const opts = {
            settings: () => config("http://127.0.0.1:9"),
            pendingReturn: { read: () => marker, write: (id: string | undefined) => { marker = id; } },
            fetchImpl: async (url: Parameters<typeof fetch>[0]) => {
                const path = new URL(String(url)).pathname;
                hits.push(path);
                if (path === "/unload") return new Response("{}");
                assert.ok(marker, "record exists before after crosses the process boundary");
                began.open(); await fail.wait;
                if (kind === "timeout") throw new DOMException("deadline", "TimeoutError");
                if (kind === "body") return new Response(new ReadableStream({ start(c) { c.error(new Error("incomplete")); } }));
                return new Response("gateway reply", { status: Number(kind) });
            },
        };
        const calls = createCustomCalls(opts);
        await calls.fireBefore(); const pending = calls.fireAfter(); await began.wait;
        assert.equal(calls.confirmReturn(marker!), false, "can't clear an observed live flight");
        const restart = createCustomCalls(opts);
        await assert.rejects(restart.fireBefore(), UnknownHandoffError);
        const burst = Array.from({ length: 8 }, () => assert.rejects(calls.fireBefore(), UnknownHandoffError));
        fail.open(); await Promise.all([pending, ...burst]);
        assert.equal(calls.state, "after-unknown");
        await assert.rejects(calls.fireBefore(), UnknownHandoffError);
        assert.equal(calls.confirmReturn("previous-cycle"), false);
        assert.deepEqual(hits, ["/unload", "/load"]);
        assert.equal(calls.confirmReturn(calls.pendingReturnId!), true);
        assert.equal(marker, undefined);
        assert.deepEqual(hits, ["/unload", "/load"], "confirmation sends nothing");
        await calls.fireBefore();
        assert.deepEqual(hits, ["/unload", "/load", "/unload"]);
    }
});

test("explicit after rejection releases waiters; changed settings are read after handoff", async () => {
    for (const enabled of [true, false]) {
        const releasing = gate(), hits: string[] = [];
        let cfg = config("http://127.0.0.1:9");
        const calls = createCustomCalls({ settings: () => cfg, fetchImpl: async url => {
            const path = new URL(String(url)).pathname; hits.push(path);
            if (path === "/load") { await releasing.wait; return new Response("refused", { status: 409 }); }
            return new Response("done");
        } });
        await calls.fireBefore(); const after = calls.fireAfter(); const next = calls.fireBefore();
        cfg = { ...cfg, enabled, before: { method: "POST", url: "http://127.0.0.1:9/new-before" } };
        assert.deepEqual(hits, ["/unload", "/load"]);
        releasing.open(); await Promise.all([after, next]);
        assert.deepEqual(hits, enabled ? ["/unload", "/load", "/new-before"] : ["/unload", "/load"]);
    }
});
