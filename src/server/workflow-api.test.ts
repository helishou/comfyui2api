import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { standardRoleEdit } from "../../web/src/lib/workflow-draft.js";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

async function startFakeComfy() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const json = (body: unknown) => {
            const text = JSON.stringify(body);
            res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
            res.end(text);
        };
        req.resume();
        if (url.pathname === "/system_stats") return json({system:{},devices:[]});
        if (url.pathname === "/prompt") return json({ prompt_id: "p1" });
        if (url.pathname.startsWith("/history")) return json({ p1: { outputs: { "1": { images: [{ filename: "o.png", subfolder: "", type: "output" }] } }, status: { status_str: "success", completed: true } } });
        if (url.pathname === "/view") { res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) }); return res.end(PNG); }
        return json({});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function pipeWorkflow() {
    return { "1": { class_type: "SaveImage", inputs: { filename_prefix: "out" } } };
}

test("控制台与工作流管理面：列表/详情/改配置/运行/任务/删除", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-console-"));
    const comfy = await startFakeComfy();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { token: "secret", syncTimeoutMs: 30_000 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    const call = (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), authorization: "Bearer secret", ...(init.headers ?? {}) } });

    try {
        // 控制台页面免鉴权
        const page = await fetch(`${base}/`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get("content-type") ?? "", /text\/html/);
        assert.match(await page.text(), /(?:comfyui2api 控制台|<title>Media2API(?:[^<]*)<\/title>)/i);

        // 上传一个工作流
        const uploaded = await call("/api/workflows", { method: "POST", body: JSON.stringify({ name: "pipe.json", workflow: pipeWorkflow() }) });
        assert.equal(uploaded.status, 201);
        const uploadedBody = await uploaded.json() as { name: string };
        assert.equal(uploadedBody.name, "custom/pipe.json", "上传的工作流按约定落在 custom/ 下");
        const name = uploadedBody.name;

        const list = await call("/api/workflows");
        const listBody = await list.json() as { data: Array<{ name: string; config: unknown }> };
        assert.ok(listBody.data.some((item) => item.name === name));

        const detail = await call(`/api/workflows/${name}`);
        assert.equal(detail.status, 200);
        const detailBody = await detail.json() as { workflow: Record<string, unknown>; config: { title: string; fields: unknown[] } };
        assert.ok(detailBody.workflow["1"], "详情必须带工作流图");
        assert.deepEqual(detailBody.config.fields, []);
        assert.ok(Array.isArray((detailBody as unknown as { imageInputCounts: unknown }).imageInputCounts), "详情带 imageInputCounts，前端据此过滤参考图选择");

        // 改标题（画布"双击重命名"走这条）
        const renamed = await call(`/api/workflows/${name}/title`, { method: "PUT", body: JSON.stringify({ title: "改名·中文" }) });
        assert.equal(renamed.status, 200);
        assert.equal((await renamed.json() as { title: string }).title, "改名·中文");
        const renamedDetail = await (await call(`/api/workflows/${name}`)).json() as { config: { title: string } };
        assert.equal(renamedDetail.config.title, "改名·中文");

        // 节点清单：字段编辑器和输出节点选择器靠它
        const nodes = await (await call(`/api/workflows/${name}/nodes`)).json() as { nodes: Array<{ id: string; classType: string; outputLike: boolean; inputs: Array<{ name: string; type: string }> }> };
        assert.equal(nodes.nodes.length, 1);
        assert.equal(nodes.nodes[0].classType, "SaveImage");
        assert.equal(nodes.nodes[0].outputLike, true, "Save* 类要标成输出节点");
        assert.deepEqual(nodes.nodes[0].inputs.map((input) => input.name), ["filename_prefix"]);

        // combo 选项：假 ComfyUI 的 /object_info 为空，接口仍须回 {options:{}}
        const combos = await (await call(`/api/workflows/${name}/combo-options`)).json() as { options: Record<string, unknown> };
        assert.deepEqual(combos.options, {});

        // 改配置（标题 + 字段表 + 输出节点）
        const saved = await call(`/api/workflows/${name}/config`, {
            method: "PUT",
            body: JSON.stringify({
                title: "管线", operation: "t2i", outputNodes: ["1"],
                fields: [{ id: "prompt", node: "1", input: "text", name: "提示词", type: "text", isPrompt: true }],
            }),
        });
        assert.equal(saved.status, 200);
        const afterSave = await (await call(`/api/workflows/${name}`)).json() as { config: { title: string; outputNodes: string[]; fields: Array<{ id: string }> } };
        assert.equal(afterSave.config.title, "管线");
        assert.deepEqual(afterSave.config.outputNodes, ["1"]);
        assert.deepEqual(afterSave.config.fields.map((field) => field.id), ["prompt"]);

        // 跑一次 → 任务 → 产物
        const started = await call(`/api/workflows/${name}/run`, { method: "POST", body: JSON.stringify({ fields: { prompt: "一只猫" } }) });
        assert.equal(started.status, 200);
        const { taskId } = await started.json() as { taskId: string };

        let task: { status: string; media: Array<{ url: string }> } | null = null;
        for (let i = 0; i < 120; i++) {
            const poll = await call(`/api/tasks/${taskId}`);
            assert.equal(poll.status, 200);
            const state = await poll.json() as { status: string; media: Array<{ url: string }> };
            if (["succeeded", "failed"].includes(state.status)) { task = state; break; }
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        assert.equal(task?.status, "succeeded", `任务应收尾：${JSON.stringify(task)}`);
        assert.ok(task?.media.length, "任务详情必须带产物");

        const tasks = await (await call("/api/tasks?limit=5")).json() as { data: Array<{ id: string }> };
        assert.ok(tasks.data.some((item) => item.id === taskId));

        // 回捞：已成功的任务只回 noop，不重复接回；不存在的任务回 404。
        const noopReclaim = await call(`/api/tasks/${taskId}/reclaim`, { method: "POST" });
        assert.equal(noopReclaim.status, 200);
        assert.equal((await noopReclaim.json() as { reclaim?: { status?: string } }).reclaim?.status, "noop");
        const missingReclaim = await call("/api/tasks/not-a-task/reclaim", { method: "POST" });
        assert.equal(missingReclaim.status, 404);

        // 删除
        assert.equal((await call(`/api/workflows/${name}`, { method: "DELETE" })).status, 200);
        const afterDelete = await (await call("/api/workflows")).json() as { data: Array<{ name: string }> };
        assert.equal(afterDelete.data.some((item) => item.name === name), false);
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("改配置是合并而不是覆盖：客户端没带的键必须原样保留", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-merge-"));
    const comfy = await startFakeComfy();
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: comfy.url });
    const server = createEngineServer(engine, { token: "secret" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), authorization: "Bearer secret", ...(init.headers ?? {}) } });

    try {
        const uploaded = await call("/api/workflows", { method: "POST", body: JSON.stringify({ name: "merge.json", workflow: pipeWorkflow() }) });
        const name = ((await uploaded.json()) as { name: string }).name;

        // 画布写进来的完整配置（含引擎 UI 不编辑的键）
        await call(`/api/workflows/${name}/config`, {
            method: "PUT",
            body: JSON.stringify({
                title: "带全部键", operation: "t2i", backend: "comfyui", description: "d",
                fields: [{ id: "p", node: "1", input: "text", name: "提示词", type: "text", isPrompt: true, randomEnabled: true }],
                mediaInputs: { cover: "x" }, miniCards: { k: 1 }, runningHubProfileId: "p1", runTarget: "cloud", outputNodes: ["1"],
            }),
        });

        // 引擎 UI 只发自己能编辑的部分
        await call(`/api/workflows/${name}/config`, {
            method: "PUT",
            body: JSON.stringify({ title: "只改标题", fields: [{ id: "p", node: "1", input: "text", name: "提示词", type: "text", isPrompt: true, randomEnabled: true }] }),
        });

        const detail = (await (await call(`/api/workflows/${name}`)).json()) as { config: Record<string, unknown> };
        assert.equal(detail.config.title, "只改标题");
        assert.deepEqual(detail.config.mediaInputs, { cover: "x" }, "mediaInputs 不能被引擎 UI 清掉");
        assert.deepEqual(detail.config.miniCards, { k: 1 }, "miniCards 不能被引擎 UI 清掉");
        assert.equal(detail.config.runningHubProfileId, "p1", "云端档案绑定不能被清掉");
        assert.equal(detail.config.runTarget, "cloud");
        assert.equal((detail.config.fields as Array<{ randomEnabled?: boolean }>)[0].randomEnabled, true, "字段里的未知键也要保住");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await comfy.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("工作流角色：旧客户端省略时继承，控制台清除后不会保存回旧角色", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-clear-role-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:1" });
    const server = createEngineServer(engine, { token: "secret" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const saved = await engine.workflows.upload("role.json", pipeWorkflow());
        const detailUrl = `${base}/api/workflows/${encodeURIComponent(saved.name)}`;
        const headers = { "content-type": "application/json", authorization: "Bearer secret" };
        const field = { id: "custom_caption", node: "1", input: "filename_prefix", name: "字幕", type: "text" };
        const put = async (editedField: typeof field & { role?: string | null }) => {
            const response = await fetch(`${detailUrl}/config`, { method: "PUT", headers, body: JSON.stringify({ fields: [editedField] }) });
            assert.equal(response.status, 200);
            return (await (await fetch(detailUrl, { headers })).json() as { config: { fields: Array<{ role?: string }> } }).config.fields[0];
        };
        assert.equal((await put({ ...field, role: "prompt" })).role, "prompt");
        assert.equal((await put({ ...field, name: "改名" })).role, "prompt");
        assert.equal((await put({ ...field, ...standardRoleEdit(undefined) })).role, undefined);
        assert.equal((await put({ ...field, name: "再次改名" })).role, undefined);
        assert.equal((await put({ ...field, ...standardRoleEdit("prompt") })).role, "prompt");
        assert.equal((await put({ ...field, role: null })).role, undefined);
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("复制工作流：带图、字段配置和布局；同名自动顺延，云端绑定与来源不跟随副本", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-copy-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:1" });
    const server = createEngineServer(engine, { token: "secret" });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const headers = { "content-type": "application/json", authorization: "Bearer secret" };
    const post = (pathname: string, body: unknown) => fetch(`${base}${pathname}`, { method: "POST", headers, body: JSON.stringify(body) });
    try {
        const saved = await engine.workflows.upload("海螺 展开流.json", pipeWorkflow());
        await engine.workflows.saveConfig(saved.name, {
            title: "海螺 · 展开流", backend: "comfyui", operation: "t2v", description: "d",
            fields: [{ id: "prompt", node: "1", input: "text", name: "提示词", type: "text", isPrompt: true }],
            outputNodes: ["1"], mediaInputs: { cover: "x" }, runTarget: "cloud", runningHubProfileId: "cloud-profile-1",
        });
        await engine.workflows.saveLayout(saved.name, { "1": { x: 10, y: 20, w: 200, h: 100 } });

        const first = await post(`/api/workflows/${encodeURIComponent(saved.name)}/duplicate`, {});
        assert.equal(first.status, 201);
        const copy = await first.json() as { name: string; title: string };
        assert.equal(copy.name, "custom/海螺 展开流 副本.json");
        assert.equal(copy.title, "海螺 · 展开流 副本");
        const detail = await engine.workflows.get(copy.name);
        assert.deepEqual(detail.workflow, pipeWorkflow(), "图要原样复制");
        assert.deepEqual(detail.config.fields.map(f => f.id), ["prompt"]);
        assert.deepEqual(detail.config.outputNodes, ["1"]);
        assert.deepEqual(detail.config.mediaInputs, { cover: "x" });
        assert.equal(detail.config.runTarget ?? "local", "local", "云端绑定不跟随副本");
        assert.equal(detail.config.runningHubProfileId, undefined);
        assert.deepEqual(await engine.workflows.getLayout(copy.name), { "1": { x: 10, y: 20, w: 200, h: 100 } });

        // 同一个名字再复制一次：顺延 (2)，不覆盖已有副本
        const again = await post(`/api/workflows/${encodeURIComponent(saved.name)}/duplicate`, {});
        assert.equal(again.status, 201);
        assert.equal((await again.json() as { name: string }).name, "custom/海螺 展开流 副本 (2).json");

        // 指定文件名与标题；非法文件名 400；不存在的源 404
        const named = await post(`/api/workflows/${encodeURIComponent(saved.name)}/duplicate`, { name: "自定义名.json", title: "新标题" });
        assert.equal(named.status, 201);
        assert.deepEqual(await named.json(), { name: "custom/自定义名.json", title: "新标题" });
        const bad = await post(`/api/workflows/${encodeURIComponent(saved.name)}/duplicate`, { name: "a/b" });
        assert.equal(bad.status, 400);
        const missing = await post(`/api/workflows/${encodeURIComponent("custom/不存在.json")}/duplicate`, {});
        assert.equal(missing.status, 404);

        // 原工作流删掉后副本还在
        await engine.workflows.delete(saved.name);
        const list = await engine.workflows.list();
        assert.ok(list.some(item => item.name === copy.name));
    } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close();
        fs.rmSync(root, { recursive: true, force: true });
    }
});
