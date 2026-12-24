import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { engineConsoleTail as tail, nativeConsoleSpec } from "./local-engine-console.js";

test("reads a bounded UTF-8 tail; never leaks partial credentials at either boundary", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-console-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dir = path.join(root, "engine-logs");
    const file = path.join(dir, "tela.log");
    const read = (known: string | null = null) => tail(root, "tela", known, true, false, ["sensitive_value"]);
    assert.equal((await read()).available, false);
    await fs.mkdir(dir);
    await fs.writeFile(file, "SECRET="+"w".repeat(67_000)+"\n"+Array.from({length:430},(_,i)=>"line"+i).join("\n")+"\n进度 1%\r进度 2%\rERROR: 模型加载失败\nAuthorization: Bearer hidden123\nraw sensitive_value\n未写完的行");
    const page = await read();
    assert.equal(page.clipped, true); assert.equal(page.lines?.length, 400); assert.equal(page.incomplete, true);
    assert.ok(page.lines?.includes("进度 2%")); assert.ok(page.lines?.includes("ERROR: 模型加载失败"));
    assert.doesNotMatch(JSON.stringify(page), /sensitive_value|hidden123|未写完|wwww/);
    assert.equal((await read(page.revision)).unchanged, true);
    await fs.appendFile(file, "，现在写完\n");
    assert.equal((await read(page.revision)).lines?.at(-1),"未写完的行，现在写完");
    await fs.writeFile(file, "new run\n");
    assert.deepEqual((await read(page.revision)).lines, ["new run"]);
    assert.equal((await tail(root, "comfyui", null, false, false)).available, false);
    if (process.platform !== "win32") {
        await fs.symlink(file,path.join(dir,"comfyui.log"));
        assert.equal((await tail(root, "comfyui", null, false, false)).available, false);
        await fs.unlink(path.join(dir, "comfyui.log")); await fs.link(file,path.join(dir,"comfyui.log"));
        assert.equal((await tail(root, "comfyui", null, false, false)).available, false);
        await fs.rename(dir, dir + "-original"); await fs.symlink(dir + "-original", dir, "dir");
        assert.equal((await read()).available, false);
    }
});

test("keeps model paths and API-key notices visible while hiding credentials", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "engine-console-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const dir = path.join(root, "engine-logs");
    await fs.mkdir(dir);
    const visible = [
        "serve API key required on /v1/* routes",
        "model text_encoder=D:/Tela/models\\text_encoders\\qwen3vl_32b_minimax_h3_ultra_uncensored_heretic_int8_convrot.safetensors [explicit]",
        "model lora=D:/ComfyUIV16/ComfyUI/models/loras/Minimax/pika_h3_flex_ref2va_v1_bf16.safetensors [path]",
    ];
    const hidden = [
        "Authorization: Bearer hidden123",
        "api_key=sk-abcdefgh12345678",
        "raw private_value",
    ];
    await fs.writeFile(path.join(dir, "tela.log"), [...visible, ...hidden].join("\n") + "\n");
    const page = await tail(root, "tela", null, true, false, ["private_value"]);
    assert.deepEqual(page.lines, [...visible, ...hidden.map(() => "[敏感内容已隐藏]")]);
});

test("native Windows desktop launch uses a constant no-profile helper and separate directory data", () => {
    const env = {SystemRoot: "C:\\Windows", SESSIONNAME:"Console", TELA_API_KEY:"do-not-pass"};
    const a = nativeConsoleSpec("D:\\模型 & 数据", env, "win32")!;
    const b = nativeConsoleSpec("E:\\other", env, "win32")!;
    assert.deepEqual(a.args,b.args); assert.ok(!a.args.join(" ").includes("D:\\"));
    assert.match(a.exe,/^C:\\Windows\\System32\\/); assert.match(a.args.at(-1)!, /'-?\/D'/);
    assert.equal(a.env.ENGINE_CONSOLE_DIRECTORY,"D:\\模型 & 数据");
    assert.ok(!("TELA_API_KEY" in a.env)); assert.equal(nativeConsoleSpec("\\\\fileserver\\folder", env, "win32"), null);
    assert.equal(nativeConsoleSpec("D:\\模型", {...env, SESSIONNAME:"Services"}, "win32"), null);
    assert.equal(nativeConsoleSpec("/tmp", env, "linux"), null);
});
