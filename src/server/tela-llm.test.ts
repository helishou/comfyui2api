import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { clearCompileCache, writeLlmSettings } from "./llm.js";
import { applyTelaLlm } from "./tela-llm.js";
import { normalizeTelaLlm, type TelaPreset } from "../workflows/tela-preset.js";

test("normalizeTelaLlm 放行 MAGI-2 官方格式并拒绝未知格式", () => {
    for (const promptFormat of ["magi2-t2v", "magi2-i2v", "magi2-r2v", "magi2-guide"] as const) {
        assert.equal(normalizeTelaLlm({ enabled: true, promptFormat }).promptFormat, promptFormat);
    }
    assert.equal(normalizeTelaLlm({ enabled: true, promptFormat: "ref2va" }).promptFormat, "ref2va");
    assert.throws(() => normalizeTelaLlm({ enabled: true, promptFormat: "magi2-unknown" }), /提示词格式无效/);
});

const R2V_TEXT = [
    "Overview: A quiet dragon palace chamber.",
    "References: ref_1 is the scene plate for the chamber.",
    "Timeline: 00:00.0-00:01.0 soft cyan light drifts across the bed.",
    "Sound and text: N/A",
    "Continuity: Single continuous shot.",
].join("\n");

async function fakeUpstream(reply: (system: string, user: string) => string) {
    const calls: Array<{ system: string; user: string; model: unknown }> = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", chunk => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
            const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: string }> : [];
            const system = messages.find(m => m.role === "system")?.content ?? "";
            const user = messages.find(m => m.role === "user")?.content ?? "";
            const json = (status: number, payload: unknown) => {
                const text = JSON.stringify(payload);
                res.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                res.end(text);
            };
            if (new URL(req.url ?? "/", "http://127.0.0.1").pathname === "/v1/models")
                return json(200, { object: "list", data: [{ id: "mock-llm" }] });
            calls.push({ system, user, model: body.model });
            return json(200, { choices: [{ message: { role: "assistant", content: reply(system, user) } }] });
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        calls,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}

async function boot(reply: (system: string, user: string) => string) {
    clearCompileCache();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-tela-llm-"));
    const upstream = await fakeUpstream(reply);
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: upstream.url });
    const server = createEngineServer(engine, { token: "secret", syncTimeoutMs: 3_000 });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await fetch(`${base}/api/text-channels`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer secret" },
        body: JSON.stringify({ name: "本地LLM", baseUrl: upstream.url, apiKey: "sk-x", models: ["mock-llm", "other-llm"] }),
    });
    const preset: TelaPreset = {
        id: "tela-magi2-preset-32151b5a5f3dd45fd513f9d0",
        title: "MAGI-2 INT4 ConvRot · Tela",
        sourceWorkflow: "AIwood-MAGI2/model.safetensors.index.json",
        family: "magi2",
        defaults: { size: "608x352", seconds: 1, steps: 8, fps: 12.5 },
        checkpoint: "model.safetensors.index.json",
        loras: [],
        llm: { enabled: true, model: "mock-llm", promptFormat: "magi2-r2v", reasoningEffort: "off", timeoutMs: 12000, maxOutputTokens: 8192 },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    };
    return {
        engine,
        preset,
        upstream,
        close: async () => {
            engine.close();
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
            await upstream.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

test("MAGI-2 Tela 预设用官方 R2V 格式编译，并带上参考素材数量元数据", async t => {
    const ctx = await boot(() => JSON.stringify({ prompt: R2V_TEXT, params: {}, notes: "转为 MAGI-2 本地 R2V" }));
    t.after(ctx.close);
    const input = { prompt: "<Picture 1> 场景板，<Picture 2> 慕璃，缓慢推镜", seconds: 1 };
    const result = await applyTelaLlm(ctx.engine, ctx.preset, input,
        { input, media: { images: 2, videos: 0, audios: 0, firstFrame: 0, lastFrame: 0 } });
    assert.equal(result.body.prompt, R2V_TEXT);
    assert.equal(result.report?.promptBefore, input.prompt);
    assert.equal(result.report?.promptAfter, R2V_TEXT);
    assert.ok(ctx.upstream.calls.length >= 1);
    assert.match(ctx.upstream.calls[0].system, /MAGI-2/);
    assert.match(ctx.upstream.calls[0].system, /ref_1/);
    assert.match(ctx.upstream.calls[0].user, /"images":2/);
    assert.match(ctx.upstream.calls[0].user, /"seconds":1/);
});

test("MAGI-2 解析引用超出实际参考素材数量时拒绝覆盖原提示词", async t => {
    const ctx = await boot(() => JSON.stringify({ prompt: R2V_TEXT.replace("ref_1", "ref_9"), params: {}, notes: "" }));
    t.after(ctx.close);
    const input = { prompt: "<Picture 1> 场景板", seconds: 1 };
    const result = await applyTelaLlm(ctx.engine, ctx.preset, input,
        { input, media: { images: 1, videos: 0, audios: 0, firstFrame: 0, lastFrame: 0 } });
    assert.equal(result.body.prompt, input.prompt);
    assert.match(String(result.report?.error), /参考组编号超出实际素材数量/);
});

test("Tela 前置解析使用动态全局默认，单独指定的模型不受全局设置影响", async t => {
    const ctx = await boot(() => JSON.stringify({ prompt: R2V_TEXT, params: {}, notes: "" }));
    t.after(ctx.close);
    const input = { prompt: "<Picture 1> 场景板", seconds: 1 };
    const options = { input, media: { images: 1, videos: 0, audios: 0, firstFrame: 0, lastFrame: 0 } };
    const inherited = { ...ctx.preset, llm: normalizeTelaLlm({ ...ctx.preset.llm, model: "" }) };
    assert.equal(inherited.llm.model, undefined);
    writeLlmSettings(ctx.engine, { defaultModel: "mock-llm" });
    await applyTelaLlm(ctx.engine, inherited, input, options);
    assert.equal(ctx.upstream.calls.at(-1)?.model, "mock-llm");
    writeLlmSettings(ctx.engine, { defaultModel: "other-llm" });
    // Same prompt should not reuse a cached result from the former default.
    await applyTelaLlm(ctx.engine, inherited, input, options);
    assert.equal(ctx.upstream.calls.at(-1)?.model, "other-llm");
    assert.equal(ctx.upstream.calls.length, 2);
    await applyTelaLlm(ctx.engine, ctx.preset, input, { ...options, noCache: true });
    assert.equal(ctx.upstream.calls.at(-1)?.model, "mock-llm");
});
