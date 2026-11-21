import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fieldValuesForDetailed } from "./openai-mapping.js";
import { minRequiredImages } from "./llm.js";

const config = JSON.parse(
    fs.readFileSync(path.resolve("workflows/custom/终极资产图 (1)-api.json.config.json"), "utf8"),
);
const workflow = JSON.parse(
    fs.readFileSync(path.resolve("workflows/custom/终极资产图 (1)-api.json"), "utf8"),
);
const imageFields = config.fields.filter((f: { type: string }) => f.type === "image");
assert.equal(imageFields.length, 2, "终极资产图应当是双图片槽流");
const [headSlot, bodySlot] = imageFields.map((f: { id: string }) => f.id);

const IMG_A = "data:image/png;base64,QUFBQQ==";
const IMG_B = "data:image/png;base64,QkJCQg==";

test("单图输入：两张 LoadImage 槽都收到同一张图", () => {
    const { values } = fieldValuesForDetailed(config, { images: [IMG_A] }, []);
    assert.equal(values[headSlot], IMG_A);
    assert.equal(values[bodySlot], IMG_A, "单图必须复制到第二槽");
});

test("双图输入：两槽各用各的，互不覆盖", () => {
    const { values } = fieldValuesForDetailed(config, { images: [IMG_A, IMG_B] }, []);
    assert.equal(values[headSlot], IMG_A);
    assert.equal(values[bodySlot], IMG_B);
});

test("无图输入：两槽都为空，不制造假图", () => {
    const { values } = fieldValuesForDetailed(config, {}, []);
    assert.equal(values[headSlot], undefined);
    assert.equal(values[bodySlot], undefined);
});

test("路由门槛：终极资产图单图即可被选中", () => {
    const min = minRequiredImages(workflow, config.fields);
    assert.equal(min, 1, `期望 1 张，实际 ${min}`);
});
