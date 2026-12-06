import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowField } from "../contracts.js";
import { buildParams } from "./executor.js";

const FIELDS: WorkflowField[] = [
    { id: "mode", node: "189", input: "value", name: "生成模式", type: "dropdown", options: [0, 1, 2], default: 2 },
    { id: "lora_mode", node: "195", input: "value", name: "LoRA模式", type: "dropdown", options: [0, 1, 2], default: 1 },
    { id: "ratio", node: "19", input: "aspect_ratio", name: "画幅", type: "dropdown", options: ["1:1", "16:9"], default: "1:1" },
];

test("数字下拉选项：合法值保持原类型，不再回退第一项", () => {
    const params = buildParams(FIELDS, { lora_mode: 1 }, {});
    assert.equal((params["195"] as Record<string, unknown>).value, 1, "4 步 LoRA 不能被打成 0 而走 20 步分支");
});

test("非法下拉值回退到字段 default，而不是第一项", () => {
    const params = buildParams(FIELDS, { mode: "ref2va" }, {});
    assert.equal((params["189"] as Record<string, unknown>).value, 2, "H3 的 taskMode 字符串不应把工作流打到 t2v 模式");
});

test("字符串下拉选项保持字符串原值", () => {
    const params = buildParams(FIELDS, { ratio: "16:9" }, {});
    assert.equal((params["19"] as Record<string, unknown>).aspect_ratio, "16:9");
});
