import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowField } from "../contracts.js";
import { isLoraStrengthField, normalizeLoraStrength, stripLoraTriggers } from "./lora-fields.js";
import { buildParams } from "./executor.js";

/**
 * LoRA 语义：显示名就是触发词的 strength_model 字段。
 * 两条约束：提示词里不能残留触发词；强度只允许 0~1（跑飞的回退 0.8）。
 */
const FIELDS: WorkflowField[] = [
    { id: "f_lora", node: "821", input: "strength_model", name: "失眠熊", type: "slider", default: 0 },
    { id: "f_grain", node: "211", input: "strength_model", name: "grainscape（数值越大颗粒越粗）", type: "slider", default: 0.7 },
    { id: "f_mj", node: "807", input: "strength_model", name: "MJ lora", type: "slider", default: 0.8 },
    { id: "prompt", node: "817", input: "text", name: "提示词", type: "text", isPrompt: true },
    { id: "f_biaozhun", node: "235", input: "steps", name: "步数", type: "number", min: 1, max: 60 },
];

test("LoRA 字段识别：strength_model / 名字带 lora 都算，普通数值字段不算", () => {
    assert.equal(isLoraStrengthField(FIELDS[0]), true);
    assert.equal(isLoraStrengthField(FIELDS[3]), false);
    assert.equal(isLoraStrengthField(FIELDS[4]), false);
});

test("强度收敛：7 回退 0.8，0.7 原样保留，0（关闭）保留", () => {
    const field = FIELDS[0];
    assert.equal(normalizeLoraStrength(field, 7), 0.8);
    assert.equal(normalizeLoraStrength(field, -3), 0.8);
    assert.equal(normalizeLoraStrength(field, 0.7), 0.7);
    assert.equal(normalizeLoraStrength(field, 0), 0);
    assert.equal(normalizeLoraStrength(field, 1), 1);
    assert.equal(normalizeLoraStrength(field, "0.65"), 0.65);
    assert.equal(normalizeLoraStrength(field, "abc"), null);
});

test("强度收敛遵循字段自己的 min/max", () => {
    const wide: WorkflowField = { id: "f", node: "1", input: "strength_model", name: "x", type: "slider", min: 0, max: 2 };
    assert.equal(normalizeLoraStrength(wide, 1.6), 1.6, "字段明确允许到 2 就照办");
    assert.equal(normalizeLoraStrength(wide, 5), 0.8);
});

test("触发词从提示词里摘掉，并清理多余标点", () => {
    const out = stripLoraTriggers("失眠熊，一个女孩站在雪地里，侧逆光，胶片颗粒", FIELDS);
    assert.deepEqual(out.removed, ["失眠熊"]);
    assert.equal(out.prompt.includes("失眠熊"), false);
    assert.equal(out.prompt, "一个女孩站在雪地里，侧逆光，胶片颗粒");
});

test("触发词的 .safetensors 写法也认；中英混排不误伤", () => {
    const ext = stripLoraTriggers("失眠熊.safetensors，一个女孩站在雪地里", FIELDS);
    assert.equal(ext.prompt.includes("失眠熊"), false);
    assert.match(ext.prompt, /一个女孩站在雪地里/);

    const mixed = stripLoraTriggers("用 MJ lora 画一张胶片感肖像", FIELDS);
    assert.deepEqual(mixed.removed, ["MJ lora"]);
    assert.equal(mixed.prompt, "用画一张胶片感肖像");
});

test("没提到触发词时提示词原样返回", () => {
    const plain = "一个女孩站在雪地里，侧逆光";
    const out = stripLoraTriggers(plain, FIELDS);
    assert.deepEqual(out.removed, []);
    assert.equal(out.prompt, plain);
});

test("只提到触发词时会保留原提示词，不产出空串", () => {
    const out = stripLoraTriggers("失眠熊", FIELDS);
    assert.equal(out.prompt, "失眠熊", "整句都是触发词时不要清空提示词");
});

test("落到图里之前：LoRA 强度收进 0~1，slider 的小数不被取整", () => {
    const params = buildParams(FIELDS, {
        f_lora: 7,          // LLM/手填跑飞
        f_grain: 0.7,       // slider 小数
        f_mj: 1,            // 正常顶格
        prompt: "一个女孩站在雪地里",
    }, { "821": { class_type: "LoraLoaderModelOnly", inputs: {} } });

    assert.equal((params["821"] as Record<string, unknown>).strength_model, 0.8, "7 要收敛成 0.8");
    assert.equal((params["211"] as Record<string, unknown>).strength_model, 0.7, "slider 小数不能被 Math.round 抹成 1");
    assert.equal((params["807"] as Record<string, unknown>).strength_model, 1);
    assert.equal((params["817"] as Record<string, unknown>).text, "一个女孩站在雪地里");
});
