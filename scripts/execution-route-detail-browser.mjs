import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "vite";
import { createEngine } from "../src/server/engine.ts";
import { createEngineServer } from "../src/server/http.ts";
import { createModel } from "../src/models/registry.ts";
import { saveTelaPreset, telaPresetId } from "../src/workflows/tela-preset.ts";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "execution-route-details-"));
const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") } });
const server = createEngineServer(engine, { token: "detail-test" });
const source = "custom/实际子流 + 空格.json";
const preset = telaPresetId(source);
const missing = telaPresetId("custom/deleted.json");
await engine.workflows.upload("实际子流 + 空格.json", {"1":{class_type:"PrimitiveString",inputs:{value:"fixture"}},"2":{class_type:"SaveVideo",inputs:{filename_prefix:"fixture"}}});
await engine.workflows.saveConfig(source, { title: "真实的 ComfyUI 子流", description: "", fields: [], outputNodes: ["2"] });
saveTelaPreset(engine.settings, { id: preset, title: "特拉 · Tela 测试", sourceWorkflow: source,
    defaults: { size: "960x544", seed: 42, steps: 8 }, checkpoint: "fixture.safetensors",
    frameSlots: ["first_frame", "last_frame"], loras: [{ file: "motion.safetensors", strength: 0.75 }] }, []);
const standard = createModel(engine, { name: "新模型名", workflows: [source] });
const omni = createModel(engine, { name: "真实的全能模型", workflows: [source], origin: "omni",
    omni: { enabled: true, candidates: [{ workflow: preset, triggers: ["测试"], enabled: true }] } });
const makeTask = (id, route) => {
    engine.tasks.create(id, route?.engine === "tela" ? "tela:video" : "workflow", { prompt: "fixture" },
        route ? { executionRoute: { version: 1, requestedModel: "old", scenario: "multi", requestedScenario: "multi", referenceCount: 4, match: "direct", ...route } } : {});
    engine.tasks.update(id, { status: "succeeded", executor: route?.engine ?? "comfyui" });
};
makeTask("direct-tela", { requestedModel: preset, engine: "tela", workflowId: preset, workflowTitle: "历史预设标题" });
makeTask("omni-tela", { requestedModel: "以前的全能模型别名", modelId: omni.id, engine: "tela", workflowId: preset, workflowTitle: "历史预设标题", match: "llm" });
makeTask("registered-comfy", { requestedModel: "以前的模型名", modelId: standard.id, engine: "comfyui", workflowId: source, workflowTitle: "历史 Comfy 标题", match: "scene" });
makeTask("missing", { requestedModel: "已删除模型", modelId: "m-missing", engine: "tela", workflowId: missing, workflowTitle: "已删子流", match: "scene" });
makeTask("missing-comfy", { engine: "runninghub", workflowId: "custom/deleted.json", workflowTitle: "历史云流" });
makeTask("native-tela", { requestedModel: "tela-h3", engine: "tela", workflowId: "tela-h3" });
makeTask("old", null);
server.listen(0, "127.0.0.1"); await once(server, "listening");
const backend = "http://127.0.0.1:" + server.address().port;
const vite = await createServer({ configFile: path.resolve(import.meta.dirname, "../web/vite.config.ts"),
    server: { host: "127.0.0.1", port: 0, hmr: false, proxy: { "/api": backend, "/v1": backend, "/media": backend, "/health": backend } } });
