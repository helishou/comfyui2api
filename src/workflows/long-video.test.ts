import assert from "node:assert/strict";
import test from "node:test";

import { alignRemakeFramesDown, applySegmentWindow, isRemakeConditioningGraph, planRemakeSegments } from "./long-video.js";

test("17n+5 网格向下对齐", () => {
    assert.equal(alignRemakeFramesDown(345), 345);
    assert.equal(alignRemakeFramesDown(344), 328);
    assert.equal(alignRemakeFramesDown(124), 124);
    assert.equal(alignRemakeFramesDown(123), 107);
    assert.equal(alignRemakeFramesDown(90), 90);
    assert.equal(alignRemakeFramesDown(89), 73);
    for (const frames of [90, 107, 124, 226, 345]) assert.equal((frames - 5) % 17, 0);
});

test("短片段不切段：单段且帧数对齐", () => {
    const plan = planRemakeSegments(226);
    assert.equal(plan.segments.length, 1);
    assert.deepEqual(plan.segments[0], { index: 0, start: 0, frames: 226 });
    assert.equal(plan.droppedFrames, 0);

    // 不足 90 帧时不自行切段，交给原路径报节点约束错误
    assert.equal(planRemakeSegments(60).segments.length, 0);
});

test("长片切段：每段 17n+5 且不超过 345 帧，覆盖到尾部", () => {
    const plan = planRemakeSegments(968); // 40.33s @24fps
    assert.ok(plan.segments.length >= 3, `got ${plan.segments.length}`);
    let cursor = 0;
    for (const segment of plan.segments) {
        assert.equal(segment.start, cursor);
        assert.equal((segment.frames - 5) % 17, 0);
        assert.ok(segment.frames >= 90 && segment.frames <= 345, `frames ${segment.frames}`);
        cursor += segment.frames;
    }
    assert.ok(plan.droppedFrames < 17, `dropped ${plan.droppedFrames}`);
});

test("长片尾段不足 90 帧时缩短上一段，尽量不丢帧", () => {
    // 750 帧：吃满 345 后剩 405，若再吃满 345 尾段只有 60 帧 → 本段缩到 311，末段 90
    const plan = planRemakeSegments(750);
    assert.deepEqual(plan.segments.map((s) => s.frames), [345, 311, 90]);
    assert.deepEqual(plan.segments.map((s) => s.start), [0, 345, 656]);
    assert.equal(plan.droppedFrames, 4);
    assert.ok(plan.droppedFrames < 17);
});

test("只给喂 RemakeConditioning.source 的加载器注入窗口", () => {
    const workflow = {
        "10": { class_type: "VHS_LoadVideo", inputs: { video: "source.mp4", force_rate: 24, frame_load_cap: 0, skip_first_frames: 0 } },
        "40": { class_type: "VHS_LoadVideo", inputs: { video: "prev.mp4", force_rate: 0, frame_load_cap: 0, skip_first_frames: 0 } },
        "6": { class_type: "RemakeConditioning", inputs: { source: ["10", 0], audio: ["10", 2], prompt: "x" } },
        "7": { class_type: "RemakePrefix", inputs: { prefix: ["40", 0] } },
    };
    assert.equal(isRemakeConditioningGraph(workflow), true);
    const { workflow: windowed, loaders } = applySegmentWindow(workflow, { start: 345, frames: 300 });
    assert.deepEqual(loaders, ["10"]);
    assert.equal((windowed["10"] as any).inputs.skip_first_frames, 345);
    assert.equal((windowed["10"] as any).inputs.frame_load_cap, 300);
    // 前缀加载器与 ForceRate 不动
    assert.equal((windowed["40"] as any).inputs.skip_first_frames, 0);
    assert.equal((windowed["10"] as any).inputs.force_rate, 24);
    // 不改原图
    assert.equal((workflow["10"] as any).inputs.skip_first_frames, 0);

    assert.equal(isRemakeConditioningGraph({ "1": { class_type: "UNETLoader" } }), false);
    assert.deepEqual(applySegmentWindow({ "1": { class_type: "UNETLoader" } }, { start: 0, frames: 90 }).loaders, []);
});
