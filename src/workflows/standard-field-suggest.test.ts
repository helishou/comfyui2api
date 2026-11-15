import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowField } from "../contracts.js";
import { fieldIdFor, suggestStandardFields, type ApiGraph } from "./standard-field-suggest.js";

/**
 * 补齐标准字段：从图里找「本来能改但没露出来」的输入。
 * 关键判断：正负面靠 KSampler 连线区分，尺寸优先取生成侧 latent，已有字段不重复加。
 */

const GRAPH: ApiGraph = {
    "5": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["11", 0] } },
    "7": { class_type: "EmptySD3LatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
    "11": { class_type: "VAEDecode", inputs: { samples: ["14", 0], vae: ["9", 0] } },
    "14": { class_type: "KSampler", inputs: { seed: 42, steps: 20, cfg: 7, sampler_name: "euler", positive: ["22", 0], negative: ["23", 0] } },
    "22": { class_type: "Krea2EditGroundedEncode", inputs: { prompt: "一只猫", clip: ["21", 0], image: ["20", 0] } },
    "23": { class_type: "CLIPTextEncode", inputs: { text: "模糊", clip: ["21", 0] } },
    "18": { class_type: "ImageResizeKJv2", inputs: { width: 512, height: 512, upscale_method: "nearest" } },
};

test("提示词按采样器 positive 连线选中，负面提示词走 negative", () => {
    const suggestions = suggestStandardFields(GRAPH, []);
    const prompt = suggestions.find((item) => item.role === "prompt");
    const negative = suggestions.find((item) => item.role === "negative_prompt");
    assert.equal(prompt?.node, "22");
    assert.equal(prompt?.input, "prompt");
    assert.equal(negative?.node, "23");
    assert.equal(negative?.input, "text");
});

test("尺寸优先取出图 latent，不是后处理 resize", () => {
    const suggestions = suggestStandardFields(GRAPH, []);
    const width = suggestions.find((item) => item.role === "width");
    const height = suggestions.find((item) => item.role === "height");
    assert.equal(width?.node, "7");
    assert.equal(height?.node, "7");
    assert.match(width?.reason ?? "", /出图尺寸/);
});

test("采样参数：seed / steps / cfg 从 KSampler 补", () => {
    const suggestions = suggestStandardFields(GRAPH, []);
    assert.deepEqual(suggestions.filter((item) => ["seed", "steps", "cfg"].includes(item.role)).map((item) => `${item.role}:${item.input}`).sort(), ["cfg:cfg", "seed:seed", "steps:steps"]);
});

test("已有字段不重复加；已绑过该角色也不再补", () => {
    const fields: WorkflowField[] = [
        { id: "f_img", node: "17", input: "image", name: "Image", type: "image" } as WorkflowField,
        { id: "f_w", node: "7", input: "width", name: "宽", type: "number", role: "width" } as WorkflowField,
    ];
    const suggestions = suggestStandardFields(GRAPH, fields);
    assert.ok(!suggestions.some((item) => item.node === "7" && item.input === "width"), "已经有这个输入了");
    // 宽已绑就不再补宽，但高是另一个输入、仍然要补（少一半尺寸照样没法映射 size）
    assert.equal(suggestions.find((item) => item.role === "height")?.node, "7");
    assert.ok(suggestions.some((item) => item.role === "prompt"));
});

test("字面量才补：连线输入不生成字段", () => {
    const linked: ApiGraph = {
        "1": { class_type: "KSampler", inputs: { seed: 1, steps: 20, cfg: 7, positive: ["2", 0], negative: ["3", 0] } },
        "2": { class_type: "CLIPTextEncode", inputs: { text: ["4", 0] } },
        "4": { class_type: "PrimitiveString", inputs: { value: "真的文本" } },
    };
    const suggestions = suggestStandardFields(linked, []);
    const prompt = suggestions.find((item) => item.role === "prompt");
    assert.equal(prompt?.node, "4", "text 是连线就退到真正的字面量节点");
    assert.equal(prompt?.input, "value");
});

test("字段 id 稳定且不撞车", () => {
    const fields: WorkflowField[] = [{ id: "std_prompt", node: "1", input: "text", name: "提示词", type: "text" } as WorkflowField];
    assert.equal(fieldIdFor("width", fields), "std_width");
    assert.equal(fieldIdFor("prompt", fields), "std_prompt_2");
});
