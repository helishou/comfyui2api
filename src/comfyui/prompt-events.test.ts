import assert from "node:assert/strict";
import test from "node:test";

import { describeWorkflowNodes } from "./prompt-events.js";

test("工作流节点信息只提取类型、标题与模型文件", () => {
    const nodes = describeWorkflowNodes({
        "1": { class_type: "CheckpointLoaderSimple", _meta: { title: "加载模型" }, inputs: { ckpt_name: "h3.safetensors" } },
        "2": { class_type: "KSampler", inputs: { steps: 20, seed: 1, sampler_name: "euler" } },
        "3": { class_type: "LoraLoader", inputs: { lora_name: "style.ckpt", strength_model: 0.8 } },
        "4": { class_type: "SaveImage", inputs: { filename_prefix: "out" } },
        "5": { class_type: "KSampler" },
    });
    assert.deepEqual(nodes["1"], { type: "CheckpointLoaderSimple", title: "加载模型", models: ["h3.safetensors"] });
    assert.deepEqual(nodes["2"], { type: "KSampler" });
    assert.deepEqual(nodes["3"], { type: "LoraLoader", models: ["style.ckpt"] });
    assert.deepEqual(nodes["4"], { type: "SaveImage" });
    assert.deepEqual(nodes["5"], { type: "KSampler" });
});

test("畸形工作流不产生节点信息", () => {
    assert.deepEqual(describeWorkflowNodes(undefined), {});
    assert.deepEqual(describeWorkflowNodes(null), {});
    assert.deepEqual(describeWorkflowNodes([1, 2]), {});
    assert.deepEqual(describeWorkflowNodes({ "1": "not-a-node" }), {});
});
