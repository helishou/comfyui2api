import assert from "node:assert/strict";
import test from "node:test";

import { applyWorkflowDuration } from "./duration.js";

const WORKFLOW = {
    "10": { class_type: "PrimitiveFloat", inputs: { value: 4 } },
    "11": { class_type: "VHS_LoadVideo", inputs: { video: "x.mp4" } },
};
const FIELDS = [
    { id: "seconds", node: "10", input: "value" },
    { id: "prompt", node: "20", input: "text" },
];

test("时长注入：帧语义按 17n+5 @24fps 换算，并摘掉手填时长字段", () => {
    const result = applyWorkflowDuration(WORKFLOW, FIELDS, { nodeId: "11", input: "length", unit: "frames" }, { seconds: 6.5 });
    assert.equal(result.injected, true);
    // 6.5s → 156 帧 → 吸附到 158（17*9+5）
    assert.equal((result.workflow["11"] as { inputs: Record<string, unknown> }).inputs.length, 158);
    assert.deepEqual(result.fields.map((field) => field.id), ["seconds", "prompt"], "目标节点 11 没有对应字段时字段表不变");
    assert.equal((WORKFLOW["11"] as { inputs: Record<string, unknown> }).inputs.length, undefined, "不得改动原图");
});

test("时长注入：秒语义保留三位小数，不把 6.5 抹成 7", () => {
    const fields = [{ id: "duration", node: "10", input: "value" }];
    const result = applyWorkflowDuration(WORKFLOW, fields, { nodeId: "10", input: "value", unit: "seconds" }, { duration: 6.5 });
    assert.equal(result.injected, true);
    assert.equal((result.workflow["10"] as { inputs: Record<string, unknown> }).inputs.value, 6.5);
    assert.deepEqual(result.fields, [], "目标字段已直接写图，本次运行不再参与 buildParams");
});

test("时长注入：未声明目标 / 没有秒数 / 目标节点不存在都保持原图", () => {
    assert.equal(applyWorkflowDuration(WORKFLOW, FIELDS, null, { seconds: 6 }).injected, false);
    assert.equal(applyWorkflowDuration(WORKFLOW, FIELDS, { nodeId: "10", input: "value", unit: "seconds" }, {}).injected, false);
    const missing = applyWorkflowDuration(WORKFLOW, FIELDS, { nodeId: "404", input: "value", unit: "seconds" }, { seconds: 6 });
    assert.equal(missing.injected, false);
    assert.equal(missing.workflow, WORKFLOW, "未注入时原样返回同一份引用");
});

test("时长注入：坏配置退化成未配置，不阻断生成", () => {
    for (const bad of [{}, { nodeId: "", input: "value", unit: "seconds" }, { nodeId: "10", input: "value", unit: "minutes" }]) {
        assert.equal(applyWorkflowDuration(WORKFLOW, FIELDS, bad, { seconds: 6 }).injected, false);
    }
});
