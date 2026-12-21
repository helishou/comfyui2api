import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { mediaToolPath } from "../runtime/media-tools.js";

test("the gallery's actual media URL supports seeking without loading whole files", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "c2-media-response-"));
    const engine = createEngine({ dirs: { dataDir: dir }, databaseFile: ":memory:" });
    const file = engine.media.store(Buffer.from("0123456789abcdef"), { storageKey: "output:test", mimeType: "video/mp4" });
    const server = createEngineServer(engine, { token: "fixture" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        await fs.rm(dir, { recursive: true, force: true });
    });
    const auth = { authorization: "Bearer fixture" };
    const gallery = await (await fetch(base + "/api/output-gallery?kind=video", { headers: auth })).json();
    assert.equal(gallery.data[0].id, file.storageKey);
    const url = base + gallery.data[0].url;
    const read = t.mock.method(engine.media, "read", () => { throw new Error("whole-file read attempted"); });
    const get = (range?: string, method = "GET", extra: Record<string, string> = {}) =>
        fetch(url, { method, headers: { ...auth, ...(range ? { range } : {}), ...extra } });

    await t.test("GET, HEAD and optional ranges preserve download headers and access controls", async () => {
        for (const method of ["GET", "HEAD"]) {
            assert.equal((await fetch(url, { method, headers: { range: "bytes=0-1" } })).status, 401);
        }
        const queryToken = await fetch(url + "?token=fixture", { headers: { range: "bytes=0-1" } });
        assert.equal(queryToken.status, 206);
        assert.equal(await queryToken.text(), "01");
        const whole = await get();
        assert.equal(whole.status, 200);
        assert.equal(whole.headers.get("content-type"), "video/mp4");
        assert.equal(whole.headers.get("content-length"), "16");
        assert.equal(whole.headers.get("accept-ranges"), "bytes");
        assert.equal(whole.headers.get("content-range"), null);
        assert.equal(whole.headers.get("cache-control"), "private, max-age=31536000, immutable");
        assert.equal(await whole.text(), "0123456789abcdef");
        const head = await get("bytes=3-7", "HEAD");
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-length"), "16");
        assert.equal(head.headers.get("content-range"), null);
        assert.equal(await head.text(), "");
        for (const [range, extra] of [
            ["items=0-1", {}], ["bytes=0-1,8-9", {}], ["bytes=0-1", { "if-range": '"old"' }],
        ] as const) {
            const full = await get(range, "GET", extra);
            assert.equal(full.status, 200);
            assert.equal(await full.text(), "0123456789abcdef");
        }
    });

    await t.test("single spans, open ends, suffixes and overshoots return exactly the advertised bytes", async () => {
        for (const [range, expected, span] of [
            ["bytes=4-4", "4", "4-4"], ["BYTES=2-5", "2345", "2-5"], ["bytes=15-", "f", "15-15"],
            ["bytes=-3", "def", "13-15"], ["bytes=14-99999999999999999999", "ef", "14-15"],
            ["bytes=-99999999999999999999", "0123456789abcdef", "0-15"],
        ]) {
            const part = await get(range, "GET", { origin: "https://preview.example" });
            assert.equal(part.status, 206, range);
            assert.equal(part.headers.get("content-range"), `bytes ${span}/16`);
            assert.equal(part.headers.get("content-length"), String(expected.length));
            assert.equal(part.headers.get("access-control-allow-origin"), "https://preview.example");
            assert.match(part.headers.get("access-control-expose-headers") ?? "", /Content-Range/i);
            assert.equal(await part.text(), expected);
        }
        for (const range of ["bytes=16-", "bytes=9-4", "bytes=-0", "bytes=bad", "bytes=-", "bytes=99999999999999999999999-"]) {
            const invalid = await get(range);
            assert.equal(invalid.status, 416, range);
            assert.equal(invalid.headers.get("content-range"), "bytes */16");
            assert.equal(invalid.headers.get("content-length"), "0");
            assert.equal(await invalid.text(), "");
        }
    });

    await t.test("a cold gallery thumbnail decodes the archived video without a whole-file input copy", async t => {
        if (spawnSync(mediaToolPath("ffmpeg"), ["-version"], { stdio: "ignore" }).status !== 0) {
            t.skip("ffmpeg is not installed");
            return;
        }
        const sample = await fs.readFile(new URL("../../assets/mock/video.mp4", import.meta.url));
        const clip = engine.media.store(sample, { storageKey: "output:poster-sample", mimeType: "video/mp4" });
        const listing = await (await fetch(base + "/api/output-gallery?kind=video", { headers: auth })).json();
        const entry = listing.data.find((row: { id: string }) => row.id === clip.storageKey);
        const posterUrl = base + entry.poster;
        assert.equal((await fetch(posterUrl)).status, 401);
        const [first, concurrent] = await Promise.all([1, 2].map(() => fetch(posterUrl, { headers: auth })));
        assert.equal(first.status, 200);
        assert.equal(concurrent.status, 200);
        assert.equal(first.headers.get("content-type"), "image/png");
        const png = Buffer.from(await first.arrayBuffer());
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        assert.deepEqual(Buffer.from(await concurrent.arrayBuffer()), png);
        const head = await fetch(posterUrl, { method: "HEAD", headers: auth });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-length"), String(png.length));
        assert.equal(await head.text(), "");
        assert.equal(read.mock.callCount(), 0);

        await t.test("the same restricted thumbnail decoder also accepts WebM", async t => {
            const ffmpeg = mediaToolPath("ffmpeg");
            if (!/\blibvpx-vp9\b/.test(spawnSync(ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout)) {
                t.skip("ffmpeg lacks the VP9 encoder used to prepare this fixture");
                return;
            }
            const webm = path.join(dir, "fixture.webm");
            const encoded = spawnSync(ffmpeg, ["-nostdin", "-v", "error", "-i",
                fileURLToPath(new URL("../../assets/mock/video.mp4", import.meta.url)), "-c:v", "libvpx-vp9", "-an", webm]);
            assert.equal(encoded.status, 0, encoded.stderr?.toString());
            const second = engine.media.store(await fs.readFile(webm), { storageKey: "output:webm-sample", mimeType: "video/webm" });
            const preview = await fetch(base + engine.media.url(second) + "/poster", { headers: auth });
            assert.equal(preview.status, 200);
            assert.equal(Buffer.from(await preview.arrayBuffer()).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
            assert.equal(read.mock.callCount(), 0);
        });
    });

    await t.test("late seeks read only the tail of an archive, even with stale recorded size", async () => {
        // Windows files need an explicit sparse flag; avoid allocating 4 GiB there.
        const offset = process.platform === "win32" ? 4 * 1024 * 1024 : 2 ** 32 + 4096;
        const handle = await fs.open(file.filePath, "r+");
        try { await handle.write(Buffer.from("TAIL"), 0, 4, offset); } finally { await handle.close(); }
        const last = await get(`bytes=${offset}-`);
        assert.equal(last.status, 206);
        assert.equal(last.headers.get("content-range"), `bytes ${offset}-${offset + 3}/${offset + 4}`);
        assert.equal(last.headers.get("content-length"), "4");
        assert.equal(await last.text(), "TAIL");
        assert.equal(read.mock.callCount(), 0);
    });

    await t.test("empty and missing archives don't send bogus ranges or expose storage paths", async () => {
        await fs.truncate(file.filePath, 0);
        const empty = await get("bytes=-1");
        assert.equal(empty.status, 200);
        assert.equal(empty.headers.get("content-length"), "0");
        assert.equal(await empty.text(), "");
        await fs.unlink(file.filePath);
        const gone = await get("bytes=0-1");
        assert.equal(gone.status, 404);
        assert(!(await gone.text()).includes(dir));
        assert.equal((await fetch(base + "/media/output%3Amissing", { headers: auth })).status, 404);
        assert.equal(read.mock.callCount(), 0);
    });
});
