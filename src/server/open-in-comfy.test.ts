import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/**
 * 「在 ComfyUI 打开」的契约：
 *  - 把 UI 原图写进 `<root>/user/default/workflows/<file>`，重启后 File→Load 里还在；
 *  - 再推 **API 格式**图给伴生扩展，让它直接载入（推失败不影响文件已落盘）；
 *  - 远程实例 / 没登记根目录要给明确 reason，让前端走下载兜底。
 */

function startFakeComfy(options: { respond?: boolean } = {}) {
    const pushes: Array<{ path: string; body: unknown }> = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const raw = Buffer.concat(chunks);
            const url = req.url ?? "/";
            if (url === "/infinite-canvas/open-workflow" && options.respond !== false) {
                pushes.push({ path: url, body: JSON.parse(raw.toString("utf8") || "{}") });
                res.writeHead(200, { "content-type": "application/json" });
                return res.end(JSON.stringify({ ok: true, clients: 1 }));
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end("{}");
        });
    });
    return { server, pushes };
}

const UI_WORKFLOW = {
    nodes: [
        { id: 1, type: "LoadImage", pos: [10, 10], size: [200, 100], widgets_values: ["in.png"] },
        { id: 2, type: "SaveImage", pos: [300, 10], size: [200, 100], widgets_values: ["out"] },
    ],
    links: [[1, 1, 0, 2, 0, "IMAGE"]],
};

async function boot(options: { root?: string; address?: string; respond?: boolean }) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-open-comfy-"));
    const comfy = startFakeComfy({ respond: options.respond });
    await new Promise<void>((resolve) => comfy.server.listen(0, "127.0.0.1", resolve));
    const comfyPort = (comfy.server.address() as { port: number }).port;
    const address = options.address ?? `127.0.0.1:${comfyPort}`;
    fs.writeFileSync(
        path.join(dataDir, "comfyui-instances.json"),
        JSON.stringify({ instances: [address], ...(options.root ? { roots: { [address]: options.root } } : {}) }),
        "utf8",
    );
    const engine = createEngine({ dirs: { dataDir, mediaDir: path.join(dataDir, "media") }, comfyUrl: `http://${address}` });
    await engine.workflows.upload("open-test.json", UI_WORKFLOW);
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { dataDir, comfy, engine, server, base, address };
}

