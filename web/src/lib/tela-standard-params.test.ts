import assert from "node:assert/strict";
import test from "node:test";

import {
    TELA_ADVANCED_FIELDS, TELA_CFG_OPTIONS, TELA_FRAMES_OPTIONS, TELA_PRIMARY_FIELDS,
    TELA_QUALITY_STEPS, TELA_SAMPLERS, telaSamplerChoices, TELA_SECONDS_OPTIONS, TELA_SIZE_OPTIONS,
    TELA_STEPS_OPTIONS, telaAdvancedParams, telaQualityFromSteps, telaQualityTargets,
    telaQualityToSteps, telaSizeChoices, withFallback,
} from "./tela-standard-params";

const ALL = ["prompt", "negative_prompt", "size", "seconds", "frames", "steps", "cfg", "seed", "audio", "sampler", "knots", "ref_image_size"];

test("主区只留时长与尺寸字段（质量为虚拟选择器），其余进高级且不含 Sigma", () => {
    assert.deepEqual([...TELA_PRIMARY_FIELDS], ["seconds", "size"]);
    const advanced = telaAdvancedParams(ALL, {});
    assert.ok(advanced.includes("steps"));
    assert.ok(advanced.includes("negative_prompt"));
    assert.ok(!advanced.includes("size"));
    assert.ok(!advanced.includes("seconds"));
    assert.ok(!advanced.includes("prompt"));
    assert.ok(!advanced.includes("quality"));
    assert.ok(!advanced.includes("knots"));
    assert.ok(!(TELA_ADVANCED_FIELDS as readonly string[]).includes("knots"));
    // 输出按高级字段声明顺序，与后端 supported 列表顺序无关
    assert.deepEqual(advanced, [...TELA_ADVANCED_FIELDS]);
});

test("seconds/frames 互斥：选了时长，高级区收起帧数", () => {
    assert.ok(!telaAdvancedParams(ALL, { seconds: 10 }).includes("frames"));
    assert.ok(telaAdvancedParams(ALL, {}).includes("frames"));
    // 选帧数不影响高级区本身（时长本就不在高级区）
    assert.ok(telaAdvancedParams(ALL, { frames: 240 }).includes("frames"));
});

test("高级区兜底展示白名单外受支持字段（如 Magi2 的 fps），且白名单顺序在前", () => {
    const magiAll = [...ALL, "fps"];
    const advanced = telaAdvancedParams(magiAll, {});
    assert.ok(advanced.includes("fps"));
    assert.ok(advanced.indexOf("steps") < advanced.indexOf("fps"));
    // 主区字段、Sigma、虚拟质量与提示词仍不进高级区
    for (const hidden of ["knots", "quality", "prompt", "seconds", "size"]) {
        assert.ok(!advanced.includes(hidden), `${hidden} 不应进入高级区`);
    }
    // 互斥规则对追加字段同样不产生副作用
    assert.ok(!telaAdvancedParams(magiAll, { seconds: 5 }).includes("frames"));
    assert.ok(telaAdvancedParams(magiAll, { seconds: 5 }).includes("fps"));
});

test("质量档映射到真实且合法的采样步数；标准档不提交 steps", () => {
    assert.equal(telaQualityFromSteps(undefined), "standard");
    assert.equal(telaQualityFromSteps(""), "standard");
    assert.equal(telaQualityFromSteps(TELA_QUALITY_STEPS.fast), "fast");
    assert.equal(telaQualityFromSteps(TELA_QUALITY_STEPS.fine), "fine");
    assert.equal(telaQualityFromSteps(12), "custom");
    assert.equal(telaQualityToSteps("standard"), undefined);
    assert.equal(telaQualityToSteps("fast"), 8);
    assert.equal(telaQualityToSteps("fine"), 20);
    for (const steps of [telaQualityToSteps("fast"), telaQualityToSteps("fine")]) {
        assert.ok(typeof steps === "number" && steps >= 1 && steps <= 100);
    }
});

