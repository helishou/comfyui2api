import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

test("hidden ComfyUI H3 workflow cannot be queried or executed by workflow filename", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hidden-h3-direct-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
    const server = createEngineServer(engine);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const name = "custom/H3 展开流.json";
    await engine.workflows.upload(name, { "1": { class_type: "CLIPTextEncode", inputs: { text: "" } } });
    engine.settings.set("models.registry", [{ id: "seed:hidden-h3", name, origin: "workflow-seed",
        exposed: false, capability: "video", routing: { text: name, single: name, multi: name }, workflows: [name] }]);
    engine.settings.set("models.seededAt", "2027-01-01T00:00:00.000Z");

    const post = (pathname: string, model: string) => fetch(base + pathname, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, prompt: "x", dry_run: true }),
    });
    const expectMissing = async (response: Response, label: string) => {
        assert.equal(response.status, 404, label);
        const body = await response.json() as { error?: { code?: string } };
        assert.equal(body.error?.code, "model_not_found", label);
    };

    const publicModels = await (await fetch(base + "/v1/models")).json() as { data: Array<{ id: string }> };
    assert.equal(publicModels.data.some(row => row.id === name), false, "hidden workflow is not in the public catalog");
    await expectMissing(await fetch(base + "/v1/models/" + encodeURIComponent(name)), "model detail by filename");
    await expectMissing(await fetch(base + "/v1/models/" + encodeURIComponent("H3 展开流")), "model detail by title");
    await expectMissing(await post("/v1/videos", name), "video dry_run by workflow filename");
    await expectMissing(await post("/v1/videos", "H3 展开流"), "video dry_run by workflow title");
    await expectMissing(await post("/v1/images/generations", name), "image dry_run by workflow filename");
});
