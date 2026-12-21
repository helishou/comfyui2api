import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { handleWorkflowApi } from "./workflow-api.js";

test("同步对比按关联记录判断，区分库读取失败、原文件缺失和实例不可访问", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "sync-status-"));
    const workflowsDir = path.join(dataDir, "library");
    const root = path.join(dataDir, "comfy");
    const originals = path.join(root, "user", "default", "workflows");
    const instance = "127.0.0.1:8188";
    const unavailable = "127.0.0.1:8189";
    const unmounted = "127.0.0.1:8190";
    const graph = { "1": { class_type: "SaveImage", inputs: { filename_prefix: "keep-me" } } };
    const raw = JSON.stringify(graph);
    const hash = createHash("sha256").update(raw).digest("hex");
    await fs.mkdir(originals, { recursive: true });
    await fs.writeFile(path.join(dataDir, "comfyui-instances.json"), JSON.stringify({
        instances: [instance, unavailable, unmounted], roots: { [instance]: root, [unmounted]: path.join(root, "old") },
    }));
    const engine = createEngine({ dirs: { dataDir, workflowsDir } });
    const call = async (route: string, method = "POST", payload: Record<string, unknown> = {}) => {
        const result = await handleWorkflowApi(engine, method, route, new URL(route, "http://localhost"), async () => payload);
        assert.ok(result && "body" in result);
        return result;
    };
    try {
        const save = async (filename: string, host?: string, ignored = false) => {
            const { name } = await engine.workflows.upload(filename, graph);
            if (host) await engine.workflows.saveSourceLink(name, {
                instance: host, relativePath: filename, syncedAt: new Date().toISOString(), syncedSha256: hash, ignoreSync: ignored,
            });
            return name;
        };
        const unlinked = await save("same.json");
        const broken = await save("broken.json", instance);
        const missing = await save("gone.json", instance);
        const noRoot = await save("no-root.json", unavailable);
        const noDir = await save("no-dir.json", unmounted);
        const current = await save("same-hash.json", instance);
        const changed = await save("new-hash.json", instance);
        const ignored = await save("ignored.json", instance, true);

        // The unlinked library file is identical to the existing same-name original.
        // Even that is not a reason to relink it during a read-only comparison.
        await fs.writeFile(path.join(originals, "same.json"), raw);
        await fs.writeFile(path.join(originals, "same-hash.json"), raw);
        await fs.writeFile(path.join(originals, "new-hash.json"), JSON.stringify({ ...graph, revision: 2 }));
        await fs.writeFile(path.join(workflowsDir, broken), "{");
        const response = await call("/api/workflows/sync-check");
        assert.equal(response.status, 200);
        const { data, counts } = response.body as { data: Array<{ name: string; state: string; error?: string }>; counts: Record<string, number> };
        assert.deepEqual(Object.fromEntries(data.map(row => [row.name, row.state])), {
            [unlinked]: "no_source", [broken]: "workflow_error", [missing]: "missing", [noRoot]: "unavailable",
            [noDir]: "unavailable", [current]: "current", [changed]: "changed", [ignored]: "ignored",
        });
        assert.deepEqual(counts, { no_source: 1, workflow_error: 1, missing: 1, unavailable: 2, current: 1, changed: 1, ignored: 1 });
        assert.match(data.find(row => row.name === noRoot)!.error!, /根目录/);
        for (const [name, state] of [[missing, "missing"], [noRoot, "unavailable"], [changed, "changed"]]) {
            const { body } = await call(`/api/workflows/${encodeURIComponent(name)}`, "GET");
            assert.equal((body as { source: { syncState: string } }).source.syncState, state);
        }
        const apply = await call("/api/workflows/sync-apply", "POST", { names: [unlinked, broken] });
        const { results, synced } = apply.body as { results: { ok: boolean; error: string }[]; synced: number };
        assert.equal(synced, 0);
        assert.match(results[0].error, /关联记录/);
        assert.match(results[1].error, /读取失败/);
        assert.equal(await engine.workflows.getSourceLink(unlinked), null);
        assert.deepEqual((await engine.workflows.get(unlinked)).workflow, graph);
    } finally {
        engine.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});

test("库列表与同步对比排除根/自定义布局旁挂，并保留同样后缀的工作流", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "sync-layout-"));
    const workflowsDir = path.join(dataDir, "library");
    const engine = createEngine({ dirs: { dataDir, workflowsDir } });
    try {
        const graph = { "1": { class_type: "SaveImage", inputs: {} } };
        const custom = (await engine.workflows.upload("custom-graph.json", graph)).name;
        const sameSuffix = (await engine.workflows.upload("my.json.layout.json", graph)).name;
        await fs.writeFile(path.join(workflowsDir, "built-in.json"), JSON.stringify(graph));
        const layout = { "1": { x: 1, y: 2, w: 100, h: 100 } };
        await engine.workflows.saveLayout("built-in.json", layout);
        await engine.workflows.saveLayout(custom, {});
        assert.deepEqual((await engine.workflows.list()).map(row => row.name).sort(), ["built-in.json", custom, sameSuffix].sort());
        assert.deepEqual(await engine.workflows.getLayout("built-in.json"), layout);
    } finally {
        engine.close();
        await fs.rm(dataDir, { recursive: true, force: true });
    }
});
