import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bareTelaCheckpoint, TelaH3, TELA_TASK_KIND } from "../runtime/tela-h3.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { createModel } from "../models/registry.js";
import { TELA_SIZE_OPTIONS, telaSizeChoices } from "../../web/src/lib/tela-standard-params.js";
import { playgroundBody, playgroundRequest } from "../../web/src/lib/playground-request.js";

async function listen(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return `http://127.0.0.1:${(server.address() as {port: number}).port}`;
}
async function eventually(check: () => boolean) {
    for (let tries = 0; tries < 200; tries++) {
        if (check()) return;
        await sleep(20);
    }
    assert.fail("timed out waiting for task");
}

const sample = Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex");
const image = "data:image/png;base64,AA==";
const video = "data:video/mp4;base64,AA==";
const audio = "data:audio/wav;base64,AA==";

test("Tela collapses only a complete mirrored numbered list before routing and preserves intentional repeated slots", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-mirror-"));
    const posted: Record<string, unknown>[] = [];
    const upstream = http.createServer(async (req,res) => {
        const json = (body:unknown, status=200) => res.writeHead(status,{"content-type":"application/json"}).end(JSON.stringify(body));
        if (req.url === "/health") return json({ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        if (req.url === "/v1/models") return json({data:[{id:"checkpoint.safetensors",capabilities:{video:true}}]});
        if (req.url === "/v1/videos" && req.method === "POST") {
            const chunks:Buffer[]=[]; for await(const chunk of req) chunks.push(chunk);
            posted.push(JSON.parse(Buffer.concat(chunks).toString()));
            return json({id:"remote-"+posted.length,status:"queued"},202);
        }
        if (req.url?.endsWith("/content")) return res.writeHead(200,{"content-type":"video/mp4"}).end(sample);
        return json({status:"completed",model:"checkpoint.safetensors"});
    });
    const url=await listen(upstream);
    const engine=createEngine({dirs:{dataDir:dir},tela:{url,model:"checkpoint.safetensors"}});
    const server=createEngineServer(engine,{token:"client"}),base=await listen(server);
    const headers={authorization:"Bearer client","content-type":"application/json"};
    const post=(data:unknown)=>fetch(base+"/v1/videos",{method:"POST",headers,body:JSON.stringify(data)});
    const images=[image,"data:image/png;base64,AQ==","data:image/png;base64,Ag=="];
    const fields=Object.fromEntries(images.map((v,i)=>["reference_image_"+(i+1),v]).reverse());
    const payload={model:"tela-h3",prompt:"references",images,fields};
    try {
        const preview=await (await post({...payload,dry_run:true})).json() as any;
        assert.equal(preview.values.references,3);
        assert.equal(preview.execution_route.referenceCount,3);
        const response=await post(payload);assert.equal(response.status,200,await response.clone().text());
        const {id}=await response.json() as any;
        await eventually(()=>engine.tasks.get(id)?.status==="succeeded");
        assert.deepEqual(posted[0].refs,images.map(data=>({data})));
        const detail=await (await fetch(base+"/api/runs/"+encodeURIComponent("task:"+id),{headers})).json() as any;
        assert.equal(detail.submittedReferences.length,3);
        assert.equal(detail.executionRoute.referenceCount,3);
        const repeated=await (await post({model:"tela-h3",prompt:"explicit repeated roles",images:[image,image],first_frame:image,dry_run:true})).json() as any;
        assert.equal(repeated.values.references,2);assert.equal(repeated.values.first_frame,true);
        const modified=await (await post({...payload,fields:{...fields,reference_image_1:{data:image,prompt_only:true}},dry_run:true})).json() as any;
        assert.equal(modified.values.references,6,"different options cannot be silently collapsed");
        const different=await (await post({...payload,images:[...images].reverse(),dry_run:true})).json() as any;
        assert.equal(different.values.references,6,"a different ordered list is not a mirror");
    } finally {
        engine.close(); server.closeAllConnections(); upstream.closeAllConnections();
        await Promise.all([new Promise<void>(resolve=>server.close(()=>resolve())),new Promise<void>(resolve=>upstream.close(()=>resolve()))]);
        fs.rmSync(dir,{recursive:true,force:true});
    }
});

test("Tela H3: discovery, validation, media mapping, restart recovery and cancellation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-h3-"));
    let state = "in_progress";
    let submitted: Record<string, unknown>[] = [];
    let deleted = 0;
    const upstream = http.createServer(async (req, res) => {
        const json = (status: number, body: unknown) => {
            res.writeHead(status, {"content-type": "application/json"}).end(JSON.stringify(body));
        };
        if (req.headers.authorization !== "Bearer from-config") return json(401, {});
        if (req.url === "/health") return json(200, {ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        if (req.url === "/v1/videos" && req.method === "POST") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            submitted.push(JSON.parse(Buffer.concat(chunks).toString()));
            return json(202, { id: `remote-${submitted.length}`, status: "queued" });
        }
        if (req.method === "DELETE") {
            deleted++;
            return json(state === "queued" ? 200 : 409, {deleted: state === "queued"});
        }
        if (req.url?.endsWith("/content")) return res.writeHead(200, {"content-type": "video/mp4"}).end(sample);
        return json(200, {id:req.url?.split("/").pop(), status: state, progress: 51, elapsed_s: 12, frames: 33,
            model: "checkpoint.safetensors", error: state === "failed" ? {message: "checkpoint unavailable"} : undefined});
    });
    const url = await listen(upstream);
    const dirs = { dataDir: dir, mediaDir: path.join(dir, "media") };
    assert.equal(bareTelaCheckpoint("H3\\南风H3.safetensors"), "南风H3.safetensors");
    assert.equal(bareTelaCheckpoint("D:/ComfyUI/models/H3/a.safetensors"), "a.safetensors");
    assert.equal(bareTelaCheckpoint("../"), undefined);
    const opts = {dirs, tela: {url: url + "/v1", model: "checkpoint.safetensors", key: "from-config"}};
    let engine = createEngine(opts);
    let server = createEngineServer(engine, {token: "client"});
    let base = await listen(server);
    const get = (route: string) => fetch(base + route, {headers: {authorization: "Bearer client"}});
    const post = (route: string, body: unknown) => fetch(base + route, {method: "POST", headers: {authorization: "Bearer client", "content-type": "application/json"}, body: JSON.stringify(body)});
    const payload = {model: "tela-h3", prompt: "A", width: 1280, height: 704, seconds: "6", images: [image], videos: [video], audios: [audio], first_frame: image};
    try {
        const models = await (await get("/v1/models")).json() as {data: Array<{id: string}>};
        assert.equal(models.data.filter(x => x.id === "tela-h3").length, 0, "Tela is a scene route target, not a catalog model");
        assert.equal((await get("/v1/models/tela-h3?video_workflow_plan=1")).status, 200);
        const preview = await (await post("/v1/videos", {...payload, dry_run: true, cfg: "2.5", prompt_neg: "private negative"})).json() as {values: Record<string, unknown>};
        assert.equal(preview.values.first_frame, true);
        assert.equal(preview.values.references, 1);
        assert.equal(preview.values.cfg, 2.5);
        assert.equal(preview.values.checkpoint, "checkpoint.safetensors");
        assert.equal(preview.values.negative_prompt_present, true);
        assert.equal(JSON.stringify(preview).includes("private negative"), false);
        for (const cfg of [-1, "no", null, 1e40]) {
            assert.equal((await post("/v1/videos", {...payload, cfg})).status, 400);
        }
        const badNegative = await post("/v1/videos", {...payload, negative_prompt: "one", prompt_neg: "two"});
        assert.equal(badNegative.status, 400);
        assert.match(JSON.stringify(await badNegative.json()), /参数值不一致/);
        assert.equal(JSON.stringify(preview).includes("base64"), false);
        assert.equal((await post("/v1/videos", {...payload, width: 1279})).status, 400);
        assert.equal((await post("/v1/videos", {...payload, images: ["https://example.com/ref.png"]})).status, 400);
        assert.equal((await post("/v1/videos/pinned", payload)).status, 409);
        assert.equal(submitted.length, 0);

        const first = await (await post("/v1/videos", {...payload, cfg: "2.5", seed: 0, steps: 8, sampler: "euler", audio: "none", prompt_neg: " blur ", negative_prompt: "blur"})).json() as {id: string};
        await eventually(() => engine.tasks.events(first.id).some(e => e.type === "submitted"));
        await eventually(() => engine.tasks.events(first.id).some(e => e.type === "tela.progress"));
        const activity = engine.tasks.events(first.id).filter(e => e.type === "tela.model" || e.type === "tela.progress");
        assert.deepEqual(activity.map(e => [e.type, e.payload.model ?? e.payload.progress]),
            [["tela.model", "checkpoint.safetensors"], ["tela.progress", 51]]);
        assert.equal(activity[1]?.payload.elapsedS, 12);
        assert.equal(activity[1]?.payload.frames, 33);
        assert.deepEqual(submitted[0], {prompt: "A", size: "1280x704", seconds: 6, refs: [{data: image}],
            videos: [{data: video}], audios: [audio], "first-frame": image, cfg: 2.5, seed: 0, steps: 8, sampler: "euler", audio: "none", "prompt-neg": "blur", model: "checkpoint.safetensors"});
        assert.equal(engine.tasks.get(first.id)?.kind, TELA_TASK_KIND);
        const runningCancel = await (await post("/v1/tasks/" + first.id + "/cancel", {})).json() as any;
        assert.equal(runningCancel.status, "running");
        assert.equal(runningCancel.remoteCancellation.state, "running_not_interruptible");
        assert.equal(deleted, 1, "running DELETE was delivered and rejected natively with 409");

        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        engine = createEngine(opts);
        engine.tela?.recover();
        server = createEngineServer(engine, {token: "client"});
        base = await listen(server);
        state = "completed";
        await eventually(() => engine.tasks.get(first.id)?.status === "succeeded");
        assert.equal(submitted.length, 1);
        const finished = await (await get("/v1/videos/" + first.id)).json() as {status: string; seconds: string};
        assert.equal(finished.status, "completed");
        assert.equal(finished.seconds, "6");
        const detail = await (await get("/api/runs/" + encodeURIComponent("task:" + first.id))).json() as any;
        assert.deepEqual(detail.logs, []);
        const refs = detail.submittedReferences as Array<{fieldId: string; type: string; storageKey: string}>;
        assert.deepEqual(refs.map(ref => [ref.fieldId, ref.type]), [
            ["refs:1", "image"], ["videos:1", "video"], ["audios:1", "audio"], ["first-frame", "image"],
        ]);
        assert.equal(refs[0].storageKey, refs[3].storageKey, "identical media share an archive but keep their roles");
        for (const [i, mime] of ["image/png", "video/mp4", "audio/wav", "image/png"].entries()) {
            const response = await get("/media/" + encodeURIComponent(refs[i].storageKey));
            assert.equal(response.status, 200);
            assert.match(response.headers.get("content-type") ?? "", new RegExp("^" + mime));
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0]));
        }
        assert.doesNotMatch(JSON.stringify(refs), /base64|from-config|filePath/);
        assert.equal(detail.prompt, submitted[0].prompt);
        assert.equal(detail.taskPrompt, submitted[0].prompt);
        const { refs: _refs, videos: _videos, audios: _audios, "first-frame": _first, ...wire } = submitted[0];
        assert.deepEqual(detail.requestParameters, wire, "show only forwarded fields; no inferred fps or width, preserve numeric seconds");
        assert.deepEqual(detail.taskParameters, {
            negative_prompt: "blur", size: submitted[0].size, width: 1280, height: 704, seconds: "6",
            fps: 24, cfg: submitted[0].cfg, checkpoint: submitted[0].model,
            seed: 0, steps: 8, sampler: "euler", audio_mode: "none",
            reference_count: 1, video_reference_count: 1, audio_reference_count: 1,
            first_frame: true, last_frame: false,
        });
        assert.doesNotMatch(JSON.stringify(detail.taskParameters), /base64|from-config/);
        const result = await get("/v1/videos/" + first.id + "/content");
        assert.equal(result.headers.get("content-type"), "video/mp4");
        assert.deepEqual(Buffer.from(await result.arrayBuffer()), sample);

        const legacy = engine.tasks.create(TELA_TASK_KIND, {}, { size: "864x480", seconds: "8", token: "hidden", refs: [image] });
        engine.tasks.update(legacy.id, { model: "tela-h3", executor: "tela", status: "succeeded" });
        const legacyDetail = await (await get("/api/runs/" + encodeURIComponent("task:" + legacy.id))).json() as any;
        assert.deepEqual(legacyDetail.taskParameters, { size: "864x480", seconds: "8" });
        assert.equal(legacyDetail.prompt, null);
        assert.equal(legacyDetail.submittedReferences, undefined);
        const list = await (await get("/api/runs")).json() as any;
        assert.equal(list.data.some((row: any) => Object.hasOwn(row, "taskParameters")), false);

        state = "queued";
        const form = new FormData();
        form.set("model", "tela-h3");
        form.set("prompt", "B");
        form.append("image[]", new Blob([Buffer.from([1])], {type: "image/png"}), "ref.png");
        form.append("first_frame", new Blob([Buffer.from([2])], {type: "image/png"}), "pin.png");
        const second = await (await fetch(base + "/v1/videos", {method: "POST", body: form, headers: {authorization: "Bearer client"}})).json() as {id: string};
        await eventually(() => engine.tasks.events(second.id).some(e => e.type === "submitted"));
        assert.deepEqual(submitted[1].refs, [{data: "data:image/png;base64,AQ=="}]);
        assert.equal(submitted[1]["first-frame"], "data:image/png;base64,Ag==");
        assert.equal((await (await post("/api/tasks/" + second.id + "/cancel", {})).json() as {status: string}).status, "cancelled");
        assert.equal(deleted, 2);

        state = "failed";
        const third = await (await post("/v1/videos", payload)).json() as {id: string};
        await eventually(() => engine.tasks.get(third.id)?.status === "failed");
        assert.match(engine.tasks.get(third.id)?.error ?? "", /checkpoint unavailable/);
    } finally {
        engine.close();
        server.closeAllConnections();
        upstream.closeAllConnections();
        await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => upstream.close(() => resolve()))]);
        fs.rmSync(dir, {recursive: true, force: true});
    }
});


