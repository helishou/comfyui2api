import assert from "node:assert/strict";
import test from "node:test";

import {
    TELA_CFG_OPTIONS, TELA_FRAMES_OPTIONS, TELA_SAMPLERS, TELA_SECONDS_OPTIONS, TELA_SIZE_OPTIONS,
    TELA_STEPS_OPTIONS, telaVisibleStandardParams, withFallback, telaSizeChoices,
} from "./tela-standard-params";

const ALL = ["prompt", "negative_prompt", "size", "seconds", "frames", "steps", "cfg", "seed", "audio", "sampler", "knots", "ref_image_size"];

test("试用页标准参数：Sigma 序列不摊出来，seconds/frames 只露一项", () => {
    assert.deepEqual(telaVisibleStandardParams(ALL, {}), ALL.filter((param) => param !== "knots"));
    assert.ok(!telaVisibleStandardParams(ALL, { seconds: 10 }).includes("frames"));
    assert.ok(!telaVisibleStandardParams(ALL, { frames: 240 }).includes("seconds"));
    assert.ok(telaVisibleStandardParams(ALL, { seconds: 10 }).includes("seconds"));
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
    assert.deepEqual(telaSizeChoices("1920x1080", "720x1280"), [...TELA_SIZE_OPTIONS]);
    assert.deepEqual(telaSizeChoices("1280x704", "1280x704"), [...TELA_SIZE_OPTIONS]);
});
