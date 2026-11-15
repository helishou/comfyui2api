import assert from "node:assert/strict";
import test from "node:test";

import { workflowMediaInputs } from "./media-input-capability.js";

const WORKFLOW = {
    "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
    "2": { class_type: "VHS_LoadVideo", inputs: { video: "a.mp4" } },
    "3": { class_type: "LoadAudio", inputs: { audio: "a.wav" } },
    "4": { class_type: "TextEncode", inputs: { text: "x" } },
    "9": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
};

test("媒体槽位：按 class_type 认出视频/音频加载器，图片槽沿用图片能力", () => {
    const fields = [
        { id: "image1", node: "1", input: "image", name: "图1", type: "image" as const },
        { id: "video1", node: "2", input: "video", name: "视频1", type: "text" as const },
        { id: "audio1", node: "3", input: "audio", name: "音频1", type: "text" as const },
        { id: "prompt", node: "4", input: "text", name: "提示词", type: "text" as const, isPrompt: true },
    ];
    const media = workflowMediaInputs(WORKFLOW, fields, ["9"]);
    assert.deepEqual(media.images, ["image1"]);
    assert.deepEqual(media.videos, ["video1"], "VHS_LoadVideo 即使字段类型是 text 也算视频槽");
    assert.deepEqual(media.audios, ["audio1"]);
    assert.deepEqual(media.imageCounts, [1]);
});

test("媒体槽位：显式类型的媒体字段即使节点不是加载器也算", () => {
    const fields = [
        { id: "v", node: "4", input: "text", name: "视频", type: "video" as const },
        { id: "a", node: "4", input: "text", name: "音频", type: "audio" as const },
    ];
    const media = workflowMediaInputs(WORKFLOW, fields, ["9"]);
    assert.deepEqual(media.videos, ["v"]);
    assert.deepEqual(media.audios, ["a"]);
});

test("媒体槽位：没有媒体字段时返回空表且 counts 为 0", () => {
    const media = workflowMediaInputs(WORKFLOW, [{ id: "prompt", node: "4", input: "text", name: "提示词", type: "text" as const }], ["9"]);
    assert.deepEqual(media, { images: [], videos: [], audios: [], imageCounts: [0] });
});
