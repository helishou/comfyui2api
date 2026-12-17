// node --import tsx scripts/bench-prompt-observer.mjs [path-to-other-checkout]
// Public engine entry point, fake provider + clock, real SQLite and streamed media.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const { createEngine } = await import(pathToFileURL(resolve(process.argv[2] ?? ".", "src/server/engine.ts")).href);
const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
const prompt = "bench-prompt";
const task = "bench-task";
const output = { "9": { images: [{ filename: "final.png" }] } };

for (const scenario of ["queued", "running", "socket"]) {
    test(scenario, { timeout: 5000 }, async (t) => {
        const root = mkdtempSync(join(tmpdir(), "prompt-bench-"));
        const engine = createEngine({ dirs: { dataDir: root, mediaDir: join(root, "media") }, comfyUrl: "http://fake.test" });
        const original = globalThis.WebSocket;
        t.after(() => { globalThis.WebSocket = original; engine.close(); rmSync(root, { recursive: true, force: true }); });
        t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
        const requests = { submit: 0, queue: 0, history: 0, view: 0 };
        let ws;
        globalThis.WebSocket = class { constructor() { ws = this; } close() {} };
        let ready = false, viewAt;
        t.mock.method(globalThis, "fetch", async (input) => {
            const url = new URL(input);
            const pending = scenario === "queued" && !ready;
            switch (url.pathname) {
                case "/prompt":
                    requests.submit++;
                    return Response.json({ prompt_id: prompt });
                case "/queue":
                    requests.queue++;
                    return Response.json({ [pending ? "queue_pending" : "queue_running"]: [[1, prompt, {}, { client_id: task }]] });
                case "/history/" + prompt:
                    requests.history++;
                    return Response.json(ready && scenario !== "socket"
                        ? { [prompt]: { status: { status_str: "success", completed: true }, outputs: output } } : {});
                case "/view":
                    requests.view++;
                    viewAt = Date.now();
                    return new Response(png);
                default: throw new Error("Unexpected " + url.pathname);
            }
        });
        const result = engine.executor.run(
            { "9": { class_type: "SaveImage", inputs: { filename_prefix: "test" } } },
            { title: "bench", fields: [], outputNodes: ["9"] }, {}, task, undefined, "bench", task,
        );
        const polls = scenario === "socket" ? 1 : 120;
        await tick();
        for (let i = 1; i < polls; i++) { t.mock.timers.tick(1500); await tick(); }
        const readyAt = Date.now();
        ready = true;
        if (scenario === "socket") ws.onmessage({ data: JSON.stringify({ type: "execution_success", data: { prompt_id: prompt, output } }) });
        await tick();
        if (!requests.view) t.mock.timers.tick(1500);
        const completed = await result;
        const waitToViewMs = viewAt - readyAt;
        assert.equal(completed.promptId, prompt);
        assert.deepEqual(completed.media.map((out) => out.filename), ["final.png"]);
        assert.equal(requests.submit, 1);
        assert.equal(requests.view, 1);
        assert.equal(engine.tasks.get(task).status, "succeeded");
        assert.equal(engine.executor.owns(task), false);
        console.log(JSON.stringify({ scenario, polls, requests, total: Object.values(requests).reduce((a, b) => a + b), waitToViewMs }));
    });
}
