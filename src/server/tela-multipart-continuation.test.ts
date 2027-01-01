import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { TelaH3 } from "../runtime/tela-h3.js";

test("large Tela native continuation uploads via multipart options, avoiding the 16 MiB JSON cap", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tela-multipart-continuation-"));
    const bodies: Buffer[] = [];
    const contentTypes: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", chunk => chunks.push(chunk));
        req.on("end", () => {
            if (req.method === "POST" && req.url === "/v1/videos") {
                bodies.push(Buffer.concat(chunks));
                contentTypes.push(String(req.headers["content-type"] ?? ""));
                return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "vid_continuation" }));
            }
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "vid_continuation", status: "completed", progress: 100 }));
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
    // 17 MiB MP4 -> base64 ~23 MiB, larger than Tela's 16 MiB JSON body limit.
    const video = "data:video/mp4;base64," + "A".repeat(17 * 1024 * 1024);
    const provision = tela.provisionSink({ prompt: "next shot", size: "864x480", frames: 311, audio: "generate",
        options: ["lora=none", `extend=${video}:39:tail`] }, "tela-h3-preset-fixture", "checkpoint.safetensors", "continuation-task");
    const task = provision.submit();
    assert.equal(task.id, "continuation-task");
    for (let i = 0; i < 100 && !bodies.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(bodies.length, 1);
    assert.match(contentTypes[0], /^multipart\/form-data; boundary=/);
    assert.ok(bodies[0].length > 17 * 1024 * 1024, "the full predecessor video is uploaded");
    const boundary = contentTypes[0].split("boundary=")[1];
    const parts = bodies[0].toString("utf8").split("--" + boundary);
    const options = parts.filter(part => part.includes('name="options"')).map(part => part.split("\r\n\r\n")[1]?.trim() ?? "");
    assert.ok(options.includes("lora=none"));
    assert.ok(options.includes("audio=generate"), "audio mode travels as an option, not a top-level media part");
    assert.equal(parts.some(part => part.includes('name="audio"')), false, "Tela multipart treats top-level audio as a media upload");
    assert.ok(options.includes(`extend=${video}:39:tail`), "extend option and :39:tail modifiers are preserved");
    assert.ok(parts.some(part => part.includes('name="prompt"') && part.includes("next shot")));
    assert.ok(parts.some(part => part.includes('name="frames"') && part.includes("311")));
});
