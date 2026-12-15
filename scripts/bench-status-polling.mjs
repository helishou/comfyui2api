// node --import tsx scripts/bench-status-polling.mjs <unmodified checkout>
// No provider: stub GET /queue, then exercise real status endpoints over loopback + temporary SQLite.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

if (!process.argv[2]) throw Error("Pass the unmodified checkout directory.");
const fixtures = [];
async function setup(dir) {
    const load = name => import(pathToFileURL(resolve(dir, "src", name + ".ts")).href);
    const { createEngine } = await load("server/engine");
    const { createEngineServer } = await load("server/http");
    const { H3ExecutionQueue } = await load("runtime/h3-queue");
    const { readComfyQueueState } = await load("comfyui/execution-clock");
    const dataDir = mkdtempSync(join(tmpdir(), "polling-"));
    const engine = createEngine({ dirs: { dataDir, mediaDir: join(dataDir, "media") }, comfyUrl: "http://127.0.0.1:1" });
    const server = createEngineServer(engine);
    fixtures.push({ engine, server, dataDir });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const { db, tasks } = engine;
    const chunk = "x".repeat(128 * 1024);
    for (let i = 0; i < 32; ++i) tasks.create("canvas-h3-run", { prompt: chunk }, { graph: chunk });
    db.exec("UPDATE tasks SET status = 'awaiting_confirmation'");
    tasks.create("sample", "workflow", { image: chunk.repeat(4) }, { graph: chunk.repeat(4), seconds: "8", size: "720x1280" });
    tasks.update("sample", { status: "running", progress: 0.3, model: "sample" });
    db.exec("UPDATE tasks SET created_at='2026-01-01T00:00:00Z', updated_at='2026-01-01T00:00:01Z'; UPDATE task_events SET created_at='2026-01-01T00:00:01Z'");
    const { get, list } = tasks;
    let full = 0;
    tasks.get = id => { full++; return get(id); };
    tasks.list = filter => { const rows = list(filter); full += rows.length; return rows; };
    return {
        async probe() {
            let requests = 0;
            const original = globalThis.fetch;
            const reply = JSON.stringify({ queue_running: [[1, "p0"]], queue_pending: Array.from({ length: 62 }, (_, i) => [i + 2, "p" + (i + 1)]) });
            globalThis.fetch = async (url, init) => {
                assert.equal(url, "http://mock/queue");
                assert.equal(init.method ?? "GET", "GET");
                requests++;
                return new Response(reply);
            };
            try {
                const output = await Promise.all(Array.from({ length: 64 }, (_, i) =>
                    readComfyQueueState("http://mock", "p" + i, new AbortController().signal)));
                assert.equal(output.filter(r => r.running).length, 1);
                assert.equal(output.filter(r => r.queued).length, 63);
                return { output, count: requests };
            } finally { globalThis.fetch = original; }
        },
        restart() {
            full = 0;
            const output = new H3ExecutionQueue(tasks, engine.settings, true).status();
            assert.equal(output.local.active, 32);
            return { output, count: full };
        },
        async http() {
            full = 0;
            const hash = createHash("sha256");
            for (const route of ["/api/tasks/sample", "/v1/tasks/sample", "/v1/videos/sample", "/v1/videos/sample/preview"]) {
                const res = await fetch(base + route);
                assert.equal(res.status, route.endsWith("preview") ? 404 : 200);
                hash.update(await res.text());
            }
            return { output: hash.digest("hex"), count: full };
        },
    };
}
try {
    const both = [await setup(process.argv[2]), await setup(".")];
    for (const name of ["probe", "restart", "http"]) {
        const times = [[], []];
        const counts = [[], []];
        for (let i = 0; i < 13; i++) {
            const results = [];
            for (const side of i % 2 ? [1, 0] : [0, 1]) {
                const start = performance.now();
                const { output, count } = await both[side][name]();
                if (i >= 2) times[side].push(performance.now() - start);
                results[side] = output;
                counts[side].push(count);
            }
            assert.deepEqual(results[0], results[1]);
        }
        for (const reads of counts) assert.equal(new Set(reads).size, 1);
        console.log(JSON.stringify({ name, samples: 11, medianMs: times.map(xs => +xs.sort((a,b) => a-b)[5].toFixed(3)),
            [name === "probe" ? "requests" : "fullTaskReads"]: counts.map(xs => xs[0]), identical: true }));
    }
} finally {
    for (const { engine, server, dataDir } of fixtures) {
        await new Promise(resolve => server.close(resolve));
        engine.close();
        rmSync(dataDir, { recursive: true, force: true });
    }
}
