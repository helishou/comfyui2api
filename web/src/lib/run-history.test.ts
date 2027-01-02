import assert from "node:assert/strict";
import test from "node:test";
import { runTitle, type TelaPresetName } from "./run-history";

const presetId = "tela-h3-preset-f459dfee6de546d0d6344481";
const presets = new Map<string, TelaPresetName>([
    [presetId, { title: "海螺H3 全功能·Fusion 4步加速 · Ns · Tela", sourceWorkflow: "custom/H3全功能Fusion4步.json" }],
]);

test("带执行路线的 Tela 预设任务显示可读标题和真实 checkpoint 名", () => {
    const title = runTitle({
        model: presetId, workflow: presetId, kind: "tela:video",
        executionRoute: {
            version: 1, engine: "tela", match: "direct", scenario: "multi", requestedScenario: "multi", referenceCount: 4,
            requestedModel: presetId, workflowId: presetId,
            workflowTitle: "海螺H3 全功能·Fusion 4步加速 · Ns",
            nativeModel: "南风H3.safetensors", observedModel: "南风H3.safetensors",
        },
    }, presets);
    assert.equal(title.name, "海螺H3 全功能·Fusion 4步加速 · Ns");
    assert.equal(title.model, "南风H3.safetensors");
    assert.equal(title.source, undefined);
    assert.equal(title.raw, presetId);
});

test("执行路线缺少工作流标题时回落预设映射，非预设模型保留原名", () => {
    const fromPreset = runTitle({
        model: presetId, workflow: presetId, kind: "tela:video",
        executionRoute: {
            version: 1, engine: "tela", match: "direct", scenario: "multi", requestedScenario: "multi", referenceCount: 0,
            requestedModel: presetId, workflowId: presetId,
        },
    }, presets);
    assert.equal(fromPreset.name, "海螺H3 全功能·Fusion 4步加速 · Ns");

    const plain = runTitle({
        model: "muse-image-2.0", workflow: "muse-image-2.0", kind: "muse:image",
        executionRoute: {
            version: 1, engine: "comfyui", match: "direct", scenario: "text", requestedScenario: "text", referenceCount: 0,
            requestedModel: "muse-image-2.0", workflowId: "muse-image-2.0",
        },
    }, presets);
    assert.equal(plain.name, "muse-image-2.0");
});

test("无执行路线的历史 Tela 任务仍从预设映射解析可读标题", () => {
    const title = runTitle({ model: presetId, workflow: presetId, kind: "tela:video" }, presets);
    assert.equal(title.name, "海螺H3 全功能·Fusion 4步加速 · Ns");
    assert.equal(title.model, undefined);
});

test("lifecycle distinguishes waits, archive failure and cancellation", async () => {
    const {observedRunStatus}=await import("./run-history");
    assert.equal(observedRunStatus({status:"queued",kind:"workflow",error:null,lifecyclePhase:"waiting_resource"}).label,"等待资源");
    assert.equal(observedRunStatus({status:"queued",kind:"workflow",error:null,lifecyclePhase:"startup_protection"}).label,"等待启动保护期");
    assert.equal(observedRunStatus({status:"failed",kind:"tela:video",error:"download failed",lifecyclePhase:"archive_failed"}).label,"归档待恢复");
    assert.equal(observedRunStatus({status:"cancelled",kind:"workflow",error:null,lifecyclePhase:"reconciling"}).label,"已取消");
    assert.equal(observedRunStatus({status:"running",kind:"workflow",error:null,lifecyclePhase:"executing",workflowPhase:"sampling"}).label,"采样中");
});
