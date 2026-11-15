import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import { customParamValues, fieldValuesForDetailed, resolveFieldSelector, standardAliasMap } from "./openai-mapping.js";

/**
 * 自定义参数怎么穿过 OpenAI 协议：三条通道 + 标准别名。
 * 纪律：只写**已存在的字段**，命中不了进 ignored；不猜节点、不乱塞。
 */

const FIELDS: WorkflowField[] = [
    { id: "prompt", node: "5", input: "输入提示词", name: "输入提示词", type: "text", isPrompt: true } as WorkflowField,
    { id: "f_seed", node: "235", input: "seed", name: "Seed", type: "number" } as WorkflowField,
    { id: "f_steps", node: "235", input: "steps", name: "MOSS Steps", type: "number" } as WorkflowField,
    { id: "f_w", node: "11", input: "width", name: "宽", type: "number" } as WorkflowField,
    { id: "f_h", node: "11", input: "height", name: "高", type: "number" } as WorkflowField,
    { id: "f_lora_a", node: "24", input: "strength_model", name: "光线", type: "slider" } as WorkflowField,
    { id: "f_lora_b", node: "23", input: "strength_model", name: "光线", type: "slider" } as WorkflowField,
    { id: "f_accel", node: "27", input: "value", name: "加速", type: "boolean" } as WorkflowField,
];

const CONFIG = { fields: FIELDS } as WorkflowConfig;

test("寻址：node.input > 字段 id > 显示名 > 图里的 input 键", () => {
    assert.deepEqual(resolveFieldSelector(FIELDS, "235.seed").map((f) => f.id), ["f_seed"]);
    assert.deepEqual(resolveFieldSelector(FIELDS, "f_steps").map((f) => f.id), ["f_steps"]);
    assert.deepEqual(resolveFieldSelector(FIELDS, "MOSS Steps").map((f) => f.id), ["f_steps"]);
    assert.deepEqual(resolveFieldSelector(FIELDS, "seed").map((f) => f.id), ["f_seed"]);
    assert.deepEqual(resolveFieldSelector(FIELDS, "没有这个").length, 0);
});

test("同名 input 命中多个节点时全改（strength_model 常见）", () => {
    assert.deepEqual(resolveFieldSelector(FIELDS, "strength_model").map((f) => f.id).sort(), ["f_lora_a", "f_lora_b"]);
    assert.deepEqual(resolveFieldSelector(FIELDS, "24.strength_model").map((f) => f.id), ["f_lora_a"], "节点级精确到一条");
});

test("三通道优先级：overrides > params > fields > 未知顶层键", () => {
    const { values, report } = customParamValues(FIELDS, {
        overrides: { "235.seed": 111 },
        params: { Seed: 222 },
        fields: { f_steps: 30 },
        加速: true,
    });
    assert.equal(values.f_seed, 111, "overrides 赢");
    assert.equal(values.f_steps, 30);
    assert.equal(values.f_accel, true, "未知顶层键（extra_body 形态）也能进");
    // params.Seed 被 overrides 抢先，不算生效（同一字段只认第一个通道）
    assert.deepEqual(report.used.map((item) => item.via), ["overrides", "fields", "body"]);
});

test("类型按字段 coercion：数字字段吃字符串、布尔字段吃 0/1", () => {
    const { values } = customParamValues(FIELDS, { params: { "MOSS Steps": "44", 加速: 0 } });
    assert.equal(values.f_steps, 44);
    assert.equal(values.f_accel, false);
});

test("命中不了的键进 ignored，不当错误也不瞎塞", () => {
    const { values, report } = customParamValues(FIELDS, { params: { 不存在的参数: 1 }, quality: "hd" });
    assert.deepEqual(values, {});
    assert.deepEqual(report.ignored, ["params.不存在的参数"]);
});

test("标准别名：prompt / size → 宽高 / seed / steps；被自定义参数覆盖时让位", () => {
    const plain = fieldValuesForDetailed(CONFIG, { prompt: "一只猫", size: "1024x768", seed: 7, steps: "20" });
    assert.equal(plain.values.prompt, "一只猫");
    assert.equal(plain.values.f_w, 1024);
    assert.equal(plain.values.f_h, 768);
    assert.equal(plain.values.f_seed, 7);
    assert.equal(plain.values.f_steps, 20);

    const explicit = fieldValuesForDetailed(CONFIG, { prompt: "猫", size: "1024x768", params: { 宽: 512 } });
    assert.equal(explicit.values.f_w, 512, "params 里的显式宽高应压过 size");
    assert.equal(explicit.values.f_h, 768);

    const aliases = standardAliasMap(FIELDS);
    assert.deepEqual(aliases, { prompt: "prompt", width: "f_w", height: "f_h", seed: "f_seed", steps: "f_steps", duration: null });
});
