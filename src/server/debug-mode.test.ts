import assert from "node:assert/strict";
import test from "node:test";

import type { MediaFile } from "../contracts.js";
import type { Engine } from "./engine.js";
import { mockImageSize, mockMediaFile, mockPng } from "./debug-mode.js";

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
