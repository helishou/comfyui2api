import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "../server/engine.js";
import { createEngineServer } from "../server/http.js";
import { listTelaPresets, saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";
import { buildModelViews, capabilityOf, createModel, findRegisteredModel, listModelEntries, syncModels, workflowCapability } from "./registry.js";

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
        assert.equal(Object.hasOwn(await hidden.json() as object, "alias"), false);
        assert.equal(findRegisteredModel(engine.settings,"i2i-fast"),undefined);
        const listed = (await (await call("/v1/models")).json() as { data: Array<{ id: string }> }).data;
        assert.equal(listed.some((model) => model.id === name || model.id === "i2i-fast"), false, "关掉暴露后 /v1/models 不应再列它");

        // 多对一：再建一个模型绑同一张图，两个模型同时存在
        const twin = await call("/api/models", { method: "POST", body: JSON.stringify({ name: "i2i-preset", workflows: [name] }) });
        assert.equal(twin.status, 201);
        // Existing settings may contain historical public IDs. They are callable
        // but not shown or editable; renamed model name is the public ID.
        const rows=engine.settings.get("models.registry") as Array<Record<string,unknown>>;
        engine.settings.set("models.registry",rows.map(row=>row.name==="i2i-preset"?{...row,alias:"old-public-id"}:row));
        const listedCanonical=(await (await call("/v1/models")).json() as {data:Array<{id:string}>}).data;
        assert.ok(listedCanonical.some(row=>row.id==="i2i-preset"));
        assert.ok(!listedCanonical.some(row=>row.id==="old-public-id"));
        assert.equal((await call("/v1/models/old-public-id")).status,200);
        const control=(await (await call("/api/models")).json() as {data:Array<Record<string,unknown>>}).data;
        const legacy=control.find(row=>row.name==="i2i-preset")!;
        assert.equal(Object.hasOwn(legacy,"alias"),false);
        const edited=await call("/api/models/"+legacy.id,{method:"PUT",body:JSON.stringify({description:"edited",alias:"new-alias"})});
        assert.equal(edited.status,200);
        assert.equal(Object.hasOwn(await edited.json() as object,"alias"),false);
        assert.equal(findRegisteredModel(engine.settings,"old-public-id")?.id,legacy.id);
        assert.equal(findRegisteredModel(engine.settings,"new-alias"),undefined);
        assert.equal((await call("/api/models",{method:"POST",body:JSON.stringify({name:"old-public-id",workflows:[name]})})).status,400);
        const after = await buildModelViews(engine);
        assert.equal(after.filter((model) => model.workflows.includes(name)).length, 2, "同一工作流可被多个模型绑定");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("画布同步：整表覆盖、清理播种模型、__unsupported__ 路由原样保留，且同步后不再自动播种", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-model-sync-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    try {
        const upload = async (name: string, workflow: Record<string, unknown>) => engine.workflows.upload(name, workflow);
        const graph = (output: string) => ({
            "1": { class_type: "PrimitiveString", inputs: { value: "x" } },
            "9": { class_type: output, inputs: { filename_prefix: "o", images: ["1", 0] } },
        });
        await upload("t2i.json", graph("SaveImage"));
        await upload("i2v.json", graph("SaveVideo"));
        await upload("unused.json", graph("SaveImage"));

        // 首次：按工作流播种（引擎还自带若干内置工作流，数量以工作流库为准）
        const seeded = await buildModelViews(engine);
        const libraryCount = (await engine.workflows.list()).length;
        assert.equal(seeded.length, libraryCount, "首次启动时每条工作流各播种一个模型");
        assert.ok(seeded.some((model) => model.name === "custom/t2i.json"), "上传的工作流也要有默认模型");

        // 画布表只有一条，带单图不支持
        const result = await syncModels(engine, {
            channel: "local-comfyui",
            models: [
                {
                    name: "krea2",
                    capability: "image",
                    workflows: ["custom/t2i.json", "custom/i2v.json"],
                    workflowRouting: { text: "custom/t2i.json", single: "__unsupported__", multi: "custom/i2v.json" },
                    workflowParams: { text: { seed: 7 } },
                },
            ],
        });
        assert.deepEqual(result.created, ["krea2"]);
        assert.equal(result.removed.length, libraryCount, "画布里没有的播种模型要被清掉");

        const after = await buildModelViews(engine);
        assert.deepEqual(after.map((model) => model.name), ["krea2"], "同步后不能又被自动播种补回来");
        assert.equal(after[0].routing_resolved.single, "__unsupported__", "不支持场景的哨兵要原样保留");
        assert.equal(after[0].params?.text?.seed, 7);
        assert.equal(after[0].origin, "canvas-sync");

        // 再同步一次：内容没变应全部 unchanged，且不重复创建
        const again = await syncModels(engine, {
            channel: "local-comfyui",
            models: [
                {
                    name: "krea2",
                    capability: "image",
                    workflows: ["custom/t2i.json", "custom/i2v.json"],
                    workflowRouting: { text: "custom/t2i.json", single: "__unsupported__", multi: "custom/i2v.json" },
                    workflowParams: { text: { seed: 7 } },
                },
            ],
        });
        assert.deepEqual(again.unchanged, ["krea2"], "幂等：第二次同步不应产生变更");
        assert.equal((await buildModelViews(engine)).length, 1);
    } finally {
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("全能模型：omni 配置随模型持久化读回", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-omni-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    const created = createModel(engine, {
        name: "全能模型测试",
        workflows: ["a.json", "b.json"],
        routing: { text: "a.json", single: "a.json", multi: "a.json" },
        origin: "omni",
        omni: {
            enabled: true,
            model: "opencode-go::deepseek-v4.1-flash",
            indexPrompt: "按触发词选择",
            candidates: [
                { workflow: "a.json", triggers: ["扩图"], enabled: true },
                { workflow: "b.json", triggers: ["四视图"], enabled: false },
            ],
            defaultByScenario: { text: "a.json", single: "b.json" },
            testCases: [
                { id: "case-1", prompt: "把图补边扩宽", scenario: "single", expected: "a.json" },
                { id: "case-2", prompt: "生成角色四视图", scenario: "text", expected: "b.json" },
            ],
        },
    });
    const entry = listModelEntries(engine).find((item) => item.id === created.id);
    assert.ok(entry, "新模型要能读回");
    assert.equal(entry.origin, "omni");
    assert.equal(entry.omni?.enabled, true);
    assert.equal(entry.omni?.candidates.length, 2);
    assert.deepEqual(entry.omni?.candidates[0].triggers, ["扩图"]);
    assert.equal(entry.omni?.defaultByScenario?.single, "b.json");
    assert.deepEqual(entry.omni?.testCases, [
        { id: "case-1", prompt: "把图补边扩宽", scenario: "single", expected: "a.json" },
        { id: "case-2", prompt: "生成角色四视图", scenario: "text", expected: "b.json" },
    ]);
});


test("workflowCapability：从工作流输出节点判出图片/视频/音频", () => {
    const imageGraph = { "1": { class_type: "SaveImage", inputs: { images: ["2", 0] } }, "2": { class_type: "KSampler", inputs: {} } };
    const videoGraph = { "9": { class_type: "VHS_VideoCombine", inputs: {} } };
    const audioGraph = { "7": { class_type: "SaveAudio", inputs: {} } };
    assert.equal(workflowCapability(imageGraph), "image");
    assert.equal(workflowCapability({ ...imageGraph, detached: { class_type: "VHS_LoadVideo", inputs: {} } }), "image");
    assert.equal(workflowCapability(videoGraph), "video");
    assert.equal(workflowCapability(audioGraph), "audio");
});

test("绑定 Tela 预设的模型不报缺失、默认暴露且能力为 video；同步也能保留", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-tela-model-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    try {
        const sourceWorkflow = "custom/H3全功能Fusion4步.json";
        const preset = saveTelaPreset(engine.settings, {
            id: telaPresetId(sourceWorkflow), title: "海螺H3 全功能·Fusion 4步加速 · Ns",
            sourceWorkflow, defaults: { seconds: 15 }, checkpoint: "南风H3.safetensors",
        }, listTelaPresets(engine.settings));
        createModel(engine, { name: "NS视频专用", capability: "video", workflows: [preset.id] });
        createModel(engine, { name: "Tela默认能力", workflows: [preset.id] });

        const views = await buildModelViews(engine);
        for (const name of ["NS视频专用", "Tela默认能力"]) {
            const view = views.find((model) => model.name === name);
            assert.ok(view);
            assert.deepEqual(view.missing, [], `${name} 绑定的 Tela 预设真实存在，不应报缺失`);
            assert.equal(view.exposed, true, `${name} 不应被误判成无可用工作流而强制隐藏`);
            assert.equal(view.capability_resolved, "video");
        }

        const sync = await syncModels(engine, { models: [{ name: "画布Tela模型", workflows: [preset.id], capability: "video" }] });
        assert.deepEqual(sync.missingWorkflows, []);
        assert.deepEqual(sync.created, ["画布Tela模型"]);
        const synced = (await buildModelViews(engine)).find((model) => model.name === "画布Tela模型");
        assert.deepEqual(synced?.workflows, [preset.id]);
        assert.deepEqual(synced?.missing, []);
    } finally {
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
