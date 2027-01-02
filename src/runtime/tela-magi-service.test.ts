import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { defaultTelaMagiServiceConfig, ensureTelaMagiService, ensureTelaMagiTensorMaps, isLoopbackUrl, telaMagiServeArgs, telaMagiServeEnv } from "./tela-magi-service.js";

test("MAGI-2 Tela launcher args match the verified serve profile", () => {
    const config = defaultTelaMagiServiceConfig({});
    assert.equal(config.exe, "D:\\TelaMAGI2\\AIwood-MAGI2-VOVR\\bin\\tela-next.exe");
    assert.equal(config.studioRoot, "D:\\TelaMAGI2\\AIwood-MAGI2-VOVR");
    assert.equal(config.wanArchive, "D:\\TelaMAGI2\\models\\vae\\Wan2.2_VAE.pth");
    assert.equal(config.earArchive, "D:\\TelaMAGI2\\models\\vae\\ear_vae.pyt");
    assert.equal(config.vramBudget, "12gb");
    assert.equal(config.ramBudget, "40gb");
    const args = telaMagiServeArgs({ ...config, workDir: "D:\\TelaMAGI2\\work-serve" }, 8768);
    assert.equal(args[0], "serve");
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(at("--port"), "8768");
    assert.equal(at("--models"), "D:\\TelaMAGI2\\models");
    assert.equal(at("--checkpoint"), "D:\\TelaMAGI2\\models\\diffusion_models\\model.safetensors.index.json");
    assert.equal(at("--text-encoder"), "D:\\TelaMAGI2\\models\\text_encoders\\model.safetensors.index.json");
    assert.equal(at("--tokenizer"), "D:\\TelaMAGI2\\models\\text_encoders\\tokenizer.json");
    assert.equal(at("--turbo-vae"), "D:\\TelaMAGI2\\models\\turbo_vae\\model.safetensors");
    // PyTorch ZIP archives are read through Studio tensor maps, never as raw safetensors.
    assert.equal(at("--audio-vae"), "D:\\TelaMAGI2\\AIwood-MAGI2-VOVR\\cache\\ear.tmap");
    assert.equal(at("--audio-latent-stats"), "D:\\TelaMAGI2\\models\\diffusion_models\\audio_latent_stats.safetensors");
    assert.equal(at("--video-vae"), "D:\\TelaMAGI2\\AIwood-MAGI2-VOVR\\cache\\wan.tmap");
    assert.equal(at("--vram-budget"), "12gb");
    assert.equal(at("--ram-budget"), "40gb");
    assert.ok(args.includes("--start-free"), "start-free keeps VRAM free between jobs");
    assert.equal(at("--idle-unload-seconds"), "0");
    assert.equal(at("--work-dir"), "D:\\TelaMAGI2\\work-serve");
    const env = telaMagiServeEnv(config, {});
    assert.equal(env.TELA_STUDIO_WAN, "D:\\TelaMAGI2\\models\\vae\\Wan2.2_VAE.pth");
    assert.equal(env.TELA_STUDIO_EAR, "D:\\TelaMAGI2\\models\\vae\\ear_vae.pyt");
    const custom = defaultTelaMagiServiceConfig({
        COMFYUI2API_TELA_MAGI_ROOT: "E:\\MAGI", COMFYUI2API_TELA_MAGI_VRAM: "16gb", COMFYUI2API_TELA_MAGI_RAM: "48gb",
    });
    assert.equal(custom.modelsRoot, "E:\\MAGI\\models");
    assert.equal(custom.studioRoot, "E:\\MAGI\\AIwood-MAGI2-VOVR");
    assert.equal(custom.workDir, "E:\\MAGI\\work-serve");
    assert.equal(custom.vramBudget, "16gb");
    assert.equal(custom.ramBudget, "48gb");
});

test("Studio tensor maps are generated before serving and missing scripts are reported", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tela-magi-tmap-"));
    try {
        const studioRoot = path.join(root, "studio");
        const modelsRoot = path.join(root, "models");
        const tools = path.join(studioRoot, "tools");
        const cache = path.join(studioRoot, "cache");
        fs.mkdirSync(tools, { recursive: true });
        fs.mkdirSync(cache, { recursive: true });
        const config = {
            ...defaultTelaMagiServiceConfig({}),
            studioRoot,
            modelsRoot,
            wanArchive: path.join(modelsRoot, "vae", "Wan2.2_VAE.pth"),
            earArchive: path.join(modelsRoot, "vae", "ear_vae.pyt"),
            tmapDir: cache,
        };
        assert.throws(() => ensureTelaMagiTensorMaps(config, {}), /张量映射脚本不存在/);
        fs.writeFileSync(path.join(tools, "map_vae.py"), "print('stub')\n");
        assert.throws(() => ensureTelaMagiTensorMaps(config, {}), /VAE 归档不存在/);
        fs.mkdirSync(path.dirname(config.wanArchive), { recursive: true });
        fs.writeFileSync(config.wanArchive, "PK\x03\x04");
        fs.writeFileSync(config.earArchive, "PK\x03\x04");
        assert.throws(() => ensureTelaMagiTensorMaps(config, {}), /张量映射未生成/);
        fs.writeFileSync(path.join(tools, "map_vae.py"),
            "import pathlib,sys\n" +
            "root=pathlib.Path(sys.argv[sys.argv.index('--ear-file')+1]).parents[2]\n" +
            "cache=root/'studio'/'cache'\n" +
            "(cache/'wan.tmap').write_text('{}')\n(cache/'ear.tmap').write_text('{}')\n");
        ensureTelaMagiTensorMaps(config, {});
        assert.ok(fs.existsSync(path.join(cache, "wan.tmap")));
        assert.ok(fs.existsSync(path.join(cache, "ear.tmap")));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("loopback-only autostart leaves remote service URLs alone", async () => {
    assert.equal(isLoopbackUrl("http://127.0.0.1:8768"), true);
    assert.equal(isLoopbackUrl("http://localhost:8768/v1"), true);
    assert.equal(isLoopbackUrl("http://[::1]:8768"), true);
    assert.equal(isLoopbackUrl("http://192.168.1.20:8768"), false);
    assert.equal(isLoopbackUrl("https://magi.example.com"), false);
    const missingExe = { ...defaultTelaMagiServiceConfig({}), exe: "Z:\\no-such-tela-next.exe" };
    await ensureTelaMagiService("https://magi.example.com", { config: missingExe, pollMs: 5 });
    await assert.rejects(ensureTelaMagiService("http://127.0.0.1:1", { config: missingExe, pollMs: 5 }), /可执行文件不存在/);
});

test("healthy local MAGI-2 endpoint is reused without spawning", async () => {
    const server = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(req.url === "/health" ? JSON.stringify({ ok: true, ready: true, version: "0.6.3" }) : "{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
        const missingExe = { ...defaultTelaMagiServiceConfig({}), exe: "Z:\\no-such-tela-next.exe" };
        await ensureTelaMagiService(`http://127.0.0.1:${port}/v1`, { config: missingExe, pollMs: 5 });
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
