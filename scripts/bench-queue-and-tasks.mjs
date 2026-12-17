// node --import tsx scripts/bench-queue-and-tasks.mjs <baseline checkout>
// 仅本机回环、临时 SQLite。队列被等待确认占满，不执行任何工作流。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const baseline = process.argv[2];
if (!baseline) throw Error("Pass an unmodified baseline checkout.");
const roots = [];
const fixtures = [];
async function setup(dir) {
    const load = name => import(pathToFileURL(resolve(dir, "src", name + ".ts")).href);
    const { createEngine } = await load("server/engine");
    const { createEngineServer } = await load("server/http");
    const { H3ExecutionQueue } = await load("runtime/h3-queue");
    const dataDir = mkdtempSync(join(tmpdir(), "queue-tasks-"));
    roots.push(dataDir);
    const engine = createEngine({ dirs: { dataDir }, comfyUrl: "http://127.0.0.1:1" });
    const { tasks, settings, db } = engine;
    const server = createEngineServer(engine);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    fixtures.push({ engine, server });
    const queue = new H3ExecutionQueue(tasks, settings, true);
    queue.holdForConfirmation("hold");
    let work = 0;
    for (let i = 0; i < 1000; i++) {
        const task = tasks.create("job-" + i, "canvas-h3-run", {}, {});
        queue.enqueue(task, "local", async () => { work++; });
    }
    queue.activate();
    const text = "x".repeat(128 * 1024);
    for (let i = 0; i < 50; i++) {
        const id = "result-" + i;
        tasks.create(id, "workflow", { text }, { text });
        tasks.update(id, { status: "succeeded", result: { media: [{ storageKey: id }] } });
    }
    db.exec("UPDATE tasks SET created_at = printf('%06d', rowid), updated_at = '2026-01-01T00:00:00Z'");
    const get = settings.get;
    let reads = 0;
    settings.get = key => { reads++; return get(key); };
    return {
        runQueue() {
            reads = 0;
            const start = performance.now();
            queue.refresh();
            const elapsed = performance.now() - start;
            assert.equal(work, 0);
            return { elapsed, reads, output: queue.status() };
        },
        async runList() {
            const start = performance.now();
            const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/tasks?status=succeeded&limit=50");
            const text = await res.text();
            const elapsed = performance.now() - start;
            assert.equal(res.status, 200);
            assert.equal(JSON.parse(text).data.length, 50);
            return { elapsed, output: createHash("sha256").update(text).digest("hex") };
        },
    };
}
try {
    const runs = [await setup(baseline), await setup(".")];
    const med = values => values.sort((a,b) => a - b)[Math.floor(values.length/2)];
    for (const name of ["runQueue", "runList"]) {
        const timings = [[], []];
        let pair;
        for (let i = 0; i < 13; i++) {
            pair = [];
            for (const side of i % 2 ? [1, 0] : [0, 1]) {
                pair[side] = await runs[side][name]();
                if (i >= 2) timings[side].push(pair[side].elapsed);
            }
            assert.deepEqual(pair[0].output, pair[1].output);
        }
        console.log(JSON.stringify({ name, samples: 11, medianMs: timings.map(med), reads: pair.map(x=>x.reads), output: pair[0].output }));
    }
} finally {
    for (const { engine, server } of fixtures) {
        await new Promise(resolve => server.close(resolve));
        engine.close();
    }
    for (const root of roots) rmSync(root, { recursive: true, force: true });
}
