import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createEngine } from "../server/engine.js";

async function listen(server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return address.port;
}

// Tela-only fixture: its live listener is not also an independent ComfyUI.
async function offlineComfyAddress() {
    const peer = createServer();
    const port = await listen(peer);
    await new Promise<void>(done => peer.close(() => done()));
    return "http://127.0.0.1:" + port;
}

async function until(ready: () => Promise<boolean> | boolean, label: string, timeoutMs = 12_000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await ready())) {
        if (Date.now() > deadline) assert.fail("等待超时：" + label);
        await delay(40);
    }
}

async function startCli(dataDir: string, comfy: string, telaUrl?: string) {
    const probe = createServer();
    const port = await listen(probe);
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const base = "http://127.0.0.1:" + port;
    const entry = process.env.COMFYUI2API_TEST_DIST === "1" ? "../../dist/cli/serve.js" : "./serve.ts";
    const cli = spawn(process.execPath, [
        ...(entry.endsWith(".ts") ? ["--import", "tsx"] : []), fileURLToPath(new URL(entry, import.meta.url)),
        "serve", "--data-dir", dataDir, "--comfy", comfy, "--host", "127.0.0.1", "--port", String(port),
    ], { env: { PATH: process.env.PATH, HOME: dataDir, NODE_OPTIONS: process.env.NODE_OPTIONS, COMFYUI2API_TELA_URL: telaUrl, COMFYUI2API_LAUNCH_ON_DEMAND: "0" } });
    let output = "";
    cli.stdout.on("data", chunk => { output += chunk; });
    cli.stderr.on("data", chunk => { output += chunk; });
    const done = once(cli, "exit");
    const stop = async () => { cli.kill("SIGTERM"); await done; };
    try {
        await until(() => {
            assert.equal(cli.exitCode, null, output);
            return output.includes(base);
        }, "CLI 启动");
    } catch (err) { await stop(); throw err; }
    const call = async (path: string, body?: object, status?: number) => {
        const res = await fetch(base + path, {
            ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(5000),
        });
        const text = await res.text();
        if (status !== undefined) assert.equal(res.status, status, path + " " + text);
        else assert.ok(res.ok, path + " " + text);
        return JSON.parse(text);
    };
    return { base, call, stop };
}

