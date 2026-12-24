import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import { fieldValuesForDetailed } from "./openai-mapping.js";

/** 字段派生公式端到端：标准参数 → derive → 字段值，覆盖 role 直映，显式 overrides 最优先。 */
const FIELDS: WorkflowField[] = [
    { id: "f_frames", node: "131", input: "value", name: "帧数", type: "number", role: "frames", derive: { from: ["duration", "fps"], expr: "round(duration*fps)" } } as WorkflowField,
    { id: "f_w", node: "11", input: "width", name: "宽", type: "number", role: "width", derive: { from: ["size"], expr: "size.width" } } as WorkflowField,
    { id: "f_h", node: "11", input: "height", name: "高", type: "number", role: "height", derive: { from: ["size"], expr: "size.height" } } as WorkflowField,
    { id: "f_mp", node: "11", input: "megapixels", name: "百万像素", type: "number", derive: { from: ["size"], expr: "round(size.width*size.height/104857.6)/10" } } as WorkflowField,
    { id: "f_prompt", node: "5", input: "text", name: "提示词", type: "text", isPrompt: true } as WorkflowField,
];
const CONFIG = { fields: FIELDS } as WorkflowConfig;

test("derive: 秒数×帧率 覆盖 role 直映，帧数字段由公式算出", () => {
    const { values, report } = fieldValuesForDetailed(CONFIG, { seconds: 5, fps: 24, frames: 999, prompt: "猫" });
    assert.equal(values.f_frames, 120, "derive 覆盖 request.frames=999");
    assert.equal(values.f_prompt, "猫");
    assert.ok(report.standard_mapped.some((r) => r.param === "derive:f_frames"), "回执里有 derive 映射");
});

test("derive: fps 缺省 24（与 durationToFrames 默认一致）", () => {
    const { values } = fieldValuesForDetailed(CONFIG, { seconds: 2 });
    assert.equal(values.f_frames, 48);
});

test("derive: size → 宽高", () => {
    const { values } = fieldValuesForDetailed(CONFIG, { size: "1024x768" });
    assert.equal(values.f_w, 1024);
    assert.equal(values.f_h, 768);
});

test("explicit size wins over stale custom values for size-derived fields", () => {
    const withSize = fieldValuesForDetailed(CONFIG, { size: "864x480", fields: { f_mp: 1.2 } });
    assert.equal(withSize.values.f_mp, 0.4, "480p dimensions must override a persisted 1.2MP field value");
    assert.ok(withSize.report.standard_mapped.some((item) => item.param === "derive:f_mp"));
    assert.ok(withSize.report.ignored.includes("fields.f_mp"));
    for (const explicit of [{overrides:{"11.megapixels":0.98}}, {params:{f_mp:0.98}}, {f_mp:0.98}]) {
        const result = fieldValuesForDetailed(CONFIG, {size:"864x480",fields:{f_mp:1.2},...explicit});
        // A top-level field comes after fields in the documented custom selector precedence.
        const expected = "f_mp" in explicit ? 0.4 : 0.98;
        assert.equal(result.values.f_mp,expected);
        assert.equal(result.report.standard_mapped.some(r=>r.param==="derive:f_mp"),expected===0.4);
    }
    assert.equal(fieldValuesForDetailed(CONFIG,{size:"864x480",f_mp:0.98}).values.f_mp,0.98);

    const withoutSize = fieldValuesForDetailed(CONFIG, { fields: { f_mp: 1.2 } });
    assert.equal(withoutSize.values.f_mp, 1.2, "manual megapixels remain usable when no size was requested");
});

test("derive: 显式 overrides 压过 derive（最高优先级）", () => {
    const { values } = fieldValuesForDetailed(CONFIG, { seconds: 5, fps: 24, overrides: { "131.value": 7 } });
    assert.equal(values.f_frames, 7, "overrides 赢过公式算出的 120");
});

test("derive: 缺依赖 / 非法公式 → 进 unsupported，不产出字段值", () => {
    const badFields: WorkflowField[] = [
        { id: "f_frames", node: "131", input: "value", name: "帧数", type: "number", derive: { from: ["duration", "fps"], expr: "round(duration*fps)" } } as WorkflowField,
    ];
    // 没传 seconds → duration 缺失 → 求值时未知变量
    const r1 = fieldValuesForDetailed({ fields: badFields } as WorkflowConfig, {});
    assert.equal(r1.values.f_frames, undefined);
    assert.ok(r1.report.standard_unsupported.some((x) => x.param === "derive:f_frames"));
    // 非法公式
    const badFields2: WorkflowField[] = [
        { id: "f_x", node: "1", input: "v", name: "x", type: "number", derive: { from: ["duration"], expr: "process.exit(1)" } } as WorkflowField,
    ];
    const r2 = fieldValuesForDetailed({ fields: badFields2 } as WorkflowConfig, { seconds: 5 });
    assert.equal(r2.values.f_x, undefined);
    assert.ok(r2.report.standard_unsupported.some((x) => x.param === "derive:f_x"));
});

test("derive: min/max 夹紧派生结果", () => {
    const capped: WorkflowField[] = [
        { id: "f_w", node: "11", input: "width", name: "宽", type: "number", max: 512, derive: { from: ["size"], expr: "size.width" } } as WorkflowField,
    ];
    const { values } = fieldValuesForDetailed({ fields: capped } as WorkflowConfig, { size: "1024x768" });
    assert.equal(values.f_w, 512);
});
