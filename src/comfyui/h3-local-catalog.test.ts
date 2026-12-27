import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listLocalH3Catalog } from "./h3-local-catalog.js";

test("ComfyUI 本地 H3 目录扫描模型与 LoRA，按裸文件名去重并排除非 H3", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "comfy-h3-catalog-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, "main.py"), "");
    await fs.mkdir(path.join(root, "input"));
    const put = async (relative: string) => {
        const file = path.join(root, "models", relative);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "stub");
    };
    await put("diffusion_models/H3/FeiHou_H3_Remix.safetensors");
    await put("unet/FeiHou_H3_Remix.safetensors"); // 同名异目录：Tela 按裸名查找，去重
    await put("diffusion_models/DasiwaMinimaxH3_HybridV1.safetensors");
    await put("diffusion_models/krea2_turbo_bf16.safetensors");
    await put("loras/Minimax/pika_h3_flex_ref2va_v1.safetensors");
    await put("loras/dmad_minimax_h3_4step.safetensors");
    await put("loras/krea2/realism.safetensors");
    await put("loras/.cache/ignored_h3.safetensors");

    const catalog = await listLocalH3Catalog(root);
    assert.deepEqual(catalog.models.map(row => row.name), [
        "DasiwaMinimaxH3_HybridV1.safetensors", "FeiHou_H3_Remix.safetensors",
    ]);
    assert.equal(catalog.models[1].path, "diffusion_models/H3/FeiHou_H3_Remix.safetensors");
    assert.deepEqual(catalog.loras.map(row => row.name), [
        "dmad_minimax_h3_4step.safetensors", "pika_h3_flex_ref2va_v1.safetensors",
    ]);
    assert.equal(catalog.loras[1].path, "loras/Minimax/pika_h3_flex_ref2va_v1.safetensors");
    assert.equal(catalog.error, undefined);
});

test("未配置或无效 ComfyUI 根目录时不抛错", async () => {
    assert.deepEqual(await listLocalH3Catalog(""), { models: [], loras: [] });
    const bad = await listLocalH3Catalog("C:/definitely-not-a-comfyui-root");
    assert.deepEqual(bad.models, []);
    assert.deepEqual(bad.loras, []);
    assert.ok(bad.error);
});
