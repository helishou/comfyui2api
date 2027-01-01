import assert from "node:assert/strict";
import test from "node:test";
import { canvasStreamText, continuationText } from "./run-continuation";

test("continuation summary renders Tela native extend with prefix trim and fingerprint", () => {
    const text = continuationText({ mode: "video", requestedMode: "auto", prefixFrames: 39,
        sourceSha256: "309eba88fe2c4e75d04add7b560efd605027b9eebacae77600a6912f7f5c60a0", generatedFrames: 119 });
    assert.match(text, /Tela 原生视频续接/);
    assert.match(text, /auto 自动选择/);
    assert.match(text, /39 帧前缀裁切/);
    assert.match(text, /源 SHA 309eba88fe2c…/);
    assert.match(text, /生成 119 帧/);
});

test("canvas stream text always shows the consecutive-submission format decision", () => {
    assert.equal(canvasStreamText({ consecutive: false, mode: "video" }), "连续提交识别 · 单条提交 → 候选格式 video");
    assert.equal(canvasStreamText({ consecutive: true, mode: "latent" }), "连续提交识别 · 连续批次 → 候选格式 latent");
    assert.equal(canvasStreamText(undefined), "");
});

test("continuation summary renders ComfyUI latent and video auto format", () => {
    assert.match(continuationText({ resolvedMode: "latent", requestedMode: "auto", consecutive: true, latentSource: "earlier" }),
        /潜空间续接 · 格式 latent · 连续提交自动选择 · 来源任务 earlier/);
    assert.match(continuationText({ resolvedMode: "video", consecutive: false }), /视频续接 · 格式 video/);
    assert.equal(continuationText(undefined), "");
});

test("requested latent alone does not prove actual loading",()=>{
 assert.match(continuationText({resolvedMode:"latent",mechanism:"source",loaded:false}),/未加载前段/);
 assert.match(continuationText({resolvedMode:"latent",mechanism:"latent",loaded:true,saved:true}),/实际加载 latent.*已验证导出 latent/);
});

test("V17 fallback is labeled accurately and cannot be mistaken for latent export",()=>{
    const text=continuationText({resolvedMode:"video",mechanism:"video",loaded:false,saved:false,saveRequested:true,latentCapability:"v17_unverified"});
    assert.match(text,/实际视频接续.*V17 latent 契约未验证，未导出/);
    assert.doesNotMatch(text,/实际加载 latent|已验证导出 latent/);
});
