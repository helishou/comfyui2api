import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "vite";
import { createEngine } from "../src/server/engine.ts";
import { createEngineServer } from "../src/server/http.ts";
import { saveTelaPreset, telaPresetId } from "../src/workflows/tela-preset.ts";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-copy-ui-"));
const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
const server = createEngineServer(engine, { token: "copy-test" });
const name = "custom/原始.json", preset = telaPresetId(name);
saveTelaPreset(engine.settings, { id: preset, title: "测试 Tela", sourceWorkflow: name,
    defaults: { size: "960x544", seed: 42, steps: 8 }, checkpoint: "fixture.safetensors",
    frameSlots: ["first_frame", "last_frame"], loras: [{ file: "motion.safetensors", strength: 0.75 }] }, []);
server.listen(0, "127.0.0.1"); await once(server, "listening");
const backend = "http://127.0.0.1:" + server.address().port;
const vite = await createServer({ configFile: path.resolve(import.meta.dirname, "../web/vite.config.ts"),
    server: { host: "127.0.0.1", port: 0, hmr: false, proxy: { "/api": backend, "/v1": backend, "/media": backend, "/health": backend } } });
await vite.listen();
let browser;
try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("comfyui2api-token", "copy-test"));
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto("http://127.0.0.1:" + vite.httpServer.address().port + "/library?engine=tela");
    const more = page.getByRole("button", { name: "测试 Tela的更多操作" });
    await more.click({ timeout: 60000 });
    await page.getByText("复制工作流", { exact: true }).click();
    const modal = page.getByRole("dialog");
    await modal.getByLabel("新标题").fill("独立副本");
    assert.equal(await modal.getByLabel("新文件名").count(), 0);
    await modal.getByRole("button", { name: /^复\s*制$/ }).click();
    await page.getByRole("button", { name: "独立副本的更多操作" }).waitFor();
    const list = (await (await fetch(backend + "/api/tela-workflows", { headers: { Authorization: "Bearer copy-test" } })).json()).data;
    assert.equal(list.length, 2);
    const copy = list.find(item => item.title === "独立副本");
    const original = list.find(item => item.id === preset);
    assert.notEqual(copy.id, original.id);
    assert.deepEqual(copy.defaults, original.defaults);
    assert.deepEqual(copy.frameSlots, original.frameSlots);
    assert.deepEqual(copy.loras, original.loras);
    assert.equal(copy.checkpoint, original.checkpoint);
    await page.reload();
    await page.getByRole("button", { name: "独立副本的更多操作" }).waitFor();
    assert.equal(engine.tasks.list().length, 0);
    assert.deepEqual(errors, []);
    console.log("PASS actual library browser + SQLite / duplicate API, offline Tela, distinct ID, all parameters, reload");
} finally {
    await browser?.close(); await vite.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); engine.close();
    await fs.rm(root, { recursive: true, force: true });
}
