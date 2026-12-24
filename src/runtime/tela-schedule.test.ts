import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { resolveTelaSchedule } from "./tela-schedule.js";

const KNOTS_6 = "1.0,0.972973,0.923077,0.8,0.571429,0.333333,0.0";

function presetDir(t: TestContext, filename = "default.txt", body = `checkpoint=minimax_h3.safetensors\nknots=${KNOTS_6}\n`) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tela-schedule-"));
    fs.mkdirSync(path.join(root, "presets"), { recursive: true });
    fs.writeFileSync(path.join(root, "presets", filename), body);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test("explicit request steps or knots win over deployment defaults", () => {
    assert.deepEqual(resolveTelaSchedule({ steps: 8 }, {}), { steps: 8, source: "request" });
    assert.deepEqual(resolveTelaSchedule({ knots: KNOTS_6 }, {}), { steps: 6, source: "request" });
    assert.equal(resolveTelaSchedule({}, {}), undefined);
});

test("launch args override the auto-resolved preset", t => {
    const root = presetDir(t);
    const env = { COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(["--models", root, "--steps", "9"]) };
    assert.deepEqual(resolveTelaSchedule({}, env), { steps: 9, source: "launch" });
    env.COMFYUI2API_LAUNCH_TELA_ARGS = JSON.stringify(["--models", root, "--knots", KNOTS_6, "--steps", "9"]);
    assert.deepEqual(resolveTelaSchedule({}, env), { steps: 6, source: "launch" });
});

test("reads the effective default or named preset without touching the submitted request", t => {
    const root = presetDir(t);
    fs.writeFileSync(path.join(root, "presets", "fast.txt"), `knots=1.0,0.5,0.0\n`);
    const env = { COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(["--models", root, "--checkpoint", "minimax_h3.safetensors"]) };
    assert.deepEqual(resolveTelaSchedule({}, env), { steps: 6, source: "preset" });
    env.COMFYUI2API_LAUNCH_TELA_ARGS = JSON.stringify(["--models", root, "--preset", "fast"]);
    assert.deepEqual(resolveTelaSchedule({}, env), { steps: 2, source: "preset" });
    env.COMFYUI2API_LAUNCH_TELA_ARGS = "not-json";
    assert.equal(resolveTelaSchedule({}, env), undefined);
});

test("resolves presets next to the Tela binary layout", t => {
    const root = presetDir(t);
    fs.mkdirSync(path.join(root, "bin"));
    fs.mkdirSync(path.join(root, "models"));
    const env = {
        COMFYUI2API_LAUNCH_TELA_EXE: path.join(root, "bin", "tela.exe"),
        COMFYUI2API_LAUNCH_TELA_ARGS: JSON.stringify(["--models", path.join(root, "models"), "--checkpoint", "minimax_h3.safetensors"]),
    };
    assert.deepEqual(resolveTelaSchedule({}, env), { steps: 6, source: "preset" });
});
