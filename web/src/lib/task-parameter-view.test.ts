import assert from "node:assert/strict";
import test from "node:test";
import { loraInstruction, parameterText, taskParameterView } from "./task-parameter-view.js";

test("group recorded settings without inventing missing options or losing meaningful falsy values", () => {
    const view = taskParameterView({ fps: 24, cfg: 0, seed: 0, last_frame: false, reference_count: 0 });
    const rows = view.groups.flatMap(g => g.rows);
    assert.deepEqual(rows.map(r => r.key), ["fps", "cfg", "seed", "reference_count", "last_frame"]);
    assert.deepEqual(rows.map(r => parameterText(r.key, r.value)), ["24", "0", "0", "0", "未使用"]);
    assert.deepEqual(taskParameterView().groups, []);
});

test("only suppress dimensions that agree with the resolution; keep unknown structured values", () => {
    const { groups } = taskParameterView({ size: "704x1280", width: 704, height: 720, extra: [[], false, "\n"] });
    assert.deepEqual(groups.map(g => g.title), ["画面与声音", "其他已记录参数"]);
    assert.deepEqual(groups[0].rows.map(r => r.key), ["size", "height"]);
    assert.deepEqual(JSON.parse(parameterText("extra", groups[1].rows[0].value)), [[], false, "\n"]);
    const malformed = taskParameterView({size: "704x1280", width: [704]});
    assert.deepEqual(malformed.groups[0].rows.map(r => r.key), ["size", "width"]);
});

test("do not discard a snapshot-only prompt, misattribute a log fallback, or flatten malformed prompt data", () => {
    assert.equal(taskParameterView({ prompt: "saved" }, "summary", "summary").prompt, "saved");
    assert.equal(taskParameterView({ prompt: "saved" }, "summary", "summary").promptLabel, "任务提示词");
    assert.equal(taskParameterView({}, "自日志", "自日志").promptLabel, "最近日志提示词");
    assert.equal(taskParameterView({}, "任务文本").promptLabel, "任务提示词");
    assert.equal(taskParameterView({ negative_prompt: "" }).negative, "");
    assert.deepEqual(taskParameterView({ negative_prompt: ["legacy"] }).groups[0].rows[0].value, ["legacy"]);
});

test("LoRA preserves reset, order, duplicates, weight spelling, filename and unknown instructions", () => {
    const options = ["lora=none", "lora=细节.safetensors:6.0e-1:branch", "lora=细节.safetensors:-0.25:branch", "lora=future:abc:new"];
    const rows = taskParameterView({ loras: options }).groups[0].rows;
    assert.deepEqual(rows[0].value, options);
    assert.deepEqual(options.map(loraInstruction), [
        { name: "清除已有 LoRA" }, { name: "细节.safetensors", detail: "权重 6.0e-1 · branch" },
        { name: "细节.safetensors", detail: "权重 -0.25 · branch" }, { name: options[3] },
    ]);
    assert.deepEqual(taskParameterView({ loras: [] }).groups[0].rows[0].value, []);
    assert.equal(parameterText("audio_mode", "future"), "future");
});

test("preview records preserve explicit false and mode without inferring inheritance", () => {
    assert.equal(taskParameterView({ preview: false }).groups[0].rows[0].label, "生成中预览");
    assert.equal(parameterText("preview", false), "关闭");
    assert.equal(parameterText("preview", true), "开启");
    assert.equal(parameterText("preview", "vae:fps=3"), "vae:fps=3");
    assert.equal(taskParameterView({}).groups.length, 0);
});
