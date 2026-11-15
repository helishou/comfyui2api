import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowField } from "../contracts.js";
import { detectRoles, resolveRoleBindings, roleCoverage, ROLE_SPECS } from "./standard-fields.js";

const field = (partial: Partial<WorkflowField> & Pick<WorkflowField, "id" | "type">): WorkflowField => ({
    node: "1",
    input: partial.id,
    name: partial.id,
    ...partial,
} as WorkflowField);

/**
 * 标准角色识别：画布导过来的字段 id 是 `f_1792...`、名字是「画面比例」「Text1」，
 * 只能靠 token + 选项形态认，整串正则一个都命中不了。
 */

test("token 识别：Text1 / 配音文本 都算提示词，负面提示词不被抢", () => {
    const fields = [
        field({ id: "f_text1", name: "Text1", type: "text", input: "text1" }),
        field({ id: "f_neg", name: "负面提示词", type: "text", input: "negative_prompt" }),
    ];
    const bindings = resolveRoleBindings(fields);
    assert.equal(bindings.prompt?.fieldId, "f_text1");
    assert.equal(bindings.negative_prompt?.fieldId, "f_neg");
    assert.equal(detectRoles(fields).find((item) => item.role === "prompt")?.via, "heuristic");
});

test("选项形态识别：分辨率下拉 vs 比例下拉", () => {
    const fields = [
        field({ id: "f_res", name: "Resolution", type: "dropdown", options: ["1024x1024 (正方形)", "1024x768 (横屏)"] }),
        field({ id: "f_ratio", name: "画面比例", type: "dropdown", options: ["1:1 (Square)", "16:9 (Widescreen)", "4:3 (Standard)"] }),
    ];
    const bindings = resolveRoleBindings(fields);
    assert.equal(bindings.size_option?.fieldId, "f_res");
    assert.equal(bindings.aspect_ratio?.fieldId, "f_ratio");
});

test("数值字段：seed / steps / 时长 / 音色 / 质量", () => {
    const fields = [
        field({ id: "f_seed", name: "随机种子", type: "number", input: "seed" }),
        field({ id: "f_steps", name: "MOSS Steps", type: "number", input: "steps" }),
        field({ id: "f_dur", name: "时长（秒）", type: "number", input: "duration" }),
        field({ id: "f_voice", name: "音色（选第一项＝不用档案）", type: "dropdown", options: ["(不用音色档案)", "达妮娅.safetensors"] }),
        field({ id: "f_q", name: "Quality", type: "dropdown", options: ["LOW", "MEDIUM", "HIGH"] }),
    ];
    const bindings = resolveRoleBindings(fields);
    assert.equal(bindings.seed?.fieldId, "f_seed");
    assert.equal(bindings.steps?.fieldId, "f_steps");
    assert.equal(bindings.duration?.fieldId, "f_dur");
    assert.equal(bindings.voice?.fieldId, "f_voice");
    assert.equal(bindings.quality?.fieldId, "f_q");
});

test("字段上显式写的 role 压过启发式，且同一角色只认第一个", () => {
    const fields = [
        field({ id: "f_a", name: "文本 A", type: "text", role: "prompt" }),
        field({ id: "f_b", name: "Text1", type: "text" }),
    ];
    const bindings = resolveRoleBindings(fields);
    assert.equal(bindings.prompt?.fieldId, "f_a");
    assert.equal(bindings.prompt?.via, "field-role");
});

test("覆盖率：只报 OpenAI 真用得上的参数，并区分支持/缺失", () => {
    const coverage = roleCoverage([
        field({ id: "f_p", name: "提示词", type: "text" }),
        field({ id: "f_s", name: "Seed", type: "number", input: "seed" }),
    ]);
    assert.ok(coverage.supported.includes("prompt"));
    assert.ok(coverage.supported.includes("seed"));
    assert.ok(coverage.missing.includes("size"));
    assert.equal(ROLE_SPECS.prompt.label, "提示词");
});
