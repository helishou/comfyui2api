import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "vite";
import { createEngine } from "../src/server/engine.ts";
import { createEngineServer } from "../src/server/http.ts";
import { saveTelaPreset, telaPresetId } from "../src/workflows/tela-preset.ts";
import { TELA_SAMPLERS, TELA_MAGI2_SAMPLERS } from "../src/runtime/tela-options.ts";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-sampler-ui-"));
const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
const server = createEngineServer(engine, { token: "sampler-test" });
const h3 = { id: telaPresetId("custom/h3.json"), title: "H3 Sampler Fixture", sourceWorkflow: "custom/h3.json",
    defaults: { size: "960x544", seconds: 5, sampler: "er_sde" }, checkpoint: "h3.safetensors", frameSlots: [], loras: [] };
const magi = { id: "tela-magi2-preset-" + "ab".repeat(12), title: "MAGI Sampler Fixture", sourceWorkflow: "native/tela/magi2/fixture",
    family: "magi2", defaults: { size: "608x352", seconds: 5, sampler: "euler" }, checkpoint: "model.safetensors.index.json", frameSlots: [], loras: [] };
const savedH3 = saveTelaPreset(engine.settings, h3, []);
saveTelaPreset(engine.settings, magi, [savedH3]);
server.listen(0, "127.0.0.1"); await once(server, "listening");
const backend = "http://127.0.0.1:" + server.address().port;
const vite = await createServer({ configFile: path.resolve(import.meta.dirname, "../web/vite.config.ts"),
    server: { host: "127.0.0.1", port: 0, hmr: false, proxy: { "/api": backend, "/v1": backend, "/media": backend, "/health": backend } } });
await vite.listen();
let browser;
try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("comfyui2api-token", "sampler-test"));
    await page.goto("http://127.0.0.1:" + vite.httpServer.address().port + "/library?engine=tela");
    const stored = () => fetch(backend + "/api/tela-workflows", { headers: { Authorization: "Bearer sampler-test" } }).then(r => r.json());
    for (const [preset, expected] of [[h3, TELA_SAMPLERS], [magi, TELA_MAGI2_SAMPLERS]]) {
        await page.getByRole("button", { name: preset.title + "的更多操作" }).click({ timeout: 60000 });
        await page.getByRole("menuitem", { name: "预设详情 / 复制 ID", exact: true }).click();
        await page.getByRole("button", { name: "编辑参数" }).click();
        await page.getByRole("tab", { name: "生成参数" }).click();
        const select = page.getByLabel("采样器", { exact: true });
        await select.click();
        // Search is supported even outside the virtual list viewport.
        for (const name of expected) {
            await select.fill(name);
            await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").getByText(name, { exact: true }).waitFor();
        }
        if (preset.family === "magi2") {
            await select.fill("er_sde");
            assert.equal(await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").getByText("er_sde", { exact: true }).count(), 0);
        }
        await select.fill("unipc");
        await page.locator(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content").getByText("unipc", { exact: true }).click();
        await page.getByRole("button", { name: "保存参数" }).click();
        await page.getByRole("dialog", { name: "Tela 工作流详情" }).getByText("unipc", { exact: true }).waitFor();
        assert.equal((await stored()).data.find(row => row.id === preset.id).defaults.sampler, "unipc");
        await page.getByRole("button", { name: "关闭", exact: true }).click();
    }
    assert.equal(engine.tasks.list().length, 0);
    console.log("PASS H3 eleven and MAGI-2 four native samplers selectable and UniPC persists through actual UI");
} finally {
    await browser?.close(); await vite.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); engine.close();
    await fs.rm(root, { recursive: true, force: true });
}
