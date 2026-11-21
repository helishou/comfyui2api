import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeSuggestedFields } from "./llm.js";

/** LLM 字段建议里的 derive：LLM 只给 deriveRole/deriveFrom，代码按模板生成公式。 */
const WORKFLOW = {
    nodes: [
        { id: 11, type: "EmptyLatentImage", widgets_values: [512, 512], inputs: [{ name: "width", widget: {} }, { name: "height", widget: {} }] },
        { id: 131, type: "PrimitiveInt", widgets_values: [129], inputs: [{ name: "value", widget: {} }] },
        { id: 5, type: "CLIPTextEncode", widgets_values: [""], inputs: [{ name: "text", widget: {} }] },
    ],
    links: [],
};

test("LLM 建议派生字段：帧数由 duration×fps，公式由代码生成", () => {
    const raw = [{
        node: "131", input: "value", name: "帧数", type: "number",
        deriveRole: "frames", deriveFrom: ["duration", "fps"], reason: "生成帧数",
    }];
    const [field] = sanitizeSuggestedFields(WORKFLOW, raw, 16);
    assert.ok(field, "字段应被保留");
    assert.deepEqual((field as { derive?: { from: string[]; expr: string } }).derive, {
        from: ["duration", "fps"], expr: "round(duration*fps)",
    }, "公式由模板生成，不是 LLM 写的");
    assert.ok(field.reason?.includes("派生"), "reason 注明派生");
});

test("LLM 建议派生字段：宽高由 size", () => {
    const raw = [
        { node: "11", input: "width", name: "宽", type: "number", deriveRole: "width", deriveFrom: ["size"] },
        { node: "11", input: "height", name: "高", type: "number", deriveRole: "height", deriveFrom: ["size"] },
    ];
    const fields = sanitizeSuggestedFields(WORKFLOW, raw, 16);
    assert.equal(fields.length, 2);
    assert.equal((fields[0] as { derive: { expr: string } }).derive.expr, "size.width");
    assert.equal((fields[1] as { derive: { expr: string } }).derive.expr, "size.height");
});

test("LLM 建议派生字段：from 白名单过滤 + 模板生成不了则不写 derive", () => {
    // deriveFrom 含非法角色 process/seed → 被过滤；只剩 duration 但 deriveRole=frames 模板仍可生成
    const raw1 = [{ node: "131", input: "value", name: "帧数", type: "number", deriveRole: "frames", deriveFrom: ["process", "seed", "duration"] }];
    const [f1] = sanitizeSuggestedFields(WORKFLOW, raw1, 16);
    assert.deepEqual((f1 as { derive: { from: string[] } }).derive.from, ["duration"]);
    // deriveRole 非法 / 无 deriveFrom → 不写 derive
    const raw2 = [
        { node: "131", input: "value", name: "x", type: "number", deriveRole: "prompt", deriveFrom: ["duration"] },
        { node: "11", input: "width", name: "y", type: "number", deriveFrom: ["size"] },
    ];
    const fields2 = sanitizeSuggestedFields(WORKFLOW, raw2, 16);
    for (const f of fields2) assert.equal((f as { derive?: unknown }).derive, undefined, "模板生成不了就不写");
});

test("LLM 建议派生字段：derive 不影响普通字段", () => {
    const raw = [{ node: "5", input: "text", name: "提示词", type: "text", role: "prompt", isPrompt: true }];
    const [field] = sanitizeSuggestedFields(WORKFLOW, raw, 16);
    assert.equal((field as { derive?: unknown }).derive, undefined);
    assert.equal(field.role, "prompt");
});