// 真子进程、SQLite、工作流提交、媒体归档和重启，只用回环 HTTP 服务代替 GPU。
test("CLI：入队、取消和重启接回后，任务、媒体与运行历史一致，绝不重复提交", { timeout: 150_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "comfy-cli-"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    const submitted: string[] = [], cancelled: object[] = [];
    const pending = new Set<string>();
    const seenPending = new Set<string>();
    const prompt = (id: string) => [1, "p-" + id, {}, { client_id: id }];
    const upstream = createServer(async (req, res) => {
        const path = new URL(req.url!, "http://127.0.0.1").pathname;
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = raw && JSON.parse(raw);
        res.setHeader("content-type", "application/json");
        if (path === "/prompt") {
            submitted.push(body.client_id);
            if (body.client_id !== "immediate") pending.add(body.client_id);
            return res.end(JSON.stringify({ prompt_id: "p-" + body.client_id }));
        }
        if (path === "/queue" && req.method === "GET") {
            pending.forEach(id => seenPending.add(id));
            return res.end(JSON.stringify({ queue_running: [], queue_pending: [...pending].map(prompt) }));
        }
        if (path === "/queue" || path === "/interrupt") {
            cancelled.push(body);
            if (body.delete) pending.delete(body.delete[0].slice(2));
        }
        // 完成时间较早，最近 200 条列表已不包含它，按回执查详情仍有产物。
        if (path === "/history") {
            return res.end(JSON.stringify(Object.fromEntries(Array.from({ length: 200 }, (_, i) =>
                ["p-new-" + i, { prompt: prompt("new-" + i) }]))));
        }
        const id = path.slice("/history/p-".length);
        if (path === "/history/p-immediate" || (path === "/history/p-finished" && !pending.has("finished"))) {
            return res.end(JSON.stringify({ ["p-" + id]: {
                prompt: prompt(id), status: { status_str: "success", completed: true },
                outputs: { "1": { images: [{ filename: "final.png", type: "output" }] } },
            } }));
        }
        if (path === "/view") { res.setHeader("content-type", "image/png"); return res.end(png); }
        res.end("{}");
    });
    const comfy = "http://127.0.0.1:" + await listen(upstream);
    let cli: Awaited<ReturnType<typeof startCli>> | undefined;
    try {
        cli = await startCli(dir, comfy);
        const { name } = await cli.call("/api/workflows", {
            name: "test.json", workflow: { "1": { class_type: "SaveImage", inputs: { filename_prefix: "test" } } },
        });
        const run = "/api/workflows/" + name + "/run";
        const first = cli.call;
        assert.equal((await first(run, { clientTaskId: "immediate", fields: { width: 480, height: 720 } })).taskId, "immediate");
        await until(async () => (await first("/api/tasks/immediate")).status === "succeeded", "首次归档");
        for (const id of ["finished", "cancel", "lost"]) {
            assert.equal((await cli.call(run, { clientTaskId: id })).taskId, id);
            await until(async () => seenPending.has(id) && (await first("/api/tasks/" + id)).events.some(
                (e: { type: string }) => e.type === "submitted"), "提交 " + id);
        }
        await cli.stop();
        pending.delete("finished");
        pending.delete("lost");
        cli = await startCli(dir, comfy);
        const { call, base } = cli;
        // Ordinary recovery deliberately requires three independently confirmed
        // misses (30s, then 60s), rather than immediately failing an old receipt.
        await until(async () => (await call("/api/tasks/lost")).status === "failed", "确认已丢失的回执", 110_000);
        await until(async () => (await call("/v1/tasks/finished")).status !== "running", "历史任务落盘");
        const task = await call("/v1/tasks/finished");
        assert.equal(task.status, "succeeded", task.error);
        assert.equal(task.media.length, 1);
        assert.equal(new URL(task.media[0].url).origin, base);
        assert.deepEqual(Buffer.from(await (await fetch(task.media[0].url)).arrayBuffer()), png);
        assert.equal((await call("/v1/tasks/cancel/cancel", {})).status, "cancelled");
        assert.equal((await call("/api/tasks/cancel/cancel", {})).status, "cancelled");
        await until(() => cancelled.length >= 2, "定向取消");
        assert.equal(cancelled.length, 2);
        assert.deepEqual(new Set(cancelled), new Set([{ delete: ["p-cancel"] }, { prompt_id: "p-cancel" }]));
        assert.equal((await call(run, { clientTaskId: "immediate", fields: { height: 720, width: 480 } })).taskId, "immediate");
        const mismatch = await call(run, { clientTaskId: "immediate", fields: { width: 1080, height: 720 } }, 409);
        assert.equal(mismatch.error.code, "idempotency_conflict");
        const another = await call("/api/workflows", {
            name: "another.json", workflow: { "1": { class_type: "SaveImage", inputs: { filename_prefix: "another" } } },
        });
        assert.equal((await call("/api/workflows/" + another.name + "/run", {
            clientTaskId: "immediate", fields: { width: 480, height: 720 },
        }, 409)).error.code, "idempotency_conflict");
        assert.deepEqual(submitted, ["immediate", "finished", "cancel", "lost"]);
        assert.equal((await call("/api/tasks/immediate")).status, "succeeded");
        const logs = (await call("/api/logs")).data;
        assert.equal(logs.length, 4);
        const byId = Object.fromEntries(logs.map((l: { runtimeTaskId: string }) => [l.runtimeTaskId, l]));
        assert.deepEqual([byId.finished.status, byId.cancel.status, byId.lost.status], ["success", "cancelled", "failed"]);
        assert.equal(byId.finished.outputs[0].storageKey, task.media[0].storage_key);
        assert.ok(byId.cancel.finishedAt && byId.lost.error);
        const [summary] = (await call("/api/logs/summary")).data;
        assert.deepEqual([summary.total, summary.succeeded, summary.failed, summary.running], [4, 2, 1, 0]);
    } finally {
        await cli?.stop();
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});


test("CLI: RunningHub restart observes a saved receipt but does not resubmit an unknown create", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "runninghub-cli-"));
    const requests: Array<{ endpoint: string; taskId: string }> = [];
    const upstream = createServer(async (req, res) => {
        const endpoint = new URL(req.url!, "http://127.0.0.1").pathname;
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        requests.push({ endpoint, taskId: body.taskId });
        res.setHeader("content-type", "application/json");
        if (endpoint === "/openapi/v2/query" && body.taskId === "existing-remote-receipt") {
            return res.end(JSON.stringify({ code: 0, status: "SUCCESS", results: [{ nodeId: "1", text: "Recovered result" }] }));
        }
        res.statusCode = 400;
        res.end(JSON.stringify({ code: 400 }));
    });
    const base = "http://127.0.0.1:" + await listen(upstream);
    let cli: Awaited<ReturnType<typeof startCli>> | undefined;
    try {
        const engine = createEngine({ dirs: { dataDir: dir }, comfyUrl: base });
        try {
            const { tasks } = engine;
            engine.runningHub.setConfig({ baseUrl: base, apiKey: "fake-local-test-key" });
            tasks.create("cloud-accepted", "runninghub:workflow", {}, { runninghubMode: "workflow" });
            tasks.update("cloud-accepted", { status: "running", progress: 0.05 });
            tasks.addEvent("cloud-accepted", "submitted", { backend: "runninghub", taskId: "existing-remote-receipt" });
            for (let index = 0; index < 105; index += 1) {
                const id = "unrelated-" + index;
                tasks.create(id, "workflow", {}, {});
                tasks.update(id, { status: "running" });
            }
            engine.db.exec("UPDATE tasks SET created_at = '2020-01-01T00:00:00Z' WHERE id = 'cloud-accepted'");
            tasks.create("cloud-unknown", "runninghub:workflow", {}, { runninghubMode: "workflow" });
            tasks.addEvent("cloud-unknown", "h3_dispatching", { provider: "runninghub" });
        } finally { engine.close(); }
        cli = await startCli(dir, base);
        await until(async () => (await cli!.call("/api/tasks/cloud-accepted")).status !== "running", "RunningHub restored");
        const restored = await cli.call("/api/tasks/cloud-accepted");
        assert.equal(restored.status, "succeeded", restored.error);
        const result = restored.events.find((event: { type: string }) => event.type === "result")?.payload;
        assert.deepEqual(result?.texts, [{ nodeId: "1", content: "Recovered result" }]);
        assert.equal(result?.taskId, "existing-remote-receipt");
        const unknown = await cli.call("/api/tasks/cloud-unknown");
        assert.equal(unknown.status, "running");
        assert.match(unknown.error, /禁止重复提交/);
        assert.deepEqual(requests, [{ endpoint: "/openapi/v2/query", taskId: "existing-remote-receipt" }]);
    } finally {
        await cli?.stop();
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Tela CLI recovers a completed output after 503, restart and a truncated download without regenerating", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tela-output-cli-"));
    const sample = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
    let posts = 0, statusReads = 0, beforeRestart = 0, afterRestart = 0, restarted = false;
    let release!: () => void;
    const afterCancel = new Promise<void>(resolve => { release = resolve; });
    const upstream = createServer(async (req, res) => {
        const json = (status: number, body: unknown) => res.writeHead(status, {"content-type": "application/json"}).end(JSON.stringify(body));
        if (req.method === "POST" && req.url === "/v1/videos") {
            for await (const _ of req) { /* consume the real POST */ }
            posts++; return json(202, { id: "known", status: "queued" });
        }
        if (req.method === "GET" && req.url === "/v1/videos/known") {
            statusReads++;
            if (!restarted && statusReads === 1) {
                return res.writeHead(200, { "content-type": "application/json", "content-length": 64, connection: "close" })
                    .end('{"status":');
            }
            // The status resource expires, but the previously completed content URL still works.
            return restarted ? json(404, {}) : json(200, { id: "known", status: "completed" });
        }
        if (req.method === "GET" && req.url === "/v1/videos/known/content") {
            if (!restarted) { beforeRestart++; return json(503, {}); }
            await afterCancel;
            afterRestart++;
            if (afterRestart === 1) return json(429, {});
            if (afterRestart === 2) {
                return res.writeHead(200, { "content-type": "video/mp4", "content-length": sample.length, connection: "close" })
                    .end(sample.subarray(0, 6));
            }
            return res.writeHead(200, { "content-type": "video/mp4" }).end(sample);
        }
        return json(404, {});
    });
    const tela = "http://127.0.0.1:" + await listen(upstream);
    const comfy = await offlineComfyAddress();
    const requestId = "10000000-0000-4000-8000-000000000001";
    const submit = (base: string) => fetch(base + "/v1/videos", { method: "POST", headers: {
        "content-type": "application/json", "x-canvas-video-request-id": requestId,
    }, body: JSON.stringify({ model: "tela-h3", prompt: "synthetic" }) });
    let cli: Awaited<ReturnType<typeof startCli>> | undefined;
    try {
        cli = await startCli(dir, comfy, tela);
        const created = await submit(cli.base);
        assert.equal(created.status, 200);
        const { id } = await created.json() as { id: string };
        await until(() => beforeRestart > 0, "first content GET");
        await cli.stop(); cli = undefined;
        restarted = true;
        cli = await startCli(dir, comfy, tela);
        const { call, base } = cli;
        const cancel = await call("/v1/tasks/" + id + "/cancel", {});
        release();
        assert.equal(cancel.status, "running"); // Already completed remotely; do not DELETE or re-poll it.
        const replay = await submit(base);
        assert.equal(replay.status, 202);
        assert.equal((await replay.json()).id, id);
        await until(async () => ["succeeded","failed"].includes((await call("/api/tasks/" + id)).status), "archive result");
        const result = await call("/api/tasks/" + id);
        assert.equal(result.status, "succeeded", result.error);
        assert.equal((await call("/v1/video-submissions/" + requestId)).task_id, id);
        assert.equal((await call("/v1/tasks/" + id)).media.length, 1);
        const content = await fetch(base + "/v1/videos/" + id + "/content");
        assert.equal(content.status, 200);
        assert.deepEqual(Buffer.from(await content.arrayBuffer()), sample);
        const files = readdirSync(join(dir, "runtime-media", "output"));
        assert.equal(files.length, 1); assert.match(files[0], /\.mp4$/);
        assert.deepEqual({ posts, statusReads, afterRestart }, { posts: 1, statusReads: 2, afterRestart: 3 });
    } finally {
        release();
        if (cli) await cli.stop();
        upstream.closeAllConnections(); await new Promise<void>(r => upstream.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Tela CLI never repeats an ambiguous POST; definite rejection and invalid content stay terminal", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "tela-uncertain-cli-"));
    const posts: string[] = [];
    let contentReads = 0;
    const upstream = createServer(async (req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            let raw = "";
            for await (const chunk of req) raw += chunk;
            const { prompt } = JSON.parse(raw);
            posts.push(prompt);
            if (prompt === "lost") return res.destroy(); // POST consumed, no receipt.
            if (prompt === "truncated") {
                return res.writeHead(202, { "content-type": "application/json", "content-length": 80, connection: "close" }).end('{"id":');
            }
            if (prompt === "missing-id") return res.writeHead(202).end("{}");
            if (prompt === "proxy") return res.writeHead(504).end("{}");
            if (prompt === "rejected") return res.writeHead(400).end(JSON.stringify({ error: "unsupported field" }));
            return res.writeHead(202).end(JSON.stringify({ id: prompt }));
        }
        if (req.url?.endsWith("/content")) {
            contentReads++;
            if (req.url === "/v1/videos/empty/content") return res.writeHead(200, { "content-type": "video/mp4" }).end();
            if (req.url === "/v1/videos/partial/content") return res.writeHead(206,
                { "content-type": "video/mp4", "content-range": "bytes 0-2/40" }).end("abc");
            if (req.url === "/v1/videos/fake-mp4/content") return res.writeHead(200, { "content-type": "video/mp4" }).end("<html>proxy error</html>");
            return res.writeHead(200, { "content-type": "text/html" }).end("not a video");
        }
        if (req.url?.startsWith("/v1/videos/")) return res.end(JSON.stringify({ status: "completed" }));
        return res.writeHead(404).end();
    });
    const tela = "http://127.0.0.1:" + await listen(upstream);
    const comfy = await offlineComfyAddress();
    let cli: Awaited<ReturnType<typeof startCli>> | undefined;
    try {
        cli = await startCli(dir, comfy, tela);
        const cases = [
            ["lost", /提交结果未知/], ["truncated", /提交结果未知（HTTP 202）/], ["proxy", /提交结果未知（HTTP 504）/],
            ["missing-id", /提交结果未知：未返回任务 ID/], ["rejected", /提交失败（HTTP 400）：unsupported field/],
            ["bad-mime", /已生成.*需要 MP4/], ["empty", /成片响应为空/], ["partial", /已生成.*HTTP 206/], ["fake-mp4", /成片不是有效的 MP4 文件头/],
        ] as const;
        const rows = [];
        for (const [i, [prompt, message]] of cases.entries()) {
            const key = "20000000-0000-4000-8000-" + String(i).padStart(12, "0");
            const send = (base: string) => fetch(base + "/v1/videos", { method: "POST", headers: {
                "content-type": "application/json", "x-canvas-video-request-id": key,
            }, body: JSON.stringify({ model: "tela-h3", prompt }) });
            const r = await send(cli.base);
            assert.equal(r.status, 200);
            const { id } = await r.json() as { id: string };
            await until(async () => (await cli!.call("/api/tasks/" + id)).status === "failed", prompt);
            assert.match((await cli.call("/api/tasks/" + id)).error, message);
            rows.push({ id, key, send });
        }
        await cli.stop(); cli = undefined;
        cli = await startCli(dir, comfy, tela);
        for (const { id, key, send } of rows) {
            const replay = await send(cli.base);
            assert.equal(replay.status, 202); assert.equal((await replay.json()).id, id);
            assert.equal((await cli.call("/v1/video-submissions/" + key)).task_id, id);
            assert.equal((await cli.call("/api/tasks/" + id)).status, "failed");
        }
        assert.deepEqual(posts, cases.map(([prompt]) => prompt)); assert.equal(contentReads, 4);
    } finally {
        if (cli) await cli.stop();
        upstream.closeAllConnections(); await new Promise<void>(r => upstream.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
    }
});