await vite.listen();
let browser;
try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => localStorage.setItem("comfyui2api-token", "detail-test"));
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const origin = "http://127.0.0.1:" + vite.httpServer.address().port;
    const go = async id => page.goto(origin + "/tasks?run=" + encodeURIComponent("task:" + id));
    const route = page.getByRole("region", { name: "实际执行路线" });
    const modelLink = route.getByTitle("查看请求模型详情");
    const workflowLink = route.getByRole("link").last();
    const visible = async locator => locator.waitFor({ timeout: 60000 });
    const equalQuery = (key, value) => assert.equal(new URL(page.url()).searchParams.get(key), value);
    await go("direct-tela");
    await modelLink.click({ timeout: 60000 });
    equalQuery("preset", preset);
    const presetModal = page.getByRole("dialog", { name: "Tela 工作流详情" });
    await visible(presetModal.getByText("特拉 · Tela 测试", { exact: true }));
    await visible(presetModal.getByText("fixture.safetensors", { exact: true }));
    await presetModal.getByRole("button", { name: "编辑参数" }).click();
    const editor = page.getByRole("dialog", { name: "编辑 Tela 工作流 · 特拉 · Tela 测试" });
    await visible(editor);
    await editor.getByLabel("LoRA 1 强度").fill("0");
    await editor.getByLabel("LoRA 1 强度").blur();
    assert.equal(await page.getByRole("dialog").count(), 1, "only one dialog should own input and focus");
    await editor.getByRole("button", { name: "保存参数" }).click();
    await visible(presetModal.getByText("强度 0 · 已禁用", { exact: true }));
    await presetModal.getByRole("button", { name: "编辑参数" }).click();
    await visible(editor);
    await editor.getByLabel("LoRA 1 强度").fill("0.5");
    await editor.getByRole("button", { name: /取\s*消/ }).click();
    await visible(presetModal.getByText("强度 0 · 已禁用", { exact: true }));
    await page.reload();
    await visible(presetModal.getByText("特拉 · Tela 测试", { exact: true }));
    await visible(presetModal.getByText("强度 0 · 已禁用", { exact: true }));
    await page.goBack();
    await workflowLink.click();
    await visible(presetModal.getByText("特拉 · Tela 测试", { exact: true }));
    console.log("PASS direct Tela requested and actual links / reload / back");

    await go("omni-tela");
    await modelLink.click();
    equalQuery("model", omni.id);
    const modelInput = page.getByPlaceholder("例如：全能绘图");
    await visible(modelInput);
    await page.waitForFunction(() => document.querySelector('input[placeholder="例如：全能绘图"]')?.value === "真实的全能模型");
    await page.reload();
    await page.waitForFunction(() => document.querySelector('input[placeholder="例如：全能绘图"]')?.value === "真实的全能模型");
    console.log("PASS Omni exact model ID despite old alias / reload");

    await go("registered-comfy");
    await modelLink.click();
    equalQuery("model", standard.id);
    const modelDrawer = page.getByRole("dialog");
    await visible(modelDrawer.getByText(standard.id, { exact: true }));
    assert.equal(await modelDrawer.getByText("别名",{exact:true}).count(),0);
    assert.equal(await modelDrawer.getByPlaceholder("可选，调用时也能用").count(),0);
    await page.goBack();
    await workflowLink.click();
    await visible(page.getByText("真实的 ComfyUI 子流", { exact: true }).first());
    assert.ok(decodeURIComponent(new URL(page.url()).pathname).includes(source));
    console.log("PASS standard model drawer / exact encoded ComfyUI workflow");

    await go("missing");
    await modelLink.click();
    await visible(page.getByText("该模型已不存在或已删除", { exact: true }));
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page.goBack();
    await workflowLink.click();
    await visible(page.getByText("该 Tela 工作流已不存在或已删除", { exact: true }));
    await go("missing-comfy");
    await workflowLink.click();
    await visible(page.getByText("无法读取指定工作流", { exact: true }));
    await go("native-tela");
    await workflowLink.click();
    await visible(page.getByRole("dialog", { name: "Tela 原生模型详情" }));
    await visible(page.getByText("原生入口（非工作流预设）", { exact: true }));
    console.log("PASS explicit missing model/preset/workflow and built-in native Tela");

    // A real browser's IME events use the DevTools protocol to exercise React
    // and Ant Input's native composition handling, no model/API calls.
    await page.goto(origin + "/library?engine=tela&page=2");
    const search = page.getByPlaceholder("搜索标题、文件名或模型 ID");
    await visible(search);
    await search.fill("");
    await search.focus();
    const cdp = await page.context().newCDPSession(page);
    for (const text of ["t", "te", "te'l", "te'la"]) {
        await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
        assert.equal(await search.inputValue(), text);
        equalQuery("q", null);
        equalQuery("page", "2");
    }
    // Commit the final candidate. Chromium delivers compositionend and the final input event.
    await cdp.send("Input.insertText", { text: "特拉" });
    await page.waitForURL(url => url.searchParams.get("q") === "特拉");
    assert.equal(await search.inputValue(), "特拉");
    equalQuery("page", null);
    await visible(page.getByRole("button", { name: "特拉 · Tela 测试", exact: true }));
    await search.press("Enter");
    equalQuery("q", "特拉");
    await page.locator(".ant-input-clear-icon").click();
    await page.waitForURL(url => !url.searchParams.has("q"));
    assert.equal(await search.inputValue(), "");
    await search.fill("Tela");
    await page.waitForURL(url => url.searchParams.get("q") === "Tela");
    await page.reload();
    assert.equal(await search.inputValue(), "Tela");
    console.log("PASS native IME composition updates/final commit, Enter, clear, ordinary typing, URL reload");
    assert.deepEqual(errors, []);
    assert.equal(engine.tasks.list().length, 7);
} finally {
    await browser?.close(); await vite.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); engine.close();
    await fs.rm(root, { recursive: true, force: true });
}
