import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

test("restart reconciles existing workflow logs from terminal receipts without new tasks or outputs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "c2-log-recovery-"));
    const opts = { dirs: { dataDir: root } };
    let engine = createEngine(opts);
    try {
        const archived = engine.media.store(Buffer.from("archived"), { category: "output", name: "take.mp4", mimeType: "video/mp4" });
        const media = { storageKey: archived.storageKey, url: engine.media.url(archived), mimeType: archived.mimeType, filename: "take.mp4" };
        for (const id of ["done", "fail", "stop", "live", "foreign"]) {
            const expected = id === "foreign" ? "tela:video" : "workflow";
            engine.tasks.create(id, expected, {}, {});
        }
        const old = "2026-01-01T00:00:00.000Z";
        function log(runtimeTaskId: string, platform = "workflow", status: "queued" | "running" | "success" = "running") {
            return engine.persistence.createGenerationLog({ projectId: "", platform, status, runtimeTaskId, startedAt: old,
                durationMs: 0, outputs: [], references: [], inputCounts: {}, params: { example: 42 } });
        }
        const good = log("done");
        const queued = log("done", "workflow", "queued");
        const historical = log("done", "workflow", "success");
        const canvas = log("done", "canvas");
        const failed = log("fail");
        const cancelled = log("stop");
        const active = log("live");
        const noTask = log("missing");
        const otherProvider = log("foreign");
        engine.tasks.update("live", { status: "running" });
        engine.tasks.update("done", { status: "succeeded", result: { media: [media, null, "bad"] } });
        engine.tasks.update("fail", { status: "failed", error: "original provider error" });
        engine.tasks.cancel("stop");
        engine.tasks.update("foreign", { status: "succeeded", result: { media: [media] } });
        const terminalAt = "2026-01-01T00:00:02.350Z";
        engine.db.prepare("UPDATE tasks SET updated_at = ? WHERE id IN ('done','fail','stop','foreign')").run(terminalAt);
        const originalTask = engine.tasks.get("done");
        const taskCount = engine.tasks.list().length;
        const events = engine.tasks.events("done");
        engine.close();

        engine = createEngine(opts);
        const server = createEngineServer(engine, { token: "fixture" });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        try {
            const port = (server.address() as { port: number }).port;
            const res = await fetch(`http://127.0.0.1:${port}/api/logs`, { headers: { authorization: "Bearer fixture" } });
            assert.equal(res.status, 200);
            const response = await res.json();
            const rows = new Map<string, any>(response.data.map((row: any) => [row.id, row]));
            assert.equal(response.total, 9, "existing logs only");
            for (const source of [good, queued]) {
                const row = rows.get(source.id);
                assert.equal(row.status, "success");
                assert.equal(row.finishedAt, terminalAt);
                assert.equal(row.durationMs, 2350);
                assert.deepEqual(row.outputs, [{ storageKey: media.storageKey, url: media.url, mimeType: media.mimeType, name: media.filename }]);
                assert.equal(row.params.example, 42);
            }
            assert.equal(rows.get(historical.id).finishedAt, undefined);
            // Old HTTP clients now see the execution state, but restart repair
            // still must not rewrite snapshots from another platform or provider.
            for (const source of [canvas, otherProvider]) {
                assert.equal(rows.get(source.id).status, "success");
                assert.equal(rows.get(source.id).finishedAt, undefined);
                const original = engine.persistence.listGenerationLogs().find(row => row.id === source.id);
                assert.equal(original?.status, "running");
                assert.equal(original?.finishedAt, undefined);
            }
            for (const source of [active, noTask]) assert.equal(rows.get(source.id).status, "running");
            assert.equal(rows.get(failed.id).status, "failed");
            assert.equal(rows.get(failed.id).error, "original provider error");
            assert.equal(rows.get(cancelled.id).status, "cancelled");
            assert.equal(engine.tasks.list().length, taskCount);
            assert.deepEqual(engine.tasks.get("done"), originalTask);
            assert.deepEqual(engine.tasks.events("done"), events);
            assert.equal((await engine.media.read(archived.storageKey)).toString(), "archived");
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        const before = engine.persistence.listGenerationLogs().find(row => row.id === good.id);
        engine.close();
        engine = createEngine(opts);
        assert.deepEqual(engine.persistence.listGenerationLogs().find(row => row.id === good.id), before);
    } finally {
        engine.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});
