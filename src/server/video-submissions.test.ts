import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createModel } from "../models/registry.js";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { videoSubmissions } from "./video-submissions.js";

test("video request reservations survive restart and only exact evidence changes their outcome", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-receipt-db-"));
    const dirs = { dataDir: root, mediaDir: path.join(root, "media") };
    let engine = createEngine({ dirs });
    try {
        const a = videoSubmissions(engine.db);
        const requestId = crypto.randomUUID(), rejectionId = crypto.randomUUID();
        assert.equal(a.lookup(requestId), null);
        const reserved = a.reserve(requestId, "model", "revision");
        assert.equal(reserved.fresh, true);
        assert.equal(a.lookup(requestId)?.outcome, "pending");
        a.reserve(rejectionId, "rejected", null);
        a.rejectBeforeExecution(rejectionId);
        engine.tasks.create(reserved.row.task_id, "video", {}, {});
        // A late rejection must not supersede the exact original accepted task.
        a.rejectBeforeExecution(requestId);
        engine.close();
        engine = createEngine({ dirs });
        const b = videoSubmissions(engine.db);
        assert.equal(b.reserve(requestId, "different request", null).fresh, false);
        assert.deepEqual(b.lookup(requestId), { object: "canvas.video_submission.v1", outcome: "accepted",
            request_id: requestId, model: "model", workflow_revision: "revision", task_id: reserved.row.task_id });
        assert.deepEqual(b.lookup(rejectionId), { object: "canvas.video_submission.v1", outcome: "not_submitted",
            request_id: rejectionId, model: "rejected", workflow_revision: null });
    } finally { engine.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("authenticated video gateway serializes POST by request ID and exposes its original receipt", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-receipt-http-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, databaseFile: ":memory:" });
    const server = createEngineServer(engine, { token: "test-token" });
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close(); fs.rmSync(root, { recursive: true, force: true });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const headers = { "content-type": "application/json", authorization: "Bearer test-token" };
    const installed = await fetch(base + "/api/workflows", { method: "POST", headers, body: JSON.stringify({
        name: "receipt.json", workflow: { "1": { class_type: "PrimitiveString", inputs: { value: "synthetic" } } },
    }) });
    assert.equal(installed.status, 201, await installed.clone().text());
    const { name: model } = await installed.json() as { name: string };
    createModel(engine, {name:model,workflows:[model]});
    let entered = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    t.mock.method(engine.executor, "runBackground", async (_workflow: unknown, _config: unknown, _fields: unknown, _client: string, _target: unknown, _name: string, clientTaskId: string) => {
        entered++;
        await held;
        const task = engine.tasks.create(clientTaskId, "video", {}, {});
        return { taskId: task.id };
    });
    const requestId = crypto.randomUUID();
    const post = () => fetch(base + "/v1/videos", { method: "POST", headers: { ...headers, "x-canvas-video-request-id": requestId },
        body: JSON.stringify({ model, prompt: "synthetic" }) });
    const lookup = (id: string, auth = true) => fetch(base + "/v1/video-submissions/" + id, { headers: auth ? headers : {} });
    assert.equal((await lookup(crypto.randomUUID())).status, 404);
    const first = post();
    try {
        for (let i = 0; i < 200 && !entered; i++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(entered, 1);
        assert.equal((await lookup(requestId, false)).status, 401);
        assert.equal((await (await lookup(requestId)).json()).outcome, "pending");
        assert.equal((await post()).status, 409);
        assert.equal(entered, 1);
    } finally { release(); }
    const created = await first;
    assert.equal(created.status, 202, await created.clone().text());
    const job = await created.json();
    const original = await lookup(requestId);
    assert.equal(original.headers.get("cache-control"), "no-store");
    assert.deepEqual(await original.json(), { object: "canvas.video_submission.v1", outcome: "accepted", request_id: requestId,
        model, workflow_revision: null, task_id: job.id });
    assert.equal((await (await post()).json()).id, job.id);
    const rejectedId = crypto.randomUUID();
    const revision = "v1:" + "0".repeat(64);
    const rejected = await fetch(base + "/v1/videos/pinned", { method: "POST", headers: { ...headers, "x-canvas-video-request-id": rejectedId },
        body: JSON.stringify({ model, expected_workflow_revision: revision }) });
    assert.equal(rejected.status, 409);
    assert.deepEqual(await (await lookup(rejectedId)).json(), { object: "canvas.video_submission.v1", outcome: "not_submitted",
        request_id: rejectedId, model, workflow_revision: revision });
    assert.equal(entered, 1);
});

test("pre-admission task rows are visible but pending, recover without submit after restart, and never override admitted receipts",()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"provision-receipt-"));
    const dirs={dataDir:root,mediaDir:path.join(root,"media")};let engine=createEngine({dirs});
    try{
        const ledger=videoSubmissions(engine.db), waiting=crypto.randomUUID(),admitted=crypto.randomUUID();
        for(const req of [waiting,admitted]){
            const {row}=ledger.reserve(req,"fixture",null);
            engine.tasks.create(row.task_id,"workflow",{},{provisionPhase:req===admitted?"admitted":"waiting"});
            assert.equal(ledger.lookup(req)?.outcome,req===admitted?"accepted":"pending");
        }
        const waitingTask=ledger.reserve(waiting,"fixture",null).row.task_id;
        engine.tasks.update(waitingTask,{status:"failed",error:"waiting interrupted"});
        engine.close();engine=createEngine({dirs});
        const current=videoSubmissions(engine.db);
        assert.equal(current.lookup(waiting)?.outcome,"not_submitted");
        assert.equal(current.lookup(admitted)?.outcome,"accepted");
        const row=current.reserve(waiting,"fixture",null).row;
        assert.equal(engine.tasks.get(row.task_id)?.status,"failed");
        assert.equal(current.reserve(waiting,"fixture",null).fresh,false);
        assert.equal(engine.tasks.events(row.task_id).some(e=>e.type==="submitted"),false);
        current.rejectBeforeExecution(admitted);
        assert.equal(current.lookup(admitted)?.outcome,"accepted");
    } finally {engine.close();fs.rmSync(root,{recursive:true,force:true});}
});
