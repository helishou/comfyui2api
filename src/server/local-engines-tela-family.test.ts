import assert from "node:assert/strict";
import test from "node:test";
import { configuredCommand } from "./local-engines.js";

const executable = process.platform === "win32" ? "D:\\Tela\\bin\\tela.exe" : "/opt/tela/bin/tela";
const profile = { device: null, vram: "auto" as const, idleUnload: 300 };
const h3Args = ["--models", "D:/ComfyUIV16/ComfyUI/models", "--checkpoint", "Cobijada_H3.safetensors", "--text-encoder", "qwen3vl_32b.safetensors", "--vram-budget", "28gb"];
const magiArgs = ["--models", "D:/TelaMAGI2/models", "--checkpoint", "model.safetensors.index.json", "--text-encoder", "D:/TelaMAGI2/models/text_encoders/model.safetensors.index.json", "--turbo-vae", "D:/TelaMAGI2/models/turbo_vae/model.safetensors", "--vram-budget", "12gb", "--ram-budget", "20gb"];

test("single Tela endpoint selects H3 or MAGI-2 launch arguments by family", () => {
    const env = {
        COMFYUI2API_LAUNCH_TELA_EXE: executable,
        COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(h3Args),
        COMFYUI2API_LAUNCH_TELA_H3_ARGS: JSON.stringify(h3Args),
        COMFYUI2API_LAUNCH_TELA_MAGI2_ARGS: JSON.stringify(magiArgs),
    };
    const h3 = configuredCommand("tela", profile, 8765, env, undefined, "h3");
    const magi = configuredCommand("tela", profile, 8765, env, undefined, "magi2");
    const generic = configuredCommand("tela", profile, 8765, env);
    assert.equal(h3.executable, executable);
    assert.equal(magi.executable, executable);
    assert.equal(h3.args[h3.args.indexOf("--checkpoint") + 1], "Cobijada_H3.safetensors");
    assert.equal(h3.args[h3.args.indexOf("--text-encoder") + 1], "qwen3vl_32b.safetensors");
    assert.equal(h3.args[h3.args.indexOf("--vram-budget") + 1], "auto");
    assert.equal(h3.args[h3.args.indexOf("--ram-budget") + 1], "auto");
    assert.ok(!h3.args.includes("--turbo-vae"));
    assert.equal(magi.args[magi.args.indexOf("--checkpoint") + 1], "model.safetensors.index.json");
    assert.equal(magi.args[magi.args.indexOf("--text-encoder") + 1], "D:/TelaMAGI2/models/text_encoders/model.safetensors.index.json");
    assert.equal(magi.args[magi.args.indexOf("--vram-budget") + 1], "auto");
    assert.equal(magi.args[magi.args.indexOf("--ram-budget") + 1], "auto");
    assert.ok(magi.args.includes("--turbo-vae"));
    assert.deepEqual(generic.args, h3.args);
    assert.equal(h3.args[h3.args.indexOf("--listen") + 1], "127.0.0.1:8765");
    assert.equal(magi.args[magi.args.indexOf("--listen") + 1], "127.0.0.1:8765");
});

test("family-specific args fall back to generic Tela args when unset", () => {
    const h3Args = ["--models", "D:/ComfyUIV16/ComfyUI/models"];
    const env = {
        COMFYUI2API_LAUNCH_TELA_EXE: executable,
        COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(h3Args),
    };
    assert.deepEqual(configuredCommand("tela", profile, 8765, env, undefined, "magi2").args,
        configuredCommand("tela", profile, 8765, env).args);
});
