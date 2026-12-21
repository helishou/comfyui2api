import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

test("output gallery pages archived images and videos without including inputs, audio, or disk paths", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "c2-gallery-"));
    const engine = createEngine({ dirs: { dataDir: dir } });
    const bytes = Buffer.from("fixture");
    const video = engine.media.store(bytes, { mimeType: "video/mp4", name: "private\\Take 01.mp4", storageKey: "output:video" });
    const image = engine.media.store(bytes, { mimeType: "image/png", name: "still.png", storageKey: "output:image" });
    engine.media.store(bytes, { mimeType: "image/png", category: "input" });
    engine.media.store(bytes, { mimeType: "audio/wav", category: "output" });
    engine.db.prepare("UPDATE media_files SET created_at = ?").run("2026-01-01T01:02:03.456Z");
    engine.db.prepare("UPDATE media_files SET original_name = NULL WHERE storage_key = ?").run(image.storageKey);
    const server = createEngineServer(engine, { token: "fixture" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/output-gallery`;
    const headers = { authorization: "Bearer fixture" };
    try {
        assert.equal((await fetch(url)).status, 401);
        const first = await (await fetch(url + "?limit=1", { headers })).json();
        assert.equal(first.data[0].id, video.storageKey);
        assert.equal(first.data[0].name, "Take 01.mp4");
        assert.equal(first.data[0].poster, "/media/output%3Avideo/poster");
        assert(!JSON.stringify(first).includes(dir));
        const second = await (await fetch(url + "?limit=1&after=" + encodeURIComponent(first.next), { headers })).json();
        assert.deepEqual(second.data.map((row: { name: string }) => row.name), ["image.png"]);
        assert.equal(second.next, null);
        const subset = await (await fetch(url + "?kind=image", { headers })).json();
        assert.deepEqual(subset.data.map((row: { id: string }) => row.id), [image.storageKey]);
        for (const query of ["limit=51", "kind=audio", "after=invalid"]) {
            assert.equal((await fetch(url + "?" + query, { headers })).status, 400);
        }
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("gallery searches the full archive by literal filename while preserving type and cursor", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "c2-gallery-filename-"));
    const engine = createEngine({ dirs: { dataDir: dir }, databaseFile: ":memory:" });
    const bytes = Buffer.from("fixture");
    const store = (storageKey: string, name: string, mimeType = "image/png") =>
        engine.media.store(bytes, { storageKey, name, mimeType });
    const first = store("output:x-image", "澜河_A%+&版本.png");
    const second = store("output:w-image", "澜河_a%+&初稿.png");
    store("output:v-video", "澜河_A%+&成片.mp4", "video/mp4");
    store("output:u-no-match", "澜河XAxx版本.png");
    store("input:search-input", "澜河_A%+&输入.png");
    for (let i = 0; i < 25; i++) store("output:z-new-" + i, "无关-" + i + ".png");
    const fallback = store("output:fallback", "ignored.png");
    engine.db.prepare("UPDATE media_files SET original_name = '' WHERE storage_key = ?").run(fallback.storageKey);
    engine.db.prepare("UPDATE media_files SET created_at = ?").run("2026-01-01T01:02:03.456Z");
    const server = createEngineServer(engine, { token: "fixture" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/output-gallery`;
    const get = (params: Record<string, string> = {}) => fetch(url + "?" + new URLSearchParams(params), { headers: { authorization: "Bearer fixture" } });
    try {
        const latest = await (await get()).json();
        assert(!latest.data.some((row: { id: string }) => row.id === first.storageKey));
        const filters = { kind: "image", q: "  澜河_a%+&  ", limit: "1" };
        const matching = await (await get(filters)).json();
        assert.deepEqual(matching.data.map((row: { id: string }) => row.id), [first.storageKey]);
        assert(matching.next);
        const more = await (await get({ ...filters, after: matching.next })).json();
        assert.deepEqual(more.data.map((row: { id: string }) => row.id), [second.storageKey]);
        assert.equal(more.next, null);
        const unnamed = await (await get({ q: "fallback.png" })).json();
        assert.equal(unnamed.data[0].name, "fallback.png");
        assert.deepEqual(await (await get({ q: "无此文件" })).json(), { data: [], next: null });
        assert.equal((await get({ q: "x".repeat(201) })).status, 400);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("gallery parameters resolve exact output references and omit credentials; deletion requires confirmation", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "c2-gallery-actions-"));
    const engine = createEngine({ dirs: { dataDir: dir }, databaseFile: ":memory:" });
    const bytes = Buffer.from("test-only fixture");
    const video = engine.media.store(bytes, { storageKey: "output:clip", mimeType: "video/mp4", name: "same.mp4" });
    const image = engine.media.store(bytes, { storageKey: "output:still", mimeType: "image/png", name: "still.png" });
    const orphan = engine.media.store(bytes, { storageKey: "output:clip-extra", mimeType: "video/mp4", name: "same.mp4" });
    const input = engine.media.store(bytes, { storageKey: "input:source", category: "input", mimeType: "image/png" });
    const audio = engine.media.store(bytes, { storageKey: "output:sound", mimeType: "audio/wav" });
    const workflow = engine.tasks.create("fixture-workflow", "workflow", { prompt: "actual task input" }, { steps: 18, api_key: "fixture-api-credential" });
    engine.tasks.update(workflow.id, { status: "succeeded", result: { media: [{ storageKey: video.storageKey }] } });
    const direct = engine.tasks.create("fixture-direct", "direct-image", { prompt: "direct image prompt" }, { size: "1024x1024", quality: "high" });
    engine.tasks.update(direct.id, { status: "succeeded", result: { media: { storageKey: image.storageKey } } });
    const log = engine.persistence.createGenerationLog({
        projectId: "", references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 1,
        runtimeTaskId: workflow.id, platform: "workflow", status: "success", workflow: "example.json", model: "example",
        outputs: [{ storageKey: video.storageKey }],
        prompt: "recorded poster prompt https://example.test/private?token=fixture-url-secret",
        params: {
            generationSettings: { seed: 71, workflowParameters: { "运动强度": 0.6, "API key": "fixture-label-secret" } },
            fields: { f_223_a1b2: "fixture-opaque-secret", api_token: "fixture-field-secret", denoise: 0.75 },
        },
    });
    engine.db.prepare("UPDATE generation_logs SET outputs_json = ? WHERE id = ?").run(JSON.stringify([null, "old junk", ...log.outputs]), log.id);
    engine.db.prepare("UPDATE tasks SET outputs_json = ? WHERE id = ?").run("{malformed", direct.id);
    const server = createEngineServer(engine, { token: "fixture" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const urlFor = (id: string) => base + "/api/output-gallery/" + encodeURIComponent(id);
    const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
    const getParameters = (id: string) => fetch(urlFor(id) + "/parameters", { headers });
    const remove = (id: string, confirmId: string, permanent = true) => fetch(urlFor(id), {
        method: "DELETE", headers, body: JSON.stringify({ confirmId, permanent }),
    });
    try {
        assert.equal((await fetch(urlFor(video.storageKey) + "/parameters")).status, 401);
        const info = await (await getParameters(video.storageKey)).json();
        assert.equal(info.source, "generation_log");
        assert.equal(info.taskId, workflow.id);
        assert.equal(info.runId, "task:" + workflow.id);
        assert.equal(info.logId, log.id);
        const originalRun = await (await fetch(base + "/api/runs/" + encodeURIComponent(info.runId), { headers })).json();
        assert(originalRun.logs.some((snapshot: { id: string }) => snapshot.id === info.logId));
        assert.equal(info.workflow, "example.json");
        assert.deepEqual(info.parameters, {
            prompt: "recorded poster prompt [已隐藏]", steps: 18, seed: 71, workflowParameters: { denoise: 0.75, "运动强度": 0.6 },
        });
        assert(!JSON.stringify(info).includes("secret"));
        assert(!JSON.stringify(info).includes("credential"));
        const onlyTask = await (await getParameters(image.storageKey)).json();
        assert.equal(onlyTask.source, "task");
        assert.equal(onlyTask.runId, "task:" + direct.id);
        assert.equal(onlyTask.logId, undefined);
        assert.deepEqual(onlyTask.parameters, { prompt: "direct image prompt", size: "1024x1024", quality: "high" });
        assert.deepEqual(await (await getParameters(orphan.storageKey)).json(), { source: "unavailable", parameters: {} });
        // A historical file can outlive the executable task or have no runtime ID at all.
        engine.db.prepare("UPDATE generation_logs SET runtime_task_id = NULL WHERE id = ?").run(log.id);
        const historical = await (await getParameters(video.storageKey)).json();
        assert.equal(historical.runId, "log:" + log.id);
        assert.equal(historical.logId, log.id);
        const historicalRun = await (await fetch(base + "/api/runs/" + encodeURIComponent(historical.runId), { headers })).json();
        assert.equal(historicalRun.logs[0].id, log.id);
        assert.equal((await getParameters(input.storageKey)).status, 400);
        assert.equal((await getParameters(audio.storageKey)).status, 404);
        assert.equal((await remove(video.storageKey, orphan.storageKey)).status, 400);
        assert.equal((await remove(video.storageKey, video.storageKey, false)).status, 400);
        assert.equal((await remove(input.storageKey, input.storageKey)).status, 400);
        assert.equal((await remove(audio.storageKey, audio.storageKey)).status, 404);
        assert.equal((await fs.readFile(video.filePath)).toString(), bytes.toString());
        assert.equal((await fetch(urlFor(video.storageKey), { method: "DELETE" })).status, 401);

        // Cache an inert thumbnail in the fixture; make sure deletion also makes an old poster URL unusable.
        const cache = path.join(dir, "cache", "posters");
        await fs.mkdir(cache, { recursive: true });
        await fs.writeFile(path.join(cache, "output_clip.png"), bytes);
        const poster = base + "/media/" + encodeURIComponent(video.storageKey) + "/poster";
        assert.equal((await fetch(poster, { headers })).status, 200);
        const deleted = await remove(video.storageKey, video.storageKey);
        assert.equal(deleted.status, 200);
        assert.deepEqual(await deleted.json(), { deleted: true, id: video.storageKey });
        assert.equal(engine.media.meta(video.storageKey), null);
        await assert.rejects(fs.stat(video.filePath), { code: "ENOENT" });
        assert.equal((await fetch(poster, { headers })).status, 404);
        assert.equal((await getParameters(video.storageKey)).status, 404);
        assert.equal(engine.tasks.get(workflow.id)?.status, "succeeded");
        assert(engine.media.meta(orphan.storageKey));
        assert(engine.media.meta(input.storageKey));
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});
