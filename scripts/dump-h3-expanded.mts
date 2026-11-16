/**
 * 把画布的「H3 展开流」导出成一份可独立运行的 API 格式工作流 JSON。
 * 目的：让引擎把展开流当成普通模型跑（不经过画布后端）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildExpandedNanFengV10Workflow } from "../src/comfyui/bridge.js";

const params = {
    mode: "ref2va",
    modelName: "H3\\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors",
    textEncoder: "qwen3vl_32b_minimax_h3_ultra_uncensored_heretic_int8_convrot.safetensors",
    videoVae: "H3\\minimax_h3_video_vae_int8_convrot.safetensors",
    audioVae: "H3\\minimax_h3_audio_vae_fp32.safetensors",
    aspectRatio: "16:9 (Widescreen)",
    megapixels: 0.4,
    referenceLongEdge: 1280,
    duration: 5,
    steps: 20,
    denoise: 1,
    scheduler: "simple",
    seed: 12345,
    precision: "default",
    textEncoderType: "minimax",
    textEncoderDevice: "default",
    sampler: "er_sde",
    realtimePreviewEnabled: true,
    nativeLoaderCacheSupported: true,
    keepModelCache: false,
    noCaption: true,
};

const upload = async (file: string) => file;
const input = { prompt: "@图片1 她缓缓抬头，风把头发吹起", references: ["example.png"], audios: [] as string[] };

const graph = await buildExpandedNanFengV10Workflow(
    input,
    params as Record<string, unknown>,
    upload,
    "http://127.0.0.1:8188",
    new AbortController().signal,
);

const out = path.join(os.homedir(), ".media-engine", "workflows", "custom", "H3 展开流.json");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(graph, null, 2), "utf8");

const classes = [...new Set(Object.values(graph).map((n: any) => n.class_type))].sort();
console.log(JSON.stringify({ file: out, nodes: Object.keys(graph).length, classes }, null, 1));
