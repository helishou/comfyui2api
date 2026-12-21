import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { createModel, resolveModel, ROUTE_UNSUPPORTED } from "../models/registry.js";

test("model editor list and detail use the same image-count contract; disabled routes persist without losing inferred output", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "engine-scene-options-"));
    const workflowsDir = path.join(root, "flows");
    const engine = createEngine({ dirs: { dataDir: root, workflowsDir, mediaDir: path.join(root, "media") } });
    const server = createEngineServer(engine);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
        const { name } = await engine.workflows.upload("misleading-txt2img.json", {
            a: { class_type: "LoadImage", inputs: { image: "image.png" } },
            b: { class_type: "LoadImage", inputs: { image: "image.png" } },
            unused: { class_type: "LoadImage", inputs: { image: "unused.png" } },
            enc: { class_type: "TextEncodeQwenImage21", inputs: { "images.0": ["a", 0], "images.1": ["b", 0] } },
            out: { class_type: "SaveVideo", inputs: { images: ["enc", 0] } },
        });
        await engine.workflows.saveConfig(name, { title: "看名字不能判断", backend: "", operation: "", description: "",
            fields: ["a", "b", "unused"].map(node => ({ id: node, name: node, node, input: "image", type: "image", required: node === "b" })) });
        const summary = async (query: string) => (await (await fetch(base + "/api/workflows" + query)).json()).data as
            Array<{ name: string; imageInputCounts?: number[]; capability?: string }>;
        const ordinary = await summary("");
        assert.equal(Object.hasOwn(ordinary.find(wf => wf.name === name)!, "imageInputCounts"), false);
        const detail = await (await fetch(base + "/api/workflows/" + encodeURIComponent(name))).json();
        assert.deepEqual(detail.imageInputCounts, [2]); // no phantom third slot; required second blocks 0/1
        const row = (await summary("?imageInputCounts=1")).find(wf => wf.name === name)!;
        assert.deepEqual(row.imageInputCounts, detail.imageInputCounts);
        assert.equal(row.capability, "video");
        const m = createModel(engine, { name: "fixture", workflows: [name] });
        const request = await fetch(base + "/api/models/" + encodeURIComponent(m.id), { method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ routing: { text: ROUTE_UNSUPPORTED, single: ROUTE_UNSUPPORTED, multi: name } }) });
        assert.equal(request.status, 200);
        const saved = await request.json();
        assert.equal(saved.routing_resolved.text, ROUTE_UNSUPPORTED);
        assert.equal(saved.capability_resolved, "video", "clearing text is not changing model capability");
        assert.deepEqual(resolveModel(engine, m.name, 0), { ok: false, reason: "unsupported", scenario: "text" });
        const fallback = resolveModel(engine, m.name, 1);
        assert.ok(fallback.ok && fallback.scenario === "multi" && fallback.workflow === name, "existing single-to-multi fallback remains");
        // A broken source must not fabricate zero-image support or make the entire list fail.
        writeFileSync(path.join(workflowsDir, "broken.json"), "{");
        const rows = await summary("?imageInputCounts=1");
        assert.equal(rows.find(w => w.name === "broken.json")?.imageInputCounts, undefined);
        assert.deepEqual(rows.find(w => w.name === name)?.imageInputCounts, [2]);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        rmSync(root, { recursive: true, force: true });
    }
});
