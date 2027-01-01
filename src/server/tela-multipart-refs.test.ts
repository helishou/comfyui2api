import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";

// Regression: video continuation switches the Tela submission to multipart (the
// extend video is a large base64 option). The multipart builder used to skip every
// media field, so refs/videos/audios were silently dropped while the gateway still
// logged reference_count=N. Continuation clips then generated with no character or
// scene references at all.
test("Tela continuation multipart keeps ordered refs parts alongside extend", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tela-multipart-refs-"));
    const bodies: Buffer[] = [];
    const contentTypes: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", chunk => chunks.push(chunk));
        req.on("end", () => {
            if (req.method === "POST" && req.url === "/v1/videos") {
                bodies.push(Buffer.concat(chunks));
                contentTypes.push(String(req.headers["content-type"] ?? ""));
                return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "vid_refs" }));
            }
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "vid_refs", status: "completed", progress: 100 }));
        });
    });
    await new Promise<void>(done => upstream.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, tela: { url } });
    const tela = engine.tela;
    t.after(async () => {
        tela.close(); engine.close(); upstream.closeAllConnections();
        await new Promise<void>(done => upstream.close(() => done()));
        fs.rmSync(root, { recursive: true, force: true });
    });

    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const refs = [png, { data: png, size: "max" }, png];
    const extend = "data:video/mp4;base64,AAAA:39:tail";
    const provision = tela.provisionSink({ prompt: "next shot", size: "864x480", frames: 311, audio: "generate",
        options: ["lora=none", `extend=${extend}`], refs }, "tela-h3-preset-fixture", "checkpoint.safetensors", "continuation-refs-task");
    const task = provision.submit();
    assert.equal(task.id, "continuation-refs-task");

    for (let i = 0; i < 100 && !bodies.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(bodies.length, 1);
    assert.match(contentTypes[0], /^multipart\/form-data; boundary=/);

    const boundary = contentTypes[0].split("boundary=")[1];
    const raw = bodies[0].toString("latin1");
    const parts = raw.split("--" + boundary).slice(1, -1);
    const refsParts = parts.filter(part => /name="refs"/.test(part));
    assert.equal(refsParts.length, 3, "all three references must be sent as ordered refs parts");

    const values = refsParts.map(part => part.split("\r\n\r\n")[1]?.replace(/\r\n$/, "") ?? "");
    assert.equal(values[0], png, "plain data URI ref passes through verbatim");
    assert.equal(values[2], png, "third ref keeps its order position");
    const second = JSON.parse(values[1]) as { data: string; size?: string };
    assert.equal(second.data, png);
    assert.equal(second.size, "max", "per-ref options survive JSON encoding");

    const options = parts.filter(part => part.includes('name="options"')).map(part => part.split("\r\n\r\n")[1]?.trim() ?? "");
    assert.ok(options.includes(`extend=${extend}`), "extend option is still present");
    assert.ok(options.includes("audio=generate"), "audio mode still travels as an option");
});
