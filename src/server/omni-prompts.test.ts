import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_ANALYZE_PROMPT, DEFAULT_INDEX_PROMPT, DEFAULT_ROUTE_PROMPT, fillOmniPrompt, omniPromptDefaults } from "./omni-prompts.js";

test("全能模型三份内置模板齐全且含占位符", () => {
    const defaults = omniPromptDefaults();
    assert.equal(defaults.analyze, DEFAULT_ANALYZE_PROMPT);
    assert.equal(defaults.index, DEFAULT_INDEX_PROMPT);
    assert.equal(defaults.route, DEFAULT_ROUTE_PROMPT);
    assert.ok(DEFAULT_ANALYZE_PROMPT.includes("{{WORKFLOWS}}"));
    assert.ok(DEFAULT_ANALYZE_PROMPT.includes("全局唯一"), "解析模板必须强调触发词全局唯一");
    assert.ok(DEFAULT_ANALYZE_PROMPT.includes("区分度"), "解析模板必须强调区分度");
    assert.ok(DEFAULT_ROUTE_PROMPT.includes("{{CANDIDATES}}"));
    assert.ok(DEFAULT_INDEX_PROMPT.includes("{{INDEX}}"));
});

test("fillOmniPrompt 替换占位符，未知占位符清空不泄漏", () => {
    const out = fillOmniPrompt("A={{A}} B={{B}} C={{MISSING}}", { A: "x", B: "y" });
    assert.equal(out, "A=x B=y C=");
});
