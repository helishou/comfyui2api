import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "../server/engine.js";
import { createEngineServer } from "../server/http.js";
import { buildModelViews, capabilityOf } from "./registry.js";

test("能力从输出节点派生，不认工作流名", () => {
    assert.equal(capabilityOf([{ id: "9", classType: "SaveImage" }]), "image");
    assert.equal(capabilityOf([{ id: "9", classType: "VHS_VideoCombine" }]), "video");
    assert.equal(capabilityOf([{ id: "9", classType: "T8_IndexTTS25_SaveAudio" }]), "audio");
    assert.equal(capabilityOf([{ id: "9", classType: "ShowText" }]), "workflow");
    // 一个图里同时有图像和视频输出时，视频优先（用户要的是成片）
    assert.equal(capabilityOf([{ id: "9", classType: "SaveImage" }, { id: "10", classType: "SaveVideo" }]), "video");
});

test("模型注册表：工作流派生能力与输入槽，覆盖项生效，/v1/models 只列暴露的", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-models-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), authorization: "Bearer t", ...(init.headers ?? {}) } });

    try {
        // 图生图工作流：LoadImage → KSampler → SaveImage
        const uploaded = await call("/api/workflows", {
            method: "POST",
            body: JSON.stringify({
                name: "i2i.json",
                workflow: {
                    "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
                    "2": { class_type: "KSampler", inputs: { seed: 1, steps: 20, latent: ["1", 0] } },
                    "3": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["2", 0] } },
                },
            }),
        });
        const name = ((await uploaded.json()) as { name: string }).name; // 上传按约定落在 custom/
        await call(`/api/workflows/${name}/config`, {
            method: "PUT",
            body: JSON.stringify({
                title: "图生图",
                fields: [
                    { id: "image", node: "1", input: "image", name: "输入图", type: "image", required: true },
                    { id: "prompt", node: "2", input: "text", name: "提示词", type: "text", isPrompt: true },
                ],
            }),
        });

        const models = await buildModelViews(engine);
        const i2i = models.find((model) => model.name === name);
        assert.ok(i2i, "每个工作流都要有对应的默认模型（迁移后按名字仍能直接调）");
        assert.equal(i2i.origin, "workflow-seed");
        assert.equal(i2i.capability_resolved, "image", "输出是 SaveImage，能力应为 image");
        assert.equal(i2i.inputs.images, 1, "LoadImage 字段要算成图片输入槽");
        assert.equal(i2i.field_count, 2);
        assert.equal(i2i.exposed, true, "默认对外暴露");
        assert.deepEqual(i2i.routing_resolved, { text: name, single: name, multi: name }, "默认模型全场景指向同一张图，行为与迁移前一致");

        // 关掉暴露 → /v1/models 不再列它
        const hidden = await call(`/api/models/${encodeURIComponent(i2i.id)}`, { method: "PUT", body: JSON.stringify({ exposed: false, alias: "i2i-fast" }) });
        assert.equal((await hidden.json() as { alias: string }).alias, "i2i-fast");
        const listed = (await (await call("/v1/models")).json() as { data: Array<{ id: string }> }).data;
        assert.equal(listed.some((model) => model.id === name || model.id === "i2i-fast"), false, "关掉暴露后 /v1/models 不应再列它");

        // 多对一：再建一个模型绑同一张图，两个模型同时存在
        const twin = await call("/api/models", { method: "POST", body: JSON.stringify({ name: "i2i-preset", workflows: [name] }) });
        assert.equal(twin.status, 201);
        const after = await buildModelViews(engine);
        assert.equal(after.filter((model) => model.workflows.includes(name)).length, 2, "同一工作流可被多个模型绑定");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