test("H3 knots 预设（无显式默认步数）回退经验档 8/20", () => {
    assert.deepEqual(telaQualityTargets(undefined), { fast: 8, fine: 20 });
    assert.deepEqual(telaQualityTargets(null), { fast: 8, fine: 20 });
});

test("质量档按模型默认步数与候选派生：Magi2 默认 8 步 → 流畅 6、精细 16", () => {
    const candidates = withFallback(TELA_STEPS_OPTIONS, 8);
    const targets = telaQualityTargets(8, candidates);
    assert.deepEqual(targets, { fast: 6, fine: 16 });
    assert.equal(telaQualityFromSteps(6, targets), "fast");
    assert.equal(telaQualityFromSteps(16, targets), "fine");
    assert.equal(telaQualityFromSteps(10, targets), "custom");
    assert.equal(telaQualityToSteps("fast", targets), 6);
    assert.equal(telaQualityToSteps("fine", targets), 16);
    assert.equal(telaQualityToSteps("standard", targets), undefined);
});

test("4 步 turbo 预设：流畅不低于候选最小值，精细严格高于默认", () => {
    const targets = telaQualityTargets(4, withFallback(TELA_STEPS_OPTIONS, 4));
    assert.equal(targets.fast, 4);
    assert.ok(targets.fine > 4);
    assert.ok((TELA_STEPS_OPTIONS as readonly number[]).includes(targets.fine));
});

test("常用可选值都在后端合法范围内", () => {
    assert.ok(TELA_SECONDS_OPTIONS.every((value) => value >= 0.01 && value <= 120));
    assert.ok(TELA_FRAMES_OPTIONS.every((value) => value >= 5 && value <= 1024));
    assert.ok(TELA_STEPS_OPTIONS.every((value) => value >= 1 && value <= 100));
    assert.ok(TELA_CFG_OPTIONS.length > 0);
    assert.ok(TELA_SAMPLERS.includes("er_sde"));
    assert.ok(TELA_SIZE_OPTIONS.every((size) => size.split("x").every((part) => Number(part) % 32 === 0)));
});

test("预设默认值不在常用列表时补进选项，重复值不叠加", () => {
    assert.deepEqual(withFallback(TELA_SECONDS_OPTIONS, 10), [...TELA_SECONDS_OPTIONS]);
    assert.ok(withFallback(TELA_SECONDS_OPTIONS, 7.5).includes(7.5));
    assert.deepEqual(withFallback(TELA_SAMPLERS, undefined), [...TELA_SAMPLERS]);
    assert.ok(withFallback(TELA_SIZE_OPTIONS, "864x480").includes("864x480"));
});

test("尺寸列表保留有效预设与自定义尺寸，排除不合法尺寸并去重", () => {
    assert.ok(telaSizeChoices("800x448", "736x416").includes("800x448"));
    assert.ok(telaSizeChoices("800x448", "736x416").includes("736x416"));
    // 1920x1080 与 720x1280 均非 32 倍数，被过滤后只剩内置四档
    assert.deepEqual(telaSizeChoices("1920x1080", "720x1280"), [...TELA_SIZE_OPTIONS]);
    assert.deepEqual(telaSizeChoices("1280x704", "1280x704"), [...TELA_SIZE_OPTIONS]);
    // 当前 H3 预设默认 864x480 合法，作为 fallback 保留
    assert.ok(telaSizeChoices("864x480", undefined).includes("864x480"));
});

test("all eleven original Tela samplers are selectable for H3; MAGI-2 exposes only its native four", () => {
    assert.deepEqual(telaSamplerChoices("h3"), ["lcm","euler","piflow","res_2s","euler_ancestral","res_multistep","dpmpp_2m","dpmpp_2m_sde","er_sde","dpmpp_3m_sde","unipc"]);
    assert.deepEqual(telaSamplerChoices("magi2"), ["euler","res_2s","dpmpp_2m","unipc"]);
});
