import assert from "node:assert/strict";
import test from "node:test";

import { assertWindowsEngineEnv, configuredCommand, LaunchError, WINDOWS_ENGINE_ENV_KEYS } from "../server/local-engines.js";
import { describeTelaFailure } from "../runtime/tela-h3.js";

const programFiles = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  CommonProgramFiles: "C:\\Program Files\\Common Files",
  "CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
};

test("Tela 子进程环境补齐 ProgramFiles 系列变量并在缺失时拒绝启动", () => {
  const parent = { ...programFiles, COMFYUI2API_LAUNCH_TELA_EXE: process.execPath };
  const command = configuredCommand("tela", { device: null, vram:"auto", idleUnload: 300 }, 8765, parent);
  // 模拟白名单漏掉 PROGRAMFILES(X86) 与 COMMONPROGRAMFILES(X86)
  delete command.env["PROGRAMFILES(X86)"];
  delete command.env["COMMONPROGRAMFILES(X86)"];
  assertWindowsEngineEnv("tela", command, parent, "win32");
  for (const key of WINDOWS_ENGINE_ENV_KEYS) {
    const found = Object.keys(command.env).some(candidate => candidate.toUpperCase() === key.toUpperCase());
    assert.ok(found, `${key} 应被补齐`);
  }

  const broken = { env: { PATH: "C:\\Windows\\System32" } };
  assert.throws(() => assertWindowsEngineEnv("tela", broken, {}, "win32"), (error: unknown) =>
    error instanceof LaunchError && /cannot upgrade shared ledger gate/.test(error.message));
});

test("Tela 确定性共享准入闸门失败给出可操作诊断", () => {
  const message = describeTelaFailure("cannot upgrade shared ledger gate");
  assert.match(message, /确定性环境故障/);
  assert.match(message, /0\.5\.26/);
  assert.match(message, /请勿重复重试/);
  assert.equal(describeTelaFailure("GPU 初始化失败"), "Tela 生成失败：GPU 初始化失败");
});