test("在 ComfyUI 打开：写 UI 原图到 workflows 目录 + 推 API 图给伴生扩展", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-root-"));
    fs.writeFileSync(path.join(root, "main.py"), "# fake", "utf8");
    fs.mkdirSync(path.join(root, "input"), { recursive: true });
    const ctx = await boot({ root });
    try {
        const response = await fetch(`${ctx.base}/api/workflows/${encodeURIComponent("custom/open-test.json")}/open-in-comfyui`, {
            method: "POST",
            headers: { authorization: "Bearer t", "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(response.status, 200);
        const result = (await response.json()) as { ok: boolean; file: string; path: string; pushed: boolean; url: string; written: boolean };
        assert.equal(result.written, true, "UI 原图要写盘");
        assert.equal(result.ok, true);
        assert.equal(result.pushed, true, "伴生扩展在线时应推送成功");
        assert.equal(result.file, "open-test.json");

        // 1) 磁盘上是 UI 原图（nodes/links），不是 API 图
        const written = JSON.parse(fs.readFileSync(path.join(root, "user", "default", "workflows", "open-test.json"), "utf8")) as {
            nodes?: unknown[];
        };
        assert.ok(Array.isArray(written.nodes), "写盘的必须是 ComfyUI UI 格式");

        // 2) 推给扩展的是 API 格式（节点 id → {class_type}）
        assert.equal(ctx.comfy.pushes.length, 1, "应推送一次");
        const graph = (ctx.comfy.pushes[0].body as { graph: Record<string, { class_type?: string }> }).graph;
        assert.ok(graph["2"]?.class_type, "API 图里要有 class_type");
        assert.equal(graph["2"].class_type, "SaveImage");
    } finally {
        await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
        ctx.engine.close();
        await new Promise<void>((resolve) => ctx.comfy.server.close(() => resolve()));
        fs.rmSync(ctx.dataDir, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("在 ComfyUI 打开：API 格式的图不写盘，推不出去就报 api-only", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-root-api-"));
    fs.writeFileSync(path.join(root, "main.py"), "# fake", "utf8");
    fs.mkdirSync(path.join(root, "input"), { recursive: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-open-api-"));
    // 一个只回 404 的「ComfyUI」：模拟伴生扩展没装 / 页面没开
    const dead = http.createServer((_req, res) => {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
    });
    await new Promise<void>((resolve) => dead.listen(0, "127.0.0.1", resolve));
    const port = (dead.address() as { port: number }).port;
    const address = `127.0.0.1:${port}`;
    fs.writeFileSync(path.join(dataDir, "comfyui-instances.json"), JSON.stringify({ instances: [address], roots: { [address]: root } }), "utf8");
    const engine = createEngine({ dirs: { dataDir, mediaDir: path.join(dataDir, "media") }, comfyUrl: `http://${address}` });
    // API 格式（id → {class_type}）
    await engine.workflows.upload("api-only.json", {
        "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "out" } },
    } as unknown as Record<string, unknown>);
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
        const response = await fetch(`${base}/api/workflows/${encodeURIComponent("custom/api-only.json")}/open-in-comfyui`, {
            method: "POST",
            headers: { authorization: "Bearer t", "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(response.status, 503);
        const payload = (await response.json()) as { reason: string };
        assert.equal(payload.reason, "api-only");
        assert.equal(fs.existsSync(path.join(root, "user", "default", "workflows", "api-only.json")), false, "API 图不能写进工作流目录");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await new Promise<void>((resolve) => dead.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("在 ComfyUI 打开：API 格式的工作流靠推送也能打开（这才是画布的行为）", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfy-root-api-push-"));
    fs.writeFileSync(path.join(root, "main.py"), "# fake", "utf8");
    fs.mkdirSync(path.join(root, "input"), { recursive: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-open-api-push-"));
    const comfy = startFakeComfy();
    await new Promise<void>((resolve) => comfy.server.listen(0, "127.0.0.1", resolve));
    const address = `127.0.0.1:${(comfy.server.address() as { port: number }).port}`;
    // 注意：故意不登记根目录——推送不需要磁盘
    fs.writeFileSync(path.join(dataDir, "comfyui-instances.json"), JSON.stringify({ instances: [address] }), "utf8");
    const engine = createEngine({ dirs: { dataDir, mediaDir: path.join(dataDir, "media") }, comfyUrl: `http://${address}` });
    await engine.workflows.upload("api-push.json", {
        "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "out" } },
    } as unknown as Record<string, unknown>);
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
        const response = await fetch(`${base}/api/workflows/${encodeURIComponent("custom/api-push.json")}/open-in-comfyui`, {
            method: "POST",
            headers: { authorization: "Bearer t", "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(response.status, 200, "推送成功就算打开成功，不该因为格式/根目录失败");
        const payload = (await response.json()) as { ok: boolean; pushed: boolean; written: boolean };
        assert.equal(payload.ok, true);
        assert.equal(payload.pushed, true);
        assert.equal(payload.written, false, "API 图不写盘，避免在 ComfyUI 里放打不开的文件");
        assert.equal(comfy.pushes.length, 1);
        assert.ok((comfy.pushes[0].body as { graph: Record<string, unknown> }).graph["2"], "推送的是 API 图");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await new Promise<void>((resolve) => comfy.server.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("在 ComfyUI 打开：没登记根目录 → no-root，远程实例 → remote（推送也失败时）", async (t) => {
    const ctx = await boot({ respond: false });
    try {
        const noRoot = await fetch(`${ctx.base}/api/workflows/${encodeURIComponent("custom/open-test.json")}/open-in-comfyui`, {
            method: "POST",
            headers: { authorization: "Bearer t", "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(noRoot.status, 503);
        const payload = (await noRoot.json()) as { ok: boolean; reason: string };
        assert.equal(payload.reason, "no-root");
    } finally {
        await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
        ctx.engine.close();
        await new Promise<void>((resolve) => ctx.comfy.server.close(() => resolve()));
        fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    }

    // 用内存替身模拟未安装扩展的远程实例；测试绝不能把工作流发到局域网。
    const remote = await boot({ address: "remote.invalid:8188", respond: false });
    const localFetch = globalThis.fetch;
    const pushes: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url).origin === remote.base) return localFetch(input, init);
        pushes.push(url);
        return Response.json({}, { status: 404 });
    });
    try {
        const response = await fetch(`${remote.base}/api/workflows/${encodeURIComponent("custom/open-test.json")}/open-in-comfyui`, {
            method: "POST",
            headers: { authorization: "Bearer t", "content-type": "application/json" },
            body: "{}",
        });
        assert.equal(response.status, 503);
        const payload = (await response.json()) as { reason: string; url?: string };
        assert.equal(payload.reason, "remote");
        assert.equal(payload.url, "http://remote.invalid:8188/");
        assert.deepEqual(pushes, ["http://remote.invalid:8188/infinite-canvas/open-workflow"]);
    } finally {
        await new Promise<void>((resolve) => remote.server.close(() => resolve()));
        remote.engine.close();
        await new Promise<void>((resolve) => remote.comfy.server.close(() => resolve()));
        fs.rmSync(remote.dataDir, { recursive: true, force: true });
    }
});
