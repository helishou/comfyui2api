import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { retainRunInput } from "../workflows/input-references.js";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
async function listen(s: http.Server) {
    await new Promise<void>(ok => s.listen(0, "127.0.0.1", ok));
    return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}

test("console workflow run records two images, video and audio; exact archived video seeks through the authenticated detail URL", async t => {
    const uploads: string[] = [];
    let submitted: Record<string, any> = {};
    const comfy = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const pathname = new URL(req.url!, "http://localhost").pathname;
        const json = (data: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data)); };
        if (pathname === "/system_stats") return json({system:{},devices:[]});
        if (pathname === "/upload/image") {
            const file = /filename="([^"]+)"/.exec(body.toString("latin1"))?.[1] ?? "missing";
            uploads.push(file); return json({ name: file });
        }
        if (pathname === "/prompt") { submitted = JSON.parse(body.toString()).prompt; return json({ prompt_id: "p1" }); }
        if (pathname.startsWith("/history")) return json({ p1: { outputs: { "9": { images: [{ filename: "out.png", type: "output", subfolder: "" }] } }, status: { status_str: "success", completed: true } } });
        if (pathname === "/view") { res.setHeader("content-type", "image/png"); return res.end(png); }
        return json({});
    });
    const url = await listen(comfy);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "run-input-ref-"));
    const engine = createEngine({ comfyUrl: url, dirs: { dataDir: dir, mediaDir: path.join(dir, "media") } });
    const server = createEngineServer(engine, { token: "fixture" });
    const base = await listen(server);
    const originalWS = globalThis.WebSocket;
    Object.assign(globalThis, { WebSocket: undefined });
    t.after(async () => {
        Object.assign(globalThis, { WebSocket: originalWS });
        for (const s of [server, comfy]) { s.closeAllConnections(); await new Promise<void>(ok => s.close(() => ok())); }
        engine.close(); await fs.rm(dir, { recursive: true, force: true });
    });
    const call = async (route: string, body?: unknown, method = body ? "POST" : "GET") => {
        const res = await fetch(base + route, { method, headers: { authorization: "Bearer fixture", "content-type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}) });
        const data = await res.json(); assert.ok(res.ok, JSON.stringify(data)); return data;
    };
    const mp4 = await fs.readFile(new URL("../../assets/mock/video.mp4", import.meta.url));
    const wav = await fs.readFile(new URL("../../assets/mock/audio.wav", import.meta.url));
    const up = await fetch(base + "/api/media", { method: "POST", headers: { authorization: "Bearer fixture", "content-type": "video/mp4", "x-filename": "take.mp4" }, body: new Uint8Array(mp4) });
    assert.equal(up.status, 200);
    const src = await up.json();
    const signed = src.url + "?token=fixture";
    const model = (await call("/api/workflows", { name: "ViggleEdit.json", workflow: {
        "1": { class_type: "LoadImage", inputs: { image: "" } }, "2": { class_type: "LoadImage", inputs: { image: "" } },
        "3": { class_type: "VHS_LoadVideo", inputs: { video: "" } }, "4": { class_type: "LoadAudio", inputs: { audio: "" } },
        "5": { class_type: "LoadVideo", inputs: { file: "stale.mp4" } },
        "9": { class_type: "SaveImage", inputs: { images: ["1", 0], ref: ["2", 0], video: ["3", 0], audio: ["4", 0] } },
    } })).name;
    const defs = [
        ["a","1","image","image"], ["b","2","image","image"], ["source","3","video","text"], ["sound","4","audio","audio"], ["unused","5","file","video"],
    ].map(([id,node,input,type]) => ({ id,node,input,type,name:id }));
    await call("/api/workflows/" + model + "/config", { title: "ViggleEdit", fields: defs, outputNodes: ["9"] }, "PUT");
    const img = "data:image/png;base64," + png.toString("base64");
    const { taskId } = await call("/api/workflows/" + model + "/run", { fields: {
        a: img, b: img, source: signed, sound: "data:audio/wav;base64," + wav.toString("base64"), unused: "",
    } });
    const route = "/api/runs/" + encodeURIComponent("task:" + taskId);
    let detail;
    for (let i = 0; i < 120; i++) {
        detail = await call(route);
        if (["failed", "succeeded"].includes(detail.status)) break;
        await new Promise(ok => setTimeout(ok, 100));
    }
    assert.equal(detail.status, "succeeded", detail.error);
    const log = detail.logs[0], refs = log.references;
    assert.deepEqual(refs.map((r: any) => r.type), ["image","image","video","audio"]);
    assert.deepEqual(refs.map((r: any) => r.fieldId), ["a","b","source","sound"]);
    assert.equal(refs[0].storageKey, refs[1].storageKey);
    assert.equal(refs[2].storageKey, src.storageKey);
    assert.equal(engine.media.list().filter(f => f.storageKey.startsWith("input:")).length, 3);
    assert.deepEqual(log.inputCounts, { image: 2, video: 1, audio: 1 });
    assert.doesNotMatch(JSON.stringify(log), /token=fixture|;base64,/);
    assert.equal(uploads.length, 4);
    assert.equal(submitted["3"].inputs.video, uploads[2]);
    const href = base + "/media/" + encodeURIComponent(refs[2].storageKey);
    assert.equal((await fetch(href)).status, 401);
    const part = await fetch(href, { headers: { authorization: "Bearer fixture", range: "bytes=12-23" } });
    assert.equal(part.status, 206); assert.equal(part.headers.get("content-type"), "video/mp4");
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), mp4.subarray(12,24));

    // Simulate real pre-fix persistence: the original source field plus the actual
    // request's bound loader filename, not a read against the current ComfyUI input folder.
    const fields = { source: signed, sound: "[inline-media:audio/wav]" };
    const archived = engine.tasks.get(taskId)!;
    const oldTask = engine.tasks.create("old-task", "workflow", { fields }, archived.params);
    const oldLog = engine.persistence.createGenerationLog({ ...log, runtimeTaskId: oldTask.id,
        params: { fields }, references: [{ type: "image", file: "old.png" }] });
    const old = (await call("/api/runs/task%3Aold-task")).logs[0].references;
    assert.deepEqual(old.map((r: any) => [r.type, r.storageKey]), [["image", undefined], ["video", src.storageKey], ["audio", undefined]]);
    assert.equal(engine.persistence.listGenerationLogs({runtimeTaskId:oldTask.id})[0].references.length, 1);
    // Same archive key on another origin, a mismatched task snapshot or a filename alone proves nothing.
    for (const bad of [signed.replace(base, "https://else.invalid"), signed + "&unrelated=1", "take.mp4", "https://else.invalid/media/%zz"]) {
        engine.persistence.updateGenerationLog(oldLog.id, { params: { fields: { source: bad } } });
        assert.equal((await call("/api/runs/task%3Aold-task")).logs[0].references.length, 1);
    }
    assert.equal(retainRunInput(engine.media, "not-used", mp4, "image/svg+xml", "image"), undefined);
});
