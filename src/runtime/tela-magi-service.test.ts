import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { defaultTelaMagiServiceConfig, ensureTelaMagiService, ensureTelaMagiTensorMaps, isLoopbackUrl, telaMagiServeArgs, telaMagiServeEnv, telaMagiVaeBindings, telaMagiWindowLogOffset, telaMagiWindowPlanSince } from "./tela-magi-service.js";

const safetensors = (body = 384) => {
    const header = Buffer.from('{"conv1.bias":{"dtype":"F32","shape":[96],"data_offsets":[0,384]}}', "utf8");
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(header.length));
    return Buffer.concat([len, header, Buffer.alloc(body)]);
};

test("MAGI-2 Tela launcher uses the official 0.6.4 binary and safetensors VAEs", t => {
    const config = defaultTelaMagiServiceConfig({});
    assert.equal(config.exe, "D:\\Tela\\bin\\tela.exe");
    assert.equal(config.wanArchive, path.join("D:\\TelaMAGI2", "models", "vae", "Wan2.2_VAE.pth"));
    assert.equal(config.earArchive, path.join("D:\\TelaMAGI2", "models", "vae", "ear_vae.pyt"));
    assert.equal(config.vramBudget, "auto");
    assert.equal(config.ramBudget, "auto");
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "magi-launch-"));
    t.after(() => fs.rmSync(fixture, {recursive:true,force:true}));
    const local = defaultTelaMagiServiceConfig({COMFYUI2API_TELA_MAGI_ROOT:fixture});
    fs.mkdirSync(path.dirname(local.wanArchive),{recursive:true});
    fs.writeFileSync(local.wanArchive,safetensors());
    fs.writeFileSync(local.earArchive,safetensors());
    const args = telaMagiServeArgs(local, 8768);
    assert.equal(args[0], "serve");
    const at = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(at("--port"), "8768");
    assert.equal(at("--models"), path.join(fixture, "models"));
    assert.equal(at("--checkpoint"), path.join(fixture, "models", "diffusion_models", "model.safetensors.index.json"));
    assert.equal(at("--text-encoder"), path.join(fixture, "models", "text_encoders", "model.safetensors.index.json"));
    assert.equal(at("--tokenizer"), path.join(fixture, "models", "text_encoders", "tokenizer.json"));
    assert.equal(at("--turbo-vae"), path.join(fixture, "models", "turbo_vae", "model.safetensors"));
    assert.equal(at("--audio-vae"), local.earArchive);
    assert.equal(at("--audio-latent-stats"), path.join(fixture, "models", "diffusion_models", "audio_latent_stats.safetensors"));
    assert.equal(at("--video-vae"), local.wanArchive);
    assert.equal(at("--vram-budget"), "auto");
    assert.equal(at("--ram-budget"), "auto");
    assert.equal(at("--spark"), "on");
    assert.ok(!args.includes("--step-cache"));
    assert.ok(args.includes("--start-free"), "start-free keeps VRAM free between jobs");
    assert.equal(at("--idle-unload-seconds"), "0");
    assert.equal(at("--work-dir"), path.join(fixture, "work-serve"));
    const env = telaMagiServeEnv(config, {});
    assert.equal(env.TELA_STUDIO_WAN, undefined);
    assert.equal(env.TELA_STUDIO_EAR, undefined);
    const custom = defaultTelaMagiServiceConfig({
        COMFYUI2API_TELA_MAGI_ROOT: "E:\\MAGI", COMFYUI2API_TELA_VRAM_BUDGET: "16gb", COMFYUI2API_TELA_RAM_BUDGET: "48gb",
    });
    assert.equal(custom.modelsRoot, path.join("E:\\MAGI", "models"));
    assert.equal(custom.workDir, path.join("E:\\MAGI", "work-serve"));
    assert.equal(custom.vramBudget, "16gb");
    assert.equal(custom.ramBudget, "48gb");
});

test("legacy PyTorch ZIP VAEs are rejected with a conversion hint", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tela-magi-vae-"));
    try {
        const config = {
            ...defaultTelaMagiServiceConfig({}),
            modelsRoot: path.join(root, "models"),
            wanArchive: path.join(root, "models", "vae", "Wan2.2_VAE.pth"),
            earArchive: path.join(root, "models", "vae", "ear_vae.pyt"),
        };
        fs.mkdirSync(path.dirname(config.wanArchive), { recursive: true });
        fs.writeFileSync(config.wanArchive, safetensors());
        fs.writeFileSync(config.earArchive, "PK\x03\x04\x00\x00\x08\x08");
        assert.throws(() => telaMagiVaeBindings(config), /safetensors.*convert-tela-vae\.py/);
        assert.throws(() => ensureTelaMagiTensorMaps(config), /safetensors.*convert-tela-vae\.py/);
        fs.writeFileSync(config.earArchive, safetensors());
        const bindings = telaMagiVaeBindings(config);
        assert.equal(bindings.videoVae, config.wanArchive);
        assert.equal(bindings.audioVae, config.earArchive);
        assert.equal(bindings.tensorMapsNeeded, false);
        assert.deepEqual(bindings.env, {});
        ensureTelaMagiTensorMaps(config);
        const args = telaMagiServeArgs(config, 8768);
        assert.equal(args[args.indexOf("--video-vae") + 1], config.wanArchive);
        assert.equal(args[args.indexOf("--audio-vae") + 1], config.earArchive);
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
    const missingExe = { ...defaultTelaMagiServiceConfig({}), exe: "Z:\\no-such-tela.exe" };
    await ensureTelaMagiService("https://magi.example.com", { config: missingExe, pollMs: 5 });
    await assert.rejects(ensureTelaMagiService("http://127.0.0.1:1", { config: missingExe, pollMs: 5 }), /可执行文件不存在/);
});

test("healthy local MAGI-2 endpoint is reused without spawning", async () => {
    const server = http.createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(req.url === "/health" ? JSON.stringify({ ok: true, ready: true, version: "0.6.4" }) : "{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    try {
        const missingExe = { ...defaultTelaMagiServiceConfig({}), exe: "Z:\\no-such-tela.exe" };
        await ensureTelaMagiService(`http://127.0.0.1:${port}/v1`, { config: missingExe, pollMs: 5 });
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});


test("window log observation is bounded and absence is unknown, never inferred single-window", t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"magi-window-"));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const config=defaultTelaMagiServiceConfig({COMFYUI2API_TELA_MAGI_ROOT:root});
    assert.equal(telaMagiWindowLogOffset(config),undefined);
    fs.writeFileSync(config.logFile,"old window auto-windowed total_t=12 -> win_t=7 windows=2 est_single_mb=40000\n");
    const offset=telaMagiWindowLogOffset(config)!;
    fs.appendFileSync(config.logFile,"unrelated progress\n");
    assert.equal(telaMagiWindowPlanSince(config,offset),undefined);
    fs.appendFileSync(config.logFile,"window auto-windowed total_t=17 -> win_t=7 windows=3 est_single_mb=41000\n");
    assert.deepEqual(telaMagiWindowPlanSince(config,offset),{source:"runtime_log",totalT:17,windowT:7,windows:3,estimatedSingleMiB:41000});
    fs.truncateSync(config.logFile,0);
    assert.equal(telaMagiWindowPlanSince(config,offset),undefined);
    fs.truncateSync(config.logFile,2*1024*1024);
    assert.equal(telaMagiWindowPlanSince(config,0),undefined);
});
