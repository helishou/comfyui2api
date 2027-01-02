import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { applyWorkflowFieldDefaults } from "./executor.js";
import { workflowInputValue } from "./field-value.js";

const apiGraph = {
    "809": { class_type: "KSamplerAdvanced", inputs: { start_at_step: 7, end_at_step: 10000, model: ["1", 0], cfg: 1 } },
    "1": { class_type: "LoadImage", inputs: { image: "jk美少女 (1).png" } },
};

test("workflowInputValue 读取 API 图里的字面量，跳过连线与非标量", () => {
    assert.equal(workflowInputValue(apiGraph, { node: "809", input: "start_at_step" }), 7);
    assert.equal(workflowInputValue(apiGraph, { node: "809", input: "model" }), undefined);
    assert.equal(workflowInputValue(apiGraph, { node: "809,810", input: "start_at_step" }), undefined);
    assert.equal(workflowInputValue(apiGraph, { node: "999", input: "start_at_step" }), undefined);
});

test("workflowInputValue 读取 ComfyUI UI 图的 widget 值（真实 Ray moss 工作流）", () => {
    const file = path.resolve(import.meta.dirname, "../../workflows/custom/Ray moss.json");
    const uiWorkflow = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const source = (uiWorkflow.nodes as Array<{id:number;widgets_values_named?: Record<string,unknown>}>).find(node => node.id === 809);
    assert.ok(source?.widgets_values_named && typeof source.widgets_values_named.start_at_step === "number");
    assert.equal(workflowInputValue(uiWorkflow, { node: "809", input: "start_at_step" }), source.widgets_values_named.start_at_step);
    assert.equal(workflowInputValue(uiWorkflow, { node: "809", input: "end_at_step" }), 10000);
    assert.equal(workflowInputValue(uiWorkflow, { node: "809", input: "steps" }), 8);
});

test("applyWorkflowFieldDefaults 默认留空时读取工作流值，显式值与媒体字段保持既有语义", () => {
    const fields = [
        { id: "f_start", node: "809", input: "start_at_step", name: "二采起始步", type: "number" as const, role: null, required: true },
        { id: "f_end", node: "809", input: "end_at_step", name: "二采结束步", type: "number" as const, role: null, default: "" },
        { id: "f_cfg", node: "809", input: "cfg", name: "CFG", type: "number" as const, role: null, default: 0 },
        { id: "f_img", node: "1", input: "image", name: "参考图", type: "image" as const, role: null },
    ];
    const merged = applyWorkflowFieldDefaults(fields, { f_start: 3 }, apiGraph);
    assert.equal(merged.f_start, 3, "运行页签显式值优先");
    assert.equal(merged.f_end, 10000, "默认被清空时仍读取工作流里的值");
    assert.equal(merged.f_cfg, 0, "显式 0 不被工作流值覆盖");
    assert.equal(merged.f_img, undefined, "媒体字段不得把工作流裸文件名当成默认图");
});
