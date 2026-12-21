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
