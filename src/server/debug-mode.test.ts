import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { MediaFile } from "../contracts.js";
import { mediaToolPath, probeMedia } from "../runtime/media-tools.js";
import type { Engine } from "./engine.js";
import { mockImageSize, mockMediaFile, mockPng, mockVideoSpec } from "./debug-mode.js";

function ffmpegAvailable(): boolean {
    return spawnSync(mediaToolPath("ffmpeg"), ["-version"], { stdio: "ignore" }).status === 0;
}

function pngSize(bytes: Buffer): { width: number; height: number } {
    assert.equal(bytes.subarray(12, 16).toString("ascii"), "IHDR");
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function fakeEngine(): { engine: Engine; files: MediaFile[]; bytes: Buffer[] } {
    const files: MediaFile[] = [];
    const bytes: Buffer[] = [];
    const engine = {
        dirs: { dataDir: "" },
        media: {
            store: (buffer: Buffer, stats: { mimeType: string; width?: number | null; height?: number | null; durationMs?: number | null }) => {
                bytes.push(buffer);
                const file: MediaFile = {
                    storageKey: `output:${files.length}`,
                    filePath: "",
                    mimeType: stats.mimeType,
                    bytes: buffer.length,
                    width: stats.width ?? null,
                    height: stats.height ?? null,
                    durationMs: stats.durationMs ?? null,
                    createdAt: new Date().toISOString(),
                };
                files.push(file);
                return file;
            },
        },
    } as unknown as Engine;
    return { engine, files, bytes };
}

test("mockImageSize：像素、比例、档位、默认四路解析", () => {
    assert.deepEqual(mockImageSize({ size: "1824x1024" }), { width: 1824, height: 1024 });
    assert.deepEqual(mockImageSize({ size: "1024 × 768" }), { width: 1024, height: 768 });
    const wide = mockImageSize({ size: "16:9" });
    assert.ok(wide.width > wide.height && Math.abs(wide.width / wide.height - 16 / 9) < 0.02);
    assert.ok(wide.width % 16 === 0 && wide.height % 16 === 0);
    assert.deepEqual(mockImageSize({ width: 640, height: 360 }), { width: 640, height: 360 });
    assert.deepEqual(mockImageSize({}), { width: 768, height: 768 });
});

test("mockImageSize：比例按分辨率档位出对应像素（影策的参考图画幅校验）", () => {
    assert.deepEqual(mockImageSize({ size: "16:9", resolution: "1k" }), { width: 1824, height: 1024 });
    assert.deepEqual(mockImageSize({ size: "16:9", resolution: "2k" }), { width: 2752, height: 1536 });
    assert.deepEqual(mockImageSize({ size: "16:9", resolution: "4k" }), { width: 3840, height: 2160 });
    assert.deepEqual(mockImageSize({ size: "9:16", imageResolution: "2K" }), { width: 1536, height: 2752 });
    assert.deepEqual(mockImageSize({ size: "1:1", resolution: "2k" }), { width: 2048, height: 2048 });
});

test("mockImageSize：只给档位或生僻比例时也按档位像素、保持宽高比", () => {
    assert.deepEqual(mockImageSize({ resolution: "2k" }), { width: 2048, height: 2048 });
    assert.deepEqual(mockImageSize({ resolution: "1k" }), { width: 1024, height: 1024 });
    const odd = mockImageSize({ size: "7:3", resolution: "2k" });
    assert.ok(Math.abs(odd.width / odd.height - 7 / 3) < 0.02, `${odd.width}x${odd.height}`);
    assert.ok(odd.width * odd.height > 3_000_000 && odd.width * odd.height < 5_000_000, `${odd.width}x${odd.height}`);
    const hd = mockImageSize({ size: "16:9", resolution: "1.5k" });
    assert.ok(Math.abs(hd.width / hd.height - 16 / 9) < 0.02, `${hd.width}x${hd.height}`);
    assert.ok(hd.width * hd.height > 2_000_000, `${hd.width}x${hd.height}`);
});

test("mockImageSize：给了像素尺寸时档位不再改尺寸", () => {
    assert.deepEqual(mockImageSize({ size: "1824x1024", resolution: "4k" }), { width: 1824, height: 1024 });
});

test("mockPng 按指定尺寸写 IHDR", () => {
    assert.deepEqual(pngSize(mockPng(1344, 752, "seed")), { width: 1344, height: 752 });
});

test("mockMediaFile 图片：元数据与 PNG 字节都按请求尺寸，且不同尺寸不串缓存", async () => {
    const { engine, files, bytes } = fakeEngine();
    const wide = await mockMediaFile(engine, "image", "same-seed", { width: 1824, height: 1024 });
    assert.equal(wide.width, 1824);
    assert.equal(wide.height, 1024);
    assert.deepEqual(pngSize(bytes[0]), { width: 1824, height: 1024 });

    const square = await mockMediaFile(engine, "image", "same-seed", { width: 1024, height: 1024 });
    assert.equal(square.width, 1024);
    assert.equal(square.height, 1024);
    assert.deepEqual(pngSize(bytes[1]), { width: 1024, height: 1024 });
    assert.notEqual(square.storageKey, wide.storageKey);
    assert.equal(files.length, 2);
});

test("mockVideoSpec：像素宽高、seconds/duration、frames÷fps 与默认值", () => {
    assert.deepEqual(mockVideoSpec({ width: 864, height: 480, seconds: 5 }), { width: 864, height: 480, seconds: 5 });
    assert.deepEqual(mockVideoSpec({ size: "1920x1088", seconds: "7" }), { width: 1920, height: 1088, seconds: 7 });
    assert.deepEqual(mockVideoSpec({ size: "1280x720", duration: 4 }), { width: 1280, height: 720, seconds: 4 });
    assert.deepEqual(mockVideoSpec({ size: "960x544", frames: 121, fps: 24 }), { width: 960, height: 544, seconds: 5.042 });
    assert.deepEqual(mockVideoSpec({}), { width: 1280, height: 720, seconds: 6 });
    assert.deepEqual(mockVideoSpec({ size: "640x361", seconds: 2 }), { width: 640, height: 362, seconds: 2 });
});

test("mockMediaFile 视频：按请求分辨率与秒数合成 mp4，元数据与真实字节一致", async (t) => {
    if (!ffmpegAvailable()) return t.skip("ffmpeg is not installed");
    const { engine, bytes } = fakeEngine();
    const file = await mockMediaFile(engine, "video", "video-seed", { width: 640, height: 360, seconds: 2 });
    assert.equal(file.mimeType, "video/mp4");
    assert.equal(file.width, 640);
    assert.equal(file.height, 360);
    assert.equal(file.durationMs, 2000);

    const tmp = path.join(os.tmpdir(), `mock-video-${process.pid}-${Date.now()}.mp4`);
    fs.writeFileSync(tmp, bytes[0]);
    t.after(() => fs.rmSync(tmp, { force: true }));
    const probe = await probeMedia(tmp);
    assert.ok(probe, "ffprobe 应能读取合成出的 mp4");
    assert.equal(probe.width, 640);
    assert.equal(probe.height, 360);
    assert.ok(Math.abs((probe.durationMs ?? 0) - 2000) <= 60, `实际时长 ${probe.durationMs}ms`);
});

test("mockMediaFile 视频：不同分辨率/秒数不串缓存", async (t) => {
    if (!ffmpegAvailable()) return t.skip("ffmpeg is not installed");
    const { engine, files } = fakeEngine();
    const short = await mockMediaFile(engine, "video", "same-seed", { width: 640, height: 360, seconds: 1 });
    const long = await mockMediaFile(engine, "video", "same-seed", { width: 640, height: 360, seconds: 3 });
    assert.equal(short.durationMs, 1000);
    assert.equal(long.durationMs, 3000);
    assert.notEqual(short.storageKey, long.storageKey);
    assert.equal(files.length, 2);
});

test("mockMediaFile 音频：按请求秒数生成对应时长 WAV", async () => {
    const { engine, bytes } = fakeEngine();
    const file = await mockMediaFile(engine, "audio", "audio-seed", { seconds: 2.5 });
    assert.equal(file.mimeType, "audio/wav");
    assert.equal(file.durationMs, 2500);
    assert.equal(bytes[0].toString("ascii", 0, 4), "RIFF");
    const byteRate = bytes[0].readUInt32LE(28);
    const dataSize = bytes[0].readUInt32LE(40);
    assert.ok(Math.abs(dataSize / byteRate - 2.5) < 0.02, `WAV 实际时长 ${dataSize / byteRate}s`);
});
