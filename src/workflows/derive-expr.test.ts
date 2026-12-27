import assert from "node:assert/strict";
import test from "node:test";
import { evaluateDeriveExpr, deriveTemplate } from "./derive-expr.js";

const VARS = {
    duration: 5.5,
    fps: 24,
    frames: 132,
    width: 1024,
    height: 768,
    size: { width: 1024, height: 768 },
};

test("derive: 帧数 = 秒数 × 帧率", () => {
    const r = evaluateDeriveExpr("round(duration*fps)", VARS);
    assert.equal(r.ok, true);
    assert.equal((r as { value: number }).value, 132);
});

test("derive: frames17 网格 17n+5", () => {
    const r = evaluateDeriveExpr("frames17(duration)", VARS);
    assert.equal(r.ok, true);
    // 忠实复刻 duration.ts：5.5s*24=132；(5-132%17)=(5-13)=-8 → 132-8=124
    assert.equal((r as { value: number }).value, 124);
});

test("derive: 分辨率 → 宽/高", () => {
    assert.equal((evaluateDeriveExpr("size.width", VARS) as { value: number }).value, 1024);
    assert.equal((evaluateDeriveExpr("size.height", VARS) as { value: number }).value, 768);
    assert.equal((evaluateDeriveExpr("clamp(size.width,64,512)", VARS) as { value: number }).value, 512);
});

test("derive: 四则与括号优先级", () => {
    assert.equal((evaluateDeriveExpr("2+3*4", VARS) as { value: number }).value, 14);
    assert.equal((evaluateDeriveExpr("(2+3)*4", VARS) as { value: number }).value, 20);
    assert.equal((evaluateDeriveExpr("-duration+1", VARS) as { value: number }).value, -4.5);
});

test("derive: 非法/危险表达式不执行、不抛异常", () => {
    for (const bad of [
        "process.exit(1)", "constructor", "globalThis", "a; b", "min(duration)",
        "duration..width", "unknown_var*2", "duration/0", "1<2", "size.depth", "foo(duration)",
    ]) {
        const r = evaluateDeriveExpr(bad, VARS);
        assert.equal(r.ok, false, `应拒绝：${bad}`);
        assert.ok((r as { error: string }).error, `应给错误原因：${bad}`);
    }
});

test("derive: 除零、超长、空表达式", () => {
    assert.equal(evaluateDeriveExpr("", VARS).ok, false);
    assert.equal(evaluateDeriveExpr("1".repeat(601), VARS).ok, false);
    assert.equal(evaluateDeriveExpr("round(duration/0)", VARS).ok, false);
});

test("derive: 300~600 字符的长分段公式可用", () => {
    // 展开写分段吸附公式时会超过旧 300 上限，600 是设计上限。
    const expr = `duration${"+1".repeat(147)}`;
    assert.equal(expr.length, 302);
    const r = evaluateDeriveExpr(expr, VARS);
    assert.equal(r.ok, true);
    assert.equal((r as { value: number }).value, 152.5);
});

test("derive: 未声明变量被拒绝（from 白名单语义）", () => {
    const r = evaluateDeriveExpr("seed*2", { duration: 5 });
    assert.equal(r.ok, false);
});

test("deriveTemplate: 按角色生成默认公式", () => {
    assert.equal(deriveTemplate("frames", ["duration"]), "round(duration*24)");
    assert.equal(deriveTemplate("frames", ["duration", "fps"]), "round(duration*fps)");
    assert.equal(deriveTemplate("width", ["size"]), "size.width");
    assert.equal(deriveTemplate("height", ["size"]), "size.height");
    assert.equal(deriveTemplate("duration", ["frames", "fps"]), "round(frames/fps)");
    assert.equal(deriveTemplate("prompt", ["duration"]), null);
});
