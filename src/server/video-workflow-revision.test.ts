import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { createModel, updateModel } from "../models/registry.js";

test("no-provider pin: stale graph/field/model defaults reject before submission, exact snapshot gets its receipt", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "video-workflow-pin-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
    const server = createEngineServer(engine);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close(); fs.rmSync(root, { recursive: true, force: true });
    });
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const graph = (v: number) => ({ "1": { class_type: "Example", inputs: { scale: v } } });
    const { name: wf } = await engine.workflows.upload("film.json", graph(1));
    let config = (await engine.workflows.get(wf)).config;
    config = { ...config, fields: [{ id: "scale", name: "scale", type: "number", node: "1", input: "scale", default: 2 }] };
    await engine.workflows.saveConfig(wf, config);
    const model = createModel(engine, { name: "alias", workflows: [wf], params: { text: { scale: 3 } } });
    const calls: unknown[][] = [];
    // No provider, no task. Even the accepted branch stops at the execution boundary.
    t.mock.method(engine.executor, "runBackground", async (...args: unknown[]) => {
        calls.push(args); await engine.workflows.saveWorkflow(wf, graph(99)); return { taskId: "fixture" };
    });
    const plan = async () => {
        const r = await fetch(base + "/v1/models/alias?video_workflow_plan=1&reference_count=0");
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("cache-control"), "no-store");
        return (await r.json() as { workflow_revision: string | null }).workflow_revision;
    };
    const submit = (pin: unknown, extra = {}) => fetch(base + "/v1/videos/pinned", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "alias", prompt: "frame", expected_workflow_revision: pin, ...extra }) });
    const a = await plan(); assert.match(a!, /^v1:[a-f0-9]{64}$/);
    const details = await fetch(base + "/v1/models/alias");
    assert.equal(details.headers.get("cache-control"), "no-store");
    assert.equal((await details.json() as { workflow_revision: string }).workflow_revision, a);
    const invalid = await fetch(base + "/v1/models/alias?video_workflow_plan=1&reference_count=-1");
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.get("cache-control"), "no-store");
    assert.equal((await submit(null)).status, 400);
    await engine.workflows.saveWorkflow(wf, graph(2));
    assert.equal((await submit(a)).status, 409);
    const b = await plan(); assert.notEqual(b, a);
    await engine.workflows.saveConfig(wf, { ...config, fields: [{ ...config.fields[0], default: 8 }] });
    const c = await plan(); assert.notEqual(c, b);
    assert.equal((await submit(b)).status, 409);
    updateModel(engine, model.id, { params: { text: { scale: 7 } } });
    const d = await plan(); assert.notEqual(d, c);
    assert.equal((await submit(c)).status, 409);
    assert.equal(calls.length, 0); assert.equal(engine.tasks.list().length, 0);
    const preview = await submit(d, { dry_run: true });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json() as { workflow_revision: string }).workflow_revision, d);
    assert.equal(calls.length, 0);
    const r = await submit(d); assert.equal(r.status, 202);
    assert.equal((await r.json() as { workflow_revision: string }).workflow_revision, d);
    assert.deepEqual(calls[0][0], graph(2));
    assert.equal((calls[0][2] as Record<string, unknown>).scale, 7);
    assert.equal(calls.length, 1);
    // A new execution mode/semantic resolver cannot cause this old pin to spend a provider call.
    await engine.workflows.saveConfig(wf, { ...config, llm: { enabled: true } });
    assert.equal(await plan(), null); assert.equal((await submit(d)).status, 409);
    await engine.workflows.saveConfig(wf, { ...config, runTarget: "cloud" });
    assert.equal(await plan(), null); assert.equal((await submit(d)).status, 409);
    updateModel(engine, model.id, { omni: { enabled: true, indexPrompt: "", routeRule: "ask a routing LLM", candidates: [], defaultByScenario: {} } });
    // The execution-only discovery endpoint must reject dynamic LLM routing;
    // it cannot return an unpinned plan that could later submit a different route.
    const dynamicPlan = await fetch(base + "/v1/models/alias?video_workflow_plan=1&reference_count=0");
    assert.equal(dynamicPlan.status, 409);
    assert.equal((await dynamicPlan.json() as { error: { code: string } }).error.code, "workflow_revision_unavailable");
    assert.equal((await submit(d)).status, 409);
    assert.equal(calls.length, 1); assert.equal(engine.tasks.list().length, 0);
});
