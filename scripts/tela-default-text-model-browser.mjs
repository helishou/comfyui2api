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
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-default-model-ui-"));
const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
const server = createEngineServer(engine, { token: "default-model-test" });
const h3 = { id: telaPresetId("custom/h3.json"), title: "H3 Sampler Fixture", sourceWorkflow: "custom/h3.json",
    defaults: { size: "960x544", seconds: 5, sampler: "er_sde" }, checkpoint: "h3.safetensors", llm: { enabled: true, model: "Mock::model-a" }, frameSlots: [], loras: [] };
const magi = { id: "tela-magi2-preset-" + "ab".repeat(12), title: "MAGI Sampler Fixture", sourceWorkflow: "native/tela/magi2/fixture",
    family: "magi2", defaults: { size: "608x352", seconds: 5, sampler: "euler" }, checkpoint: "model.safetensors.index.json", llm: { enabled: true, model: "Mock::model-a" }, frameSlots: [], loras: [] };
const savedH3 = saveTelaPreset(engine.settings, h3, []);
saveTelaPreset(engine.settings, magi, [savedH3]);
server.listen(0, "127.0.0.1"); await once(server, "listening");
const backend = "http://127.0.0.1:" + server.address().port;
const call = async (endpoint, method, body) => {
    const response = await fetch(backend + endpoint, { method, headers: { Authorization: "Bearer default-model-test", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
};
await call("/api/text-channels", "POST", { name: "Mock", baseUrl: "http://127.0.0.1:1/v1", models: ["model-a", "model-b"] });
await call("/api/llm", "PUT", { defaultModel: "Mock::model-b" });
const vite = await createServer({ configFile: path.resolve(import.meta.dirname, "../web/vite.config.ts"),
    server: { host: "127.0.0.1", port: 0, hmr: false, proxy: { "/api": backend, "/v1": backend, "/media": backend, "/health": backend } } });
await vite.listen();
let browser;
try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("comfyui2api-token", "default-model-test"));
    await page.goto("http://127.0.0.1:" + vite.httpServer.address().port + "/library?engine=tela");
    const stored = () => fetch(backend + "/api/tela-workflows", { headers: { Authorization: "Bearer default-model-test" } }).then(r => r.json());
    const open = async preset => {
        await page.getByRole("button", { name: preset.title + "的更多操作" }).click({ timeout: 60000 });
        await page.getByRole("menuitem", { name: "预设详情 / 复制 ID", exact: true }).click();
        await page.getByRole("button", { name: "编辑参数" }).click();
        await page.getByRole("tab", { name: "LLM 前置解析" }).click();
    };
    for (const preset of [h3, magi]) {
        await open(preset);
        const select = page.getByLabel("文字模型", { exact: true });
        await select.click();
        await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").getByText("使用默认文字模型（model-b（Mock））", { exact: true }).click();
        await page.getByRole("button", { name: "保存参数" }).click();
        await page.getByRole("dialog", { name: "Tela 工作流详情" }).waitFor();
        assert.equal((await stored()).data.find(row => row.id === preset.id).llm.model, undefined);
        await page.getByRole("button", { name: "关闭", exact: true }).click();
    }
    await call("/api/llm", "PUT", { defaultModel: "Mock::model-a" });
    await open(magi);
    await page.getByRole("dialog").getByText("使用默认文字模型（model-a（Mock））", { exact: true }).waitFor();
    assert.equal((await stored()).data.find(row => row.id === magi.id).llm.model, undefined);
    assert.equal(engine.tasks.list().length, 0);
    console.log("PASS H3 and MAGI-2 default text model selection clears override and follows updated global selection");
} finally {
    await browser?.close(); await vite.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); engine.close();
    await fs.rm(root, { recursive: true, force: true });
}