async function cancelFixture(t: import("node:test").TestContext, options: {
    queued?: () => Record<string, unknown>; deleted?: () => Promise<[number, unknown]> | [number, unknown];
    afterDeleteStatus?: () => number;
}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-cancel-receipt-"));
    let deletes = 0, missingReads = 0;
    const upstream = http.createServer(async (req, res) => {
        const json = (code: number, data: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
        if (req.url === "/health") return json(200, {ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        if (req.url === "/v1/videos" && req.method === "POST") { req.resume(); return json(202, { id: "upstream-1", status: "queued" }); }
        if (req.url !== "/v1/videos/upstream-1") return json(404, {});
        if (req.method === "DELETE") { deletes++; const [code, data] = await options.deleted!(); return json(code, data); }
        const code = deletes ? options.afterDeleteStatus?.() ?? 200 : 200;
        if (code === 404) missingReads++;
        return json(code, options.queued?.() ?? { id: "upstream-1", status: "queued" });
    });
    const origin = await listen(upstream);
    const engine = createEngine({ dirs: { dataDir: dir }, tela: { url: origin } });
    const server = createEngineServer(engine, { token: "fixture" });
    const url = await listen(server);
    const post = async (route: string, body = {}, once = false) => {
        const result = await fetch(url + route, { method: "POST", headers: { authorization: "Bearer fixture", "content-type": "application/json", ...(once ? {"x-canvas-cancel-once":"1"} : {}) }, body: JSON.stringify(body) });
        assert.equal(result.status, 200);
        return result.json();
    };
    t.after(async () => {
        engine.close(); server.closeAllConnections(); upstream.closeAllConnections();
        await Promise.all([server, upstream].map(s => new Promise<void>(done => s.close(() => done()))));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const { id } = await post("/v1/videos", { model: "tela-h3", prompt: "offline fixture" });
    await eventually(() => engine.tasks.events(id).some(e => e.type === "submitted"));
    return { id, engine, cancel: (alias = "v1", once = false) => post("/" + alias + "/tasks/" + id + "/cancel", {}, once), deletes: () => deletes, missingReads: () => missingReads };
}

test("Tela only marks cancellation from a matching affirmative deletion receipt", async t => {
    let response: [number, unknown] = [200, { deleted: false }];
    let identity = "another-job";
    const api = await cancelFixture(t, { queued: () => ({ id: identity, status: "queued" }), deleted: () => response });
    assert.equal((await api.cancel()).status, "running");
    assert.equal(api.deletes(), 0, "mismatched identity must not issue DELETE");
    identity = "upstream-1";
    for (const body of [{ deleted: false }, {}, { deleted: true, id: "wrong" }, { deleted: true, object: "video" }]) {
        response = [200, body]; assert.equal((await api.cancel()).status, "running");
    }
    response = [204, undefined]; assert.equal((await api.cancel()).remoteCancellation.state, "unconfirmed");
    response = [409, {}]; assert.equal((await api.cancel()).remoteCancellation.state, "running_not_interruptible");
    response = [200, { id: identity, object: "video.deleted", deleted: true }];
    assert.equal((await api.cancel()).status, "cancelled");
    assert.equal(api.deletes(), 7);
});

test("concurrent cancel aliases share one DELETE; observer 404 waits for the pending receipt", async t => {
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const api = await cancelFixture(t, { deleted: async () => { await gate; return [200, { id: "upstream-1", object: "video.deleted", deleted: true }]; },
        afterDeleteStatus: () => 404 });
    const requests = Array.from({ length: 8 }, (_, i) => api.cancel(i % 2 ? "v1" : "api"));
    // Simulate native Tela erasing the job before the client receives the DELETE response body.
    try { await eventually(() => api.missingReads() > 0); }
    finally { resume(); }
    const done = await Promise.all(requests);
    assert.equal(api.deletes(), 1);
    assert.ok(done.every(row => row.status === "cancelled"));
    assert.equal(api.engine.tasks.get(api.id)?.status, "cancelled");
});

test("Tela previews are opt-in, use the original task receipt and end with the task", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-preview-"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7koAAAAASUVORK5CYII=", "base64");
    let state = "queued", frame = "missing";
    const posts: unknown[] = [], previews: string[] = [];
    let routeCalls = 0;
    const upstream = http.createServer(async (req, res) => {
        const json = (body: unknown) => res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify(body));
        if (req.url === "/health") return json({ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        if (req.url === "/v1/chat/completions" && req.method === "POST") {
            routeCalls++;
            for await (const _ of req) { /* consume mock router input */ }
            return json({choices:[{message:{content:JSON.stringify({workflow:"tela-h3",confidence:"high",reason:"fixture route"})}}]});
        }
        if (req.method === "POST") {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            posts.push(JSON.parse(Buffer.concat(chunks).toString()));
            return json({id: "video-" + posts.length});
        }
        if (req.url?.endsWith("/preview")) {
            previews.push(req.url);
            if (frame === "missing") return res.writeHead(404).end();
            assert.equal(req.headers.authorization, "Bearer server-key");
            return res.writeHead(200, {"content-type": "image/png", "x-tela-preview-step": "4",
                "x-tela-preview-steps": "12", "x-tela-preview-seq": "3",
                ...(frame === "large" ? {"content-length": String(9 * 1024 * 1024)} : {})})
                .end(frame === "valid" ? png : Buffer.from("not PNG"));
        }
        if (req.url?.endsWith("/content")) return res.writeHead(200, {"content-type": "video/mp4"}).end(sample);
        return json({status: state, ...(req.url?.endsWith("/video-4") && state === "in_progress" ? { preview_available: true, preview_seq: 4 } : {})});
    });
    const upstreamUrl = await listen(upstream);
    const engine = createEngine({dirs: {dataDir: dir, mediaDir: path.join(dir, "media")}, tela: {url: upstreamUrl, key: "server-key"}});
    const server = createEngineServer(engine, {token: "client"});
    const base = await listen(server);
    const get = (route: string) => fetch(base + route, {headers: {authorization: "Bearer client"}});
    const post = (fields: Record<string, unknown>) => fetch(base + "/v1/videos", {method: "POST",
        headers: {authorization: "Bearer client", "content-type": "application/json"},
        body: JSON.stringify({model: "tela-h3", prompt: "Preview", ...fields})});
    try {
        const dry = await (await post({preview: true, dry_run: true})).json() as any;
        assert.equal(dry.values.preview, true);
        const multipart = new FormData();
        for (const [key, value] of Object.entries({model: "tela-h3", prompt: "Preview", preview: "on", dry_run: "true"})) multipart.set(key, value);
        const trial = await fetch(base + "/v1/videos", {method: "POST", headers: {authorization: "Bearer client"}, body: multipart});
        assert.equal(trial.status, 200);
        assert.equal((await trial.json() as any).values.preview, true);
        for (const [preview, expected] of [
            ["auto", "auto"], ["linear", "linear"], ["VAE:FPS=2.5", "vae:fps=2.5"],
            ["on:fps=auto", "on:fps=auto"], ["on:fps=full", "on:fps=full"],
            ["1", true], ["none", false],
        ] as const) {
            const response = await post({ preview, dry_run: true });
            assert.equal(response.status, 200, preview);
            assert.equal((await response.json() as any).values.preview, expected);
        }
        for (const preview of ["nonsense", "/tmp/decoder.safetensors", "https://example.invalid/decoder", "on:fps=0",
            "vae:fps=25", "linear:fps=2", "off:fps=2", "on:fps=2:fps=3", {}]) {
            assert.equal((await post({preview})).status, 400, String(preview));
        }
        const model = await (await get("/v1/models/tela-h3")).json() as any;
        assert.deepEqual(model.fields.find((field: any) => field.id === "preview"), {
            id: "preview", name: "生成中预览", type: "dropdown", input: "preview", options: ["", "off", "on", "auto", "linear", "vae"], default: "",
        });
        const initialCount = engine.db.prepare("SELECT COUNT(*) AS count FROM tasks").get()?.count;
        for (const force of [false, true]) {
            const body = playgroundBody({ model: "tela-h3", prompt: "Playground validation" }, '{"dry_run":false}', {
                cap: "video", validateOnly: !force, forceValidation: force, telaPreview: true,
            });
            const files = force ? [["first_frame", new File([png], "frame.png", { type: "image/png" })] as const] : [];
            const check = await fetch(base + "/v1/videos", playgroundRequest(body, files, "", { authorization: "Bearer client" }));
            assert.equal(check.status, 200);
            const checked = await check.json() as any;
            assert.equal(checked.object, "params_preview");
            assert.equal(checked.values.preview, true);
            assert.equal(checked.values.first_frame, force);
        }
        // Exercise the actual Playground request builder and gateway dry-run for
        // all selectable dimensions, including a preset-specific custom size.
        for (const size of telaSizeChoices("800x448", "736x416")) {
            const body = playgroundBody({model: "tela-h3", prompt: "Size validation", size}, "", {cap:"video", validateOnly:true});
            const result = await fetch(base + "/v1/videos", playgroundRequest(body, [], "", {authorization:"Bearer client"}));
            assert.equal(result.status, 200, size);
            const receipt = await result.json() as any;
            assert.equal(receipt.object, "params_preview");
            assert.equal(receipt.values.size, size);
        }
        for (const size of ["1920x1080", "720x1280", "1080x1920", "640x360"]) {
            assert.ok(!(TELA_SIZE_OPTIONS as readonly string[]).includes(size));
            assert.equal((await post({size,dry_run:true})).status,400,size);
        }
        for (const duration of [{seconds: 5}, {frames: 144}]) {
            const body = playgroundBody({model:"tela-h3",prompt:"Duration validation", ...duration}, "", {cap:"video", validateOnly:true});
            const result = await fetch(base + "/v1/videos", playgroundRequest(body, [], "", {authorization:"Bearer client"}));
            assert.equal(result.status,200);
            const receipt = await result.json() as any;
            for (const [key,value] of Object.entries(duration)) assert.equal(receipt.values[key],value);
            assert.equal(receipt.values["seconds" in duration ? "frames" : "seconds"],undefined);
        }
        const conflict = playgroundBody({model:"tela-h3",prompt:"Conflict validation",seconds:5}, '{"frames":144}', {cap:"video", validateOnly:true});
        assert.equal((await fetch(base + "/v1/videos", playgroundRequest(conflict, [], "", {authorization:"Bearer client"}))).status,400);
        assert.equal(engine.db.prepare("SELECT COUNT(*) AS count FROM tasks").get()?.count, initialCount);
        assert.equal(posts.length, 0);
        for (const [fields, explicit, expected] of [
            [{preview: "linear"}, {}, "linear"],
            [{preview: "on"}, {preview: false}, false],
            [{preview: "on"}, {preview: null}, undefined],
            [{preview: false}, {preview: "vae:fps=3"}, "vae:fps=3"],
        ] as const) {
            const response = await post({fields, ...explicit, dry_run:true});
            assert.equal(response.status, 200, await response.clone().text());
            assert.equal((await response.json() as any).values.preview, expected);
        }
        assert.equal((await post({fields:{preview:"invalid"},dry_run:true})).status,400);
        const textChannel = await fetch(base + "/api/text-channels", {method:"POST",headers:{authorization:"Bearer client","content-type":"application/json"},
            body:JSON.stringify({name:"Preview router fixture",baseUrl:upstreamUrl,apiKey:"fixture-key",models:["fixture-router"]})});
        assert.equal(textChannel.status,201,await textChannel.clone().text());
        createModel(engine,{name:"preview-omni",capability:"video",workflows:["tela-h3"],
            omni:{enabled:true,indexPrompt:"",candidates:[{workflow:"tela-h3",enabled:true,triggers:[]}]}});
        const routed = await post({model:"preview-omni",fields:{preview:true}});
        assert.equal(routed.status,200,await routed.clone().text());
        const {id,execution_route} = await routed.json() as any;
        assert.equal(execution_route.engine,"tela");
        assert.equal(routeCalls,1);
        await eventually(() => engine.tasks.events(id).some(e => e.type === "submitted"));
        const {id: other} = await (await post({preview: false})).json() as any;
        await eventually(() => engine.tasks.events(other).some(e => e.type === "submitted"));
        const {id: mode} = await (await post({preview: "vae:fps=3"})).json() as any;
        await eventually(() => engine.tasks.events(mode).some(e => e.type === "submitted"));
        const {id: inherited} = await (await post({})).json() as any;
        await eventually(() => engine.tasks.events(inherited).some(e => e.type === "submitted"));
        assert.deepEqual(posts.map(p => (p as any).preview), [true, false, "vae:fps=3", undefined]);
        assert.equal(Object.hasOwn(posts[3] as object, "preview"), false, "normal submissions preserve Tela server defaults");
        const detail = await (await get("/v1/videos/" + id)).json() as any;
        assert.equal(detail.preview_url, base + "/v1/videos/" + id + "/preview");
        assert.equal(detail.preview.source, "tela");
        const run = async (taskId: string) => (await get("/api/runs/" + encodeURIComponent("task:" + taskId))).json() as Promise<any>;
        assert.equal((await run(id)).telaPreviewAvailable, true);
        assert.equal((await run(other)).telaPreviewAvailable, undefined);
        assert.equal((await run(other)).telaPreviewMode, "disabled");
        assert.equal((await run(other)).taskParameters.preview, false);
        assert.equal((await run(mode)).taskParameters.preview, "vae:fps=3");
        assert.equal((await run(inherited)).taskParameters.preview, undefined);
        assert.equal((await run(inherited)).telaPreviewMode, "inherited");
        assert.equal((await run(mode)).telaPreviewMode, "enabled");
        assert.equal((await run(mode)).telaPreviewAvailable, true);
        const modeState = await (await get("/v1/videos/" + mode)).json() as any;
        assert.equal(modeState.preview_url, base + "/v1/videos/" + mode + "/preview");
        assert.equal(engine.tasks.getSummary(mode, true)?.params.preview, "vae:fps=3");
        assert.equal(engine.tasks.get(mode)?.input.requestParameters && (engine.tasks.get(mode)?.input.requestParameters as any).preview, "vae:fps=3");
        assert.equal(previews.length, 0, "run polling does not request a frame itself");
        assert.equal(JSON.stringify(detail).includes("base64"), false);
        const preview = () => get("/v1/videos/" + id + "/preview?upstream_id=video-2");
        const pending = await preview();
        assert.equal(pending.status, 404);
        assert.equal(pending.headers.get("cache-control"), "no-store");
        assert.equal((await get("/v1/videos/" + other + "/preview")).status, 404);
        assert.equal((await get("/v1/videos/" + inherited + "/preview")).status, 404);
        state = "in_progress"; frame = "valid";
        await eventually(() => (engine.tasks.get(inherited)?.result?.telaReceiptWatch as any)?.preview === 4);
        assert.equal((await run(inherited)).telaPreviewAvailable, true);
        assert.equal((await run(inherited)).telaPreviewMode, "enabled");
        const inheritedFrame = await get("/v1/videos/" + inherited + "/preview");
        assert.equal(inheritedFrame.status, 200);
        assert.deepEqual(Buffer.from(await inheritedFrame.arrayBuffer()), png);
        const ready = await preview();
        assert.equal(ready.status, 200);
        assert.equal(ready.headers.get("cache-control"), "no-store");
        assert.equal(ready.headers.get("x-tela-preview-step"), "4");
        assert.equal(ready.headers.get("x-tela-preview-seq"), "3");
        const modeFrame = await get("/v1/videos/" + mode + "/preview?upstream_id=video-2");
        assert.equal(modeFrame.status, 200);
        assert.deepEqual(Buffer.from(await modeFrame.arrayBuffer()), png);
        assert.equal(previews.at(-1), "/v1/videos/video-3/preview");
        assert.equal((await fetch(base + "/v1/videos/" + mode + "/preview")).status, 401);
        assert.deepEqual(Buffer.from(await ready.arrayBuffer()), png);
        assert.deepEqual(engine.tasks.events(id).filter(e => e.type === "tela.preview_step").map(e => [e.payload.step, e.payload.steps]), [[4, 12]]);
        for (const invalid of ["bad", "large"]) {
            frame = invalid;
            assert.equal((await preview()).status, 502);
        }
        state = "completed";
        await eventually(() => engine.tasks.get(id)?.status === "succeeded");
        assert.equal((await run(id)).telaPreviewAvailable, undefined);
        const before = previews.length;
        assert.equal((await preview()).status, 404);
        assert.equal(previews.length, before);
        assert.ok(previews.every(p => ["/v1/videos/video-1/preview", "/v1/videos/video-3/preview", "/v1/videos/video-4/preview"].includes(p)));
        assert.equal(posts.length, 4);
        const archive = base + "/v1/videos/" + id + "/content";
        const auth = { authorization: "Bearer client" };
        const full = await fetch(archive, { headers: auth });
        assert.equal(full.headers.get("content-type"), "video/mp4");
        assert.ok(full.headers.get("content-disposition"));
        assert.equal(full.headers.get("accept-ranges"), "bytes");
        assert.deepEqual(Buffer.from(await full.arrayBuffer()), sample);
        const range = await fetch(archive, { headers: { ...auth, range: "bytes=0-7" } });
        assert.equal(range.status, 206);
        assert.equal(range.headers.get("content-range"), `bytes 0-7/${sample.length}`);
        assert.deepEqual(Buffer.from(await range.arrayBuffer()), sample.subarray(0,8));
        const head = await fetch(archive, { method: "HEAD", headers: auth });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-length"), String(sample.length));
        assert.equal(await head.text(), "");
        assert.equal((await fetch(archive, { headers: { ...auth, range: `bytes=${sample.length}-` } })).status, 416);
        assert.equal((await fetch(archive, { headers: { range: "bytes=0-7" } })).status, 401);
    } finally {
        engine.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
        await new Promise<void>(resolve => upstream.close(() => resolve()));
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test("Tela ignores a status reply for a different job and recovers the original receipt", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-status-identity-"));
    let posts = 0, reads = 0, downloads = 0;
    let matches = false;
    const upstream = http.createServer((req, res) => {
        const json = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
        if (req.url === "/health") return json({ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        if (req.method === "POST") { req.resume(); posts++; return json({ id: "expected" }); }
        if (req.url === "/v1/videos/expected/content") {
            downloads++;
            return res.writeHead(200, { "content-type": "video/mp4" }).end(sample);
        }
        if (req.url === "/v1/videos/expected") {
            reads++;
            return json({ id: matches ? "expected" : "different", status: "completed" });
        }
        return res.writeHead(404).end();
    });
    const origin = await listen(upstream);
    const engine = createEngine({ dirs: { dataDir: dir }, tela: { url: origin } });
    const server = createEngineServer(engine, { token: "fixture" });
    const base = await listen(server);
    t.after(async () => {
        engine.close(); server.closeAllConnections(); upstream.closeAllConnections();
        await Promise.all([server, upstream].map(s => new Promise<void>(done => s.close(() => done()))));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const response = await fetch(base + "/v1/videos", { method: "POST",
        headers: { authorization: "Bearer fixture", "content-type": "application/json" },
        body: JSON.stringify({ model: "tela-h3", prompt: "mock receipt identity" }) });
    assert.equal(response.status, 200);
    const { id } = await response.json() as { id: string };
    await eventually(() => reads >= 1);
    await sleep(100);
    assert.equal(downloads, 0);
    assert.equal(engine.tasks.get(id)?.status, "running");
    assert.ok(!engine.tasks.events(id).some(e => e.type === "tela.output_ready"));
    matches = true;
    await eventually(() => engine.tasks.get(id)?.status === "succeeded");
    assert.equal(downloads, 1);
    assert.equal(posts, 1);
});

test("Tela unreachable tracking is visibly uncertain, retires boundedly, and never resubmits", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-status-outage-"));
    let state = "healthy", posts = 0, reads = 0;
    const upstream = http.createServer((req, res) => {
        if (req.method === "POST") { req.resume(); posts++; return res.end(JSON.stringify({ id: "original" })); }
        if (req.url === "/health") return res.writeHead(state === "outage" ? 503 : 200).end(JSON.stringify({ ok: true, ready: true, jobs_queued: 0, jobs_in_progress: 1 }));
        if (req.url === "/v1/videos/original/content") return res.writeHead(200, { "content-type": "video/mp4" }).end(sample);
        reads++;
        if (state === "outage") return res.writeHead(503).end();
        return res.end(JSON.stringify({ id: "original", status: state === "completed" ? "completed" : "in_progress", progress: 49 }));
    });
    const origin = await listen(upstream);
    const engine = createEngine({ dirs: { dataDir: dir }, tela: { url: origin } });
    const tracker = new TelaH3({ url: origin }, engine.tasks, engine.media, () => {}, 10,
        { firstRetryMs: 20, retryMs: 20, minUnavailableMs: 80 });
    const server = createEngineServer(engine, { token: "fixture" });
    const base = await listen(server);
    t.after(async () => {
        tracker.close(); engine.close(); server.closeAllConnections(); upstream.closeAllConnections();
        await Promise.all([server, upstream].map(s => new Promise<void>(done => s.close(() => done()))));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const get = async (route: string) => (await fetch(base + route, { headers: { authorization: "Bearer fixture" } })).json() as Promise<any>;
    const id = tracker.run({ prompt: "outage", size: "864x480", seconds: 5 }).id;
    await eventually(() => engine.tasks.get(id)?.progress === 0.49);
    state = "outage";
    await eventually(() => engine.tasks.events(id).some(row => row.type === "tela.status_unreachable"));
    const active = await get("/api/runs/" + encodeURIComponent("task:" + id));
    assert.equal(active.status, "running");
    assert.match(active.error, /核对原任务/);
    assert.equal(active.progress, 0.49);
    await eventually(() => engine.tasks.get(id)?.status === "failed");
    const archived = await get("/v1/videos/" + id);
    assert.equal(archived.error.code, "tela_observation_archived");
    assert.equal(archived.status, "failed");
    assert.equal(engine.tasks.get(id)?.result?.remoteTaskId, "original");
    assert.equal(posts, 1);
    assert.ok(reads >= 4);
    assert.equal(engine.tasks.events(id).filter(e => e.type === "tela.observation_archived").length, 1);
});

test("a cancel during the original POST survives delayed acceptance; only the exact queued Tela job is deleted", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-delayed-cancel-"));
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const trace: string[] = [];
    const upstream = http.createServer(async (req, res) => {
        const json = (code: number, body: unknown) => res.writeHead(code, {"content-type":"application/json"}).end(JSON.stringify(body));
        req.resume();
        if (req.headers.authorization !== "Bearer engine-only") return json(401,{});
        if (req.url === "/health") return json(200, {ok:true,ready:true,jobs_queued:0,jobs_in_progress:0});
        trace.push(req.method + " " + req.url);
        if (req.method === "POST" && req.url === "/v1/videos") { await held; return json(202,{id:"late-opaque-id"}); }
        if (req.url !== "/v1/videos/late-opaque-id") return json(404,{});
        return req.method === "DELETE" ? json(200,{id:"late-opaque-id",object:"video.deleted",deleted:true}) : json(200,{id:"late-opaque-id",status:"queued"});
    });
    const origin = await listen(upstream);
    const engine = createEngine({dirs:{dataDir:dir}, tela:{url:origin, key:"engine-only"}});
    const gateway = createEngineServer(engine, {token:"client-only"});
    const url = await listen(gateway);
    t.after(async () => { release(); engine.close(); for(const s of [gateway,upstream]) {s.closeAllConnections(); await new Promise<void>(r=>s.close(()=>r()));} fs.rmSync(dir,{force:true,recursive:true}); });
    const call = async (path: string, body?: object) => (await fetch(url+path,{method:body?"POST":"GET",headers:{authorization:"Bearer client-only","content-type":"application/json"},...(body?{body:JSON.stringify(body)}:{})})).json();
    const {id} = await call("/v1/videos",{model:"tela-h3",prompt:"original generation"});
    await eventually(()=>trace.includes("POST /v1/videos"));
    assert.equal((await call("/v1/tasks/"+id+"/cancel",{})).remoteCancellation.state,"awaiting_receipt");
    assert.deepEqual(trace,["POST /v1/videos"]); release();
    await eventually(()=>engine.tasks.get(id)?.status==="cancelled");
    assert.deepEqual(trace,["POST /v1/videos","GET /v1/videos/late-opaque-id","DELETE /v1/videos/late-opaque-id"]);
    assert.equal((await call("/v1/tasks/"+id)).remoteCancellation.state,"confirmed");
});

test("restart recovers persisted cancellation from exact original receipt without re-submission or blind DELETE replay", async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"tela-restart-cancel-"));
    const trace:string[]=[];
    const upstream=http.createServer((req,res)=>{
        trace.push(req.method+" "+req.url);
        const id=req.url?.split("/").pop();
        res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(req.method==="DELETE"?{id,object:"video.deleted",deleted:true}:{id,status:"queued"}));
    });
    const url=await listen(upstream);
    const opts={dirs:{dataDir:dir},tela:{url}};
    let engine=createEngine(opts);
    const row=(remote:string,state:string)=>{
        const task=engine.tasks.create(TELA_TASK_KIND,{},{});
        engine.tasks.update(task.id,{status:"running",executor:"tela",model:"tela-h3"});
        engine.tasks.addEvent(task.id,"submitted",{provider:"tela",origin:url+"/v1/videos",taskId:remote});
        engine.tasks.addEvent(task.id,"tela.cancel",{provider:"tela",state,message:"saved"});
        return task.id;
    };
    const safe=row("just-queued","awaiting_receipt"), lost=row("lost-ack","sending");
    engine.close();engine=createEngine(opts);
    t.after(async()=>{engine.close(); upstream.closeAllConnections();await new Promise<void>(r=>upstream.close(()=>r()));fs.rmSync(dir,{force:true,recursive:true});});
    engine.tela!.recover();
    await eventually(()=>engine.tasks.get(safe)?.status==="cancelled" && trace.includes("GET /v1/videos/lost-ack"));
    assert.equal(engine.tela!.cancellation(lost)?.state,"unconfirmed");
    assert.equal(engine.tasks.get(lost)?.status,"running");
    assert.deepEqual(trace.filter(x=>x.startsWith("DELETE")),["DELETE /v1/videos/just-queued"]);
    assert.ok(!trace.some(x=>x.startsWith("POST")));
});

test("a repeated Canvas cancellation with lost DELETE acknowledgement does not delete a second time",async t=>{
    const api=await cancelFixture(t,{deleted:()=>[204,undefined]});
    assert.equal((await api.cancel("v1",true)).remoteCancellation.state,"unconfirmed");
    assert.equal((await api.cancel("v1",true)).remoteCancellation.state,"unconfirmed");
    assert.equal(api.deletes(),1);
    assert.equal(api.engine.tasks.get(api.id)?.status,"running");
});
