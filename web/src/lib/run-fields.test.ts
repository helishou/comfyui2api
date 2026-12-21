import assert from "node:assert/strict";
import test from "node:test";

import { groupRunFields, isMediaField, moveMediaId, reorderMediaFields, workflowRunChoices, workflowRunValues } from "./run-fields.js";

import type { WorkflowFieldCfg } from "../api.js";

const FIELDS = [
    { id: "prompt", type: "text" },
    { id: "img1", type: "image" },
    { id: "seed", type: "number" },
    { id: "vid1", type: "video" },
    { id: "img2", type: "image" },
];

test("分组：内容 / 媒体 / 参数，顺序保持字段原序", () => {
    const groups = groupRunFields(FIELDS);
    assert.deepEqual(groups.map((group) => group.key), ["content", "media", "parameters"]);
    assert.deepEqual(groups[0].fields.map((field) => field.id), ["prompt"]);
    assert.deepEqual(groups[1].fields.map((field) => field.id), ["img1", "vid1", "img2"]);
    assert.deepEqual(groups[2].fields.map((field) => field.id), ["seed"]);
    assert.equal(isMediaField({ id: "a", type: "audio" }), true);
    assert.equal(isMediaField({ id: "b", type: "text" }), false);
});

test("拖拽重排只动媒体槽位，文本与参数留在原位", () => {
    const reordered = reorderMediaFields(FIELDS, ["img2", "vid1", "img1"]);
    assert.deepEqual(reordered.map((field) => field.id), ["prompt", "img2", "seed", "vid1", "img1"]);
    assert.equal(reordered[2].id, "seed", "参数位不动");
});

test("顺序列表比媒体字段少时，多余槽位保留原值（不落空）", () => {
    const reordered = reorderMediaFields(FIELDS, ["img2"]);
    assert.deepEqual(reordered.map((field) => field.id), ["prompt", "img2", "seed", "vid1", "img2"]);
});

test("moveMediaId：只在媒体序列里移动，非法 id 原样返回", () => {
    assert.deepEqual(moveMediaId(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
    assert.deepEqual(moveMediaId(["a", "b"], "a", "a"), ["a", "b"]);
    assert.deepEqual(moveMediaId(["a", "b"], "x", "a"), ["a", "b"]);
});

test("工作流下拉保留数字/空值并按执行器的首个同值选项规则去重", () => {
    assert.deepEqual(workflowRunChoices([0, "0", 2, "", "normal", {}, NaN]), [
        { value: 0, label: "0" }, { value: 2, label: "2" }, { value: "", label: "（空值）" }, { value: "normal", label: "normal" },
    ]);
    assert.deepEqual(workflowRunChoices("fast, quality"), [{ value: "fast", label: "fast" }, { value: "quality", label: "quality" }]);
});

const runField = (id: string, type: WorkflowFieldCfg["type"], config?: Partial<WorkflowFieldCfg>): WorkflowFieldCfg =>
    ({ id, type, node: "1", input: id, ...config });

test("执行只传手填值：空数字/默认布尔留给后端，显式 0/false/下拉空值不丢", () => {
    const fields = [
        runField("seed", "number", { required: true, default: 17 }),
        runField("accelerate", "boolean", { required: true, default: true }),
        runField("mode", "dropdown", { options: ["", "1", "2"] }),
        runField("prompt", "text", { default: "an image" }),
        runField("ref", "image"),
    ];
    assert.deepEqual(workflowRunValues(fields, {}), { values: {}, missingFields: [] });
    assert.deepEqual(workflowRunValues(fields, { seed: 0, accelerate: false, mode: "", prompt: "", ref: "/media/ref.png", stale: "not in fields" }), {
        values: { seed: 0, accelerate: false, mode: "", ref: "/media/ref.png" }, missingFields: [],
    });
    assert.deepEqual(workflowRunValues(fields, { seed: NaN, mode: 2 }), { values: { mode: 2 }, missingFields: [] });
});

test("必填采用非媒体已保存默认值，媒体必须显式上传，0 和 false 当作有效值", () => {
    const fields = [
        runField("seed", "number", { required: true, default: 0 }),
        runField("video", "video", { required: true, default: "legacy.mp4" }),
        runField("enable", "boolean", { required: true, default: false }),
        runField("prompt", "text", { required: true, default: "" }),
        runField("level", "dropdown", { required: true, options: ["", "a"] }),
    ];
    assert.deepEqual(workflowRunValues(fields, {}).missingFields, ["video", "prompt", "level"]);
    assert.deepEqual(workflowRunValues(fields, { video: "/media/v.mp4", prompt: "waves", level: "" }).missingFields, ["level"]);
    assert.deepEqual(workflowRunValues(fields, { video: "/media/v.mp4", prompt: "waves", level: "a" }).missingFields, []);
});
