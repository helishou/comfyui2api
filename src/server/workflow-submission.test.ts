import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { WorkflowRequestConflict, workflowRequestSignature } from "../workflows/executor.js";

const config = { title: "local", backend: "comfyui", operation: "t2i", description: "", fields: [] };
const graph = { "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } };

function fixture(t: TestContext) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-submission-"));
    const engine = createEngine({ dirs: { dataDir }, comfyUrl: "http://127.0.0.1:1" });
    t.after(() => { engine.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
    return engine;
}

test("工作流：并发复用 clientTaskId 在第一次 await 前合并；准备失败也要释放占位", async t => {
    const { executor } = fixture(t);
    // 截在准备阶段，固定失败，把并发调度差异与网络计时隔开。
    const prepare = t.mock.method(executor as unknown as { prepareRun(): Promise<never> }, "prepareRun", async () => {
        throw new Error("准备失败");
    });
    const run = (id: string) => executor.runBackground(graph, config, {}, "client", undefined, "film", id);
    const results = await Promise.allSettled(Array.from({ length: 16 }, () => run("same")));
    assert.ok(results.every(row => row.status === "rejected" && /准备失败/.test(row.reason.message)));
    assert.equal(prepare.mock.callCount(), 1);
    await assert.rejects(run("same"), /准备失败/);
    await assert.rejects(run("other"), /准备失败/);
    assert.equal(prepare.mock.callCount(), 3);
});

test("RunningHub：读取图时取消，即使异步回调迟到也不创建远端任务", async t => {
    const engine = fixture(t);
    engine.runningHub.setConfig({ apiKey: "fake", baseUrl: "http://127.0.0.1:1" });
    engine.runningHub.saveWorkflowProfile({ id: "profile", name: "fixture", workflowId: "123", fields: [] });
    const id = "cancel-while-loading";
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        const endpoint = new URL(url).pathname;
        requests.push(endpoint);
        if (endpoint === "/api/openapi/getJsonApiFormat") {
            engine.cancelTask(id);
            return Response.json({ code: 0, data: { prompt: graph } });
        }
        return Response.json({ code: 400 }, { status: 400 });
    });
    const run = () => engine.executor.runBackground(graph, {
        ...config, title: "cloud", runTarget: "cloud", runningHubProfileId: "profile",
    }, {}, "client", undefined, "film", id);
    assert.deepEqual(await run(), { taskId: id });
    await setImmediate();
    assert.equal(engine.tasks.get(id)?.status, "cancelled");
    assert.deepEqual(requests, ["/api/openapi/getJsonApiFormat"]);
    assert.equal(engine.tasks.events(id).some(event => event.type === "actual_submission"), false);
    assert.deepEqual(await run(), { taskId: id }, "同档案重试应返回原回执");
    assert.equal(requests.length, 1);
    await assert.rejects(engine.executor.runBackground(graph, config, {}, "client", undefined, "film", id), /different/);
});


test("workflows: a conflicting concurrent console submission cannot reuse or replace an in-flight operation", async t => {
    const { executor } = fixture(t);
    let finishPreparation!: () => void;
    const gate = new Promise<void>(resolve => { finishPreparation = resolve; });
    const prepare = t.mock.method(executor as unknown as { prepareRun(): Promise<never> }, "prepareRun", async () => {
        await gate;
        throw new Error("test end of preparation");
    });
    const run = (fields: Record<string, unknown>) => executor.runBackground(graph, config, fields, "client", undefined, "film", "console-id",
        undefined, undefined, undefined, workflowRequestSignature("film", graph, config, fields));
    const original = run({ width: 480, nested: { b: [1, 2], a: null } });
    const retry = run({ nested: { a: null, b: [1, 2] }, width: 480 });
    const pending = Promise.allSettled([original, retry]);
    try {
        await assert.rejects(run({ width: 1080, nested: { b: [1, 2], a: null } }), WorkflowRequestConflict);
        await assert.rejects(run({ width: 480, nested: { b: [2, 1], a: null } }), WorkflowRequestConflict);
        assert.equal(prepare.mock.callCount(), 1);
    } finally { finishPreparation(); }
    assert.ok((await pending).every(result => result.status === "rejected" && /test end of preparation/.test(result.reason.message)));
});
