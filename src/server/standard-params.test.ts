import assert from "node:assert/strict";
import test from "node:test";

import type { WorkflowField } from "../contracts.js";
import { applyStandardParams, parseSize, pickAspectOption, pickEnumOption, pickSizeOption, pickVoiceOption } from "./standard-params.js";

const field = (partial: Partial<WorkflowField> & Pick<WorkflowField, "id" | "type">): WorkflowField => ({
    node: "1",
    input: partial.id,
    name: partial.id,
    ...partial,
} as WorkflowField);

/**
 * 标准参数翻译层：OpenAI 的开放取值（"1024x768" / "hd" / "alloy"）要落到
 * ComfyUI 工作流真实的下拉选项和数值范围上，翻不动必须明说。
 */

test("size 解析与分辨率选项挑选：精确、就近、比例", () => {
    assert.deepEqual(parseSize("1024x768"), { width: 1024, height: 768 });
    assert.deepEqual(parseSize("1024 × 768"), { width: 1024, height: 768 });
    assert.equal(parseSize("big"), null);

    const options = ["3072x2048 (横屏)", "2048x3072 (竖屏)", "1024x1024 (正方形)"];
    assert.equal(pickSizeOption(options, 1024, 1024), "1024x1024 (正方形)");
    assert.equal(pickSizeOption(options, 1024, 768), "1024x1024 (正方形)", "没有精确值就按面积+比例挑最近的");
});

test("WxH → 画面比例选项", () => {
    const options = ["1:1 (Square)", "16:9 (Widescreen)", "4:3 (Standard)", "9:16 (Portrait)"];
    assert.equal(pickAspectOption(options, 1024, 768), "4:3 (Standard)");
    assert.equal(pickAspectOption(options, 1280, 720), "16:9 (Widescreen)");
    assert.equal(pickAspectOption(options, 720, 1280), "9:16 (Portrait)");
    assert.equal(pickAspectOption(["2:3 (Portrait)"], 1000, 1000), null, "差太远就不硬凑");
});

test("枚举翻译：quality / language / voice", () => {
    assert.equal(pickEnumOption(["LOW", "MEDIUM", "HIGH"], "hd", { hd: ["high"] }), "HIGH");
    assert.equal(pickEnumOption(["LOW", "MEDIUM", "HIGH"], "low"), "LOW");
    assert.equal(pickEnumOption(["中文", "英文"], "zh", { zh: ["中文"] }), "中文");
    assert.equal(pickEnumOption(["中文", "英文"], "en", { en: ["英文"] }), "英文");
    assert.equal(pickEnumOption(["a", "b"], "zzz"), null);
    assert.equal(pickVoiceOption(["(不用音色档案)", "达妮娅.safetensors"], "达妮娅"), "达妮娅.safetensors");
    assert.equal(pickVoiceOption(["dania_40s.safetensors"], "dania"), "dania_40s.safetensors");
    assert.equal(pickVoiceOption(["dania_40s.safetensors"], "alloy"), null);
});

test("applyStandardParams：按角色落值，seconds 同时写引擎契约", () => {
    const fields = [
        field({ id: "f_prompt", name: "提示词", type: "text", role: "prompt" }),
        field({ id: "f_dur", name: "时长", type: "number", input: "duration", role: "duration", min: 1, max: 10 }),
        field({ id: "f_seed", name: "Seed", type: "number", role: "seed" }),
        field({ id: "f_ratio", name: "比例", type: "dropdown", role: "aspect_ratio", options: ["1:1 (Square)", "16:9 (Widescreen)"] }),
    ];
    const result = applyStandardParams(fields, { prompt: "一只猫", size: "1280x720", seed: 7, seconds: 99, language: "zh" });
    assert.equal(result.values.f_prompt, "一只猫");
    assert.equal(result.values.f_ratio, "16:9 (Widescreen)");
    assert.equal(result.values.f_seed, 7);
    assert.equal(result.values.f_dur, 10, "超过 max 要夹到字段范围内");
    assert.equal(result.values.seconds, 10, "引擎契约跟着实际落值走，不是原始请求值");
    assert.ok(result.ignored.some((item) => item.param === "language"), "没有语言字段就明说吃不下");
    assert.ok(result.handled.has("prompt") && result.handled.has("size"), "标准层吃掉的参数不能再被当未知键处理");
});

test("明确不做的标准参数要带原因上报", () => {
    const result = applyStandardParams([field({ id: "f_prompt", name: "提示词", type: "text", role: "prompt" })], {
        prompt: "x",
        output_format: "webp",
        background: "transparent",
        moderation: "low",
        user: "u1",
    });
    const params = result.ignored.map((item) => item.param);
    assert.deepEqual(params, ["output_format", "background", "moderation", "user"]);
    assert.match(result.ignored[0].reason ?? "", /不.*转码/);
});
