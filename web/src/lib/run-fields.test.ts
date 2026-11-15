import assert from "node:assert/strict";
import test from "node:test";

import { groupRunFields, isMediaField, moveMediaId, reorderMediaFields } from "./run-fields.js";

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
