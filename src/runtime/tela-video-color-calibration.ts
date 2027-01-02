import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

type RgbStats = { mean: [number, number, number]; std: [number, number, number] };

async function run(cmd: string, args: string[], signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], signal });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => { if (stderr.length < 4000) stderr += d.toString("utf8"); });
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}: ${stderr.trim().slice(0, 800)}`)));
    });
}

async function extractFrame(ffmpeg: string, input: string, frameIndex: number, outPath: string, signal?: AbortSignal) {
    // 0-based frame index; no shell escaping (spawn argv).
    await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-vf", `select=eq(n\\,${frameIndex})`, "-frames:v", "1", outPath], signal);
}

async function stats(file: string): Promise<RgbStats> {
    const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const n = Math.max(1, info.width * info.height);
    const mean = [0, 0, 0];
    for (let i = 0; i < data.length; i += 3) { mean[0] += data[i]; mean[1] += data[i + 1]; mean[2] += data[i + 2]; }
    mean[0] /= n; mean[1] /= n; mean[2] /= n;
    const variance = [0, 0, 0];
    for (let i = 0; i < data.length; i += 3) {
        variance[0] += (data[i] - mean[0]) ** 2;
        variance[1] += (data[i + 1] - mean[1]) ** 2;
        variance[2] += (data[i + 2] - mean[2]) ** 2;
    }
    return { mean: mean as [number, number, number], std: [Math.sqrt(variance[0] / n), Math.sqrt(variance[1] / n), Math.sqrt(variance[2] / n)] as [number, number, number] };
}

function num(v: number) {
    if (!Number.isFinite(v)) return "0";
    return v.toFixed(6);
}

function buildGeq(ref: RgbStats, src: RgbStats, strength: number, start: number, end: number) {
    // Linear RGB mean/std match (Reinhard-style approximation of G12 ColorTransfer).
    // out = in*(1-strength) + ((in-srcMean)*(refStd/srcStd)+refMean)*strength
    const parts = (c: 0 | 1 | 2, key: "r" | "g" | "b") => {
        const gain = src.std[c] < 1e-6 ? 1 : ref.std[c] / src.std[c];
        const a = (1 - strength) + strength * gain; // coeff for input
        const b = strength * (ref.mean[c] - src.mean[c] * gain); // constant
        // geq clamps to pixel range; use r(X,Y)/g(X,Y)/b(X,Y) in rgb mode.
        return `${key}=${num(a)}*${key}(X\\,Y)+${num(b)}`;
    };
    const enable = `enable=between(n\\,${start}\\,${end})`;
    return `geq=${parts(0, "r")}:${parts(1, "g")}:${parts(2, "b")}:${enable}`;
}

export type TelaContinuationColorCalibration = {
    applied: boolean;
    cropped: boolean;
    prefixFrames: number;
    calibratedFrames: number;
    strengths: number[];
    reason?: string;
};

/**
 * Best-effort local post-process for Tela native extend continuation.
 * Returned source video is [locked prefix][generated]. We match the first generated frames
 * to the last prefix frame (RGB mean/std approximation of workflow G12 ColorTransfer),
 * then crop the locked prefix so the stored result starts at generated content.
 * Video is re-encoded when post-processing applies.
 */
export async function calibrateTelaContinuationVideo(opts: {
    ffmpeg: string;
    inputPath: string;
    outputPath: string;
    prefixFrames: number;
    cropPrefix?: boolean;
    signal?: AbortSignal;
}): Promise<TelaContinuationColorCalibration> {
    const { ffmpeg, inputPath, outputPath, prefixFrames, signal } = opts;
    const cropPrefix = opts.cropPrefix !== false;
    const groups = [
        { start: prefixFrames, end: prefixFrames + 3, strength: 0.75 },
        { start: prefixFrames + 4, end: prefixFrames + 7, strength: 0.45 },
        { start: prefixFrames + 8, end: prefixFrames + 11, strength: 0.18 },
    ];
    const strengths = [0.75, 0.75, 0.75, 0.75, 0.45, 0.45, 0.45, 0.45, 0.18, 0.18, 0.18, 0.18];
    const refIndex = prefixFrames - 1;
    if (refIndex < 0) return { applied: false, cropped: false, prefixFrames, calibratedFrames: 0, strengths, reason: "invalid_prefix" };

    const dir = await mkdtemp(path.join(os.tmpdir(), "tela-g12-"));
    try {
        const refPath = path.join(dir, "ref.png");
        await extractFrame(ffmpeg, inputPath, refIndex, refPath, signal);
        const ref = await stats(refPath);

        const filters: string[] = ["format=rgb24"];
        let calibratedFrames = 0;
        for (const g of groups) {
            // Use first frame of group as representative source stats.
            const samplePath = path.join(dir, `src_${g.start}.png`);
            try {
                await extractFrame(ffmpeg, inputPath, g.start, samplePath, signal);
            } catch {
                break; // video shorter than expected
            }
            const src = await stats(samplePath);
            filters.push(buildGeq(ref, src, g.strength, g.start, g.end));
            calibratedFrames += (g.end - g.start + 1);
        }

        const videoFilters = [...filters, "format=yuv420p"];
        const audioFilters: string[] = [];
        if (cropPrefix) {
            videoFilters.push(`trim=start_frame=${prefixFrames}`, "setpts=PTS-STARTPTS");
            audioFilters.push(`atrim=start=${num(prefixFrames / 24)}`, "asetpts=PTS-STARTPTS");
        }

        const args = [
            "-hide_banner", "-loglevel", "error", "-y",
            "-i", inputPath,
            "-vf", videoFilters.join(","),
            ...(audioFilters.length ? ["-af", audioFilters.join(",")] : []),
            "-map", "0:v:0", "-map", "0:a?",
            "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-c:a", audioFilters.length ? "aac" : "copy",
            ...(audioFilters.length ? ["-b:a", "192k"] : []),
            "-movflags", "+faststart",
            outputPath,
        ];
        await run(ffmpeg, args, signal);
        return { applied: calibratedFrames > 0, cropped: cropPrefix, prefixFrames, calibratedFrames, strengths: strengths.slice(0, calibratedFrames) };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}
