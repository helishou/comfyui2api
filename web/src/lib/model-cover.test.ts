import assert from "node:assert/strict";
import test from "node:test";

import { findModelCover, logMatchesModel, readCover } from "./model-cover.js";

const LOGS = [
    { model: "custom/H3+高速大动态.json", workflow: "custom/H3+高速大动态.json", outputs: [{ url: "https://x/a.mp4" }] },
    { model: "2.1", workflow: "custom/2.1文生图-加速开关 (1).json", outputs: [{ url: "https://x/b.png" }] },
    { model: "2.1", workflow: "custom/2.1文生图-加速开关 (1).json", outputs: [{ url: "https://x/c.mp4" }] },
];

test("封面按 模型名 / 绑定工作流 命中日志", () => {
    assert.equal(logMatchesModel(LOGS[0], { name: "H3 高速大动态", workflows: ["custom/H3+高速大动态.json"] }), true);
    assert.equal(logMatchesModel({ model: "local-comfyui::2.1" }, { name: "2.1" }), true, "带渠道前缀也要认");
    assert.equal(logMatchesModel({ model: "别的" }, { name: "2.1" }), false);
});

test("视频模型优先取视频，图像模型优先取图", () => {
    const video = findModelCover(LOGS, { name: "H3 高速大动态", workflows: ["custom/H3+高速大动态.json"], capability: "video" });
    assert.deepEqual(video, { url: "https://x/a.mp4", kind: "video" });

    const image = findModelCover(LOGS, { name: "2.1", workflows: ["custom/2.1文生图-加速开关 (1).json"], capability: "image" });
    assert.deepEqual(image, { url: "https://x/b.png", kind: "image" }, "第一条匹配日志里优先图片");

    const fallback = findModelCover([{ model: "2.1", outputs: [{ url: "https://x/c.mp4" }] }], { name: "2.1", capability: "image" });
    assert.deepEqual(fallback, { url: "https://x/c.mp4", kind: "video" }, "没有图就退回第一个能展示的产物");
});

test("readCover：按扩展名/mime 判类型，不认识就不当封面", () => {
    assert.equal(readCover({ url: "https://x/a.PNG" })?.kind, "image");
    assert.equal(readCover({ url: "https://x/a.webm" })?.kind, "video");
    assert.equal(readCover({ url: "https://x/a.json" }), null);
    assert.equal(readCover({}), null);
});
