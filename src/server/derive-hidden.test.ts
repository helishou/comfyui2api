import assert from "node:assert/strict";
import test from "node:test";
import type { WorkflowConfig, WorkflowDetail } from "../contracts.js";
import { modelDetailOf } from "./http.js";

/** derive 字段对外隐藏：它是内部注入落点，调用方只暴露标准参数（size/seconds）。 */
function detailWith(fields: WorkflowConfig["fields"]): WorkflowDetail {
    // API 格式工作流：给 derive 字段的 node.input 一个字面量兜底值
    return {
        name: "test/hidden-derive.json",
        workflow: {
            "11": { class_type: "EmptyLatent", inputs: { width: 512, height: 512 } },
            "131": { class_type: "PrimitiveInt", inputs: { value: 129 } },
        } as unknown as Record<string, unknown>,
        config: { fields } as WorkflowConfig,
    };
}

const FIELDS: WorkflowConfig["fields"] = [
    { id: "f_prompt", node: "5", input: "text", name: "提示词", type: "text", isPrompt: true, role: "prompt" },
    { id: "f_frames", node: "131", input: "value", name: "帧数", type: "number", role: "frames", derive: { from: ["duration", "fps"], expr: "round(duration*fps)" } },
    { id: "f_w", node: "11", input: "width", name: "宽", type: "number", role: "width", derive: { from: ["size"], expr: "size.width" } },
] as WorkflowConfig["fields"];

test("对外 fields / parameter_spec 不含 derive 字段", () => {
    const detail = modelDetailOf(detailWith(FIELDS));
    assert.equal((detail as { fields: Array<{ id: string }> }).fields.some((f) => f.id === "f_frames" || f.id === "f_w"), false, "fields 隐藏 derive 字段");
    const spec = (detail as { parameter_spec: Array<{ id: string }> }).parameter_spec;
    assert.equal(spec.some((s) => s.id === "f_frames" || s.id === "f_w"), false, "parameter_spec 隐藏 derive 字段");
    assert.equal(spec.some((s) => s.id === "f_prompt"), true, "普通字段仍在");
});

test("standard_params 仍把 derive 依赖的 size/seconds 标为 supported", () => {
    const detail = modelDetailOf(detailWith(FIELDS));
    const sp = (detail as { standard_params: { supported: string[]; roles: Array<{ role: string; bound: boolean; via: string | null }> } }).standard_params;
    assert.ok(sp.supported.includes("size"), "size 应 supported（f_w derive from size）");
    assert.ok(sp.supported.includes("seconds"), "seconds 应 supported（f_frames derive from duration）");
    const durationRole = sp.roles.find((r) => r.role === "duration");
    assert.equal(durationRole?.bound, true);
    assert.equal(durationRole?.via, "derive");
});

test("没有 derive 的工作流：对外字段与 coverage 不受影响", () => {
    const plain = [{ id: "f_prompt", node: "5", input: "text", name: "提示词", type: "text", isPrompt: true, role: "prompt" }] as WorkflowConfig["fields"];
    const detail = modelDetailOf(detailWith(plain));
    const spec = (detail as { parameter_spec: Array<{ id: string }> }).parameter_spec;
    assert.deepEqual(spec.map((s) => s.id), ["f_prompt"]);
    const sp = (detail as { standard_params: { supported: string[] } }).standard_params;
    assert.equal(sp.supported.includes("seconds"), false, "无 derive 时不凭空标 supported");
});
