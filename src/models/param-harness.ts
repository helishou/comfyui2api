import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createEngine } from "../server/engine.js";
import { createEngineServer } from "../server/http.js";

/**
 * 迁移回归用的"拍快照"工具：启动一个假 ComfyUI，把每个场景真正提交的 /prompt 图录下来。
 *
 * 为什么走 HTTP 协议而不是直接调执行器：模型解析（多对多、场景路由、参数覆盖）
 * 完全发生在协议层，只有从这里打进去，拍到的才是"迁移前后真正送进 ComfyUI 的东西"。
 */

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

export const FIXTURES: Array<{ name: string; workflow: Record<string, unknown>; config: Record<string, unknown> }> = [
    {
        name: "t2i.json",
        workflow: {
            "1": { class_type: "PrimitiveString", inputs: { value: "一只猫" } },
            "2": { class_type: "PrimitiveInt", inputs: { value: 1024 } },
            "3": { class_type: "KSampler", inputs: { seed: 42, steps: 20, positive: ["1", 0] } },
            "9": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["3", 0], width: ["2", 0] } },
        },
        config: {
            title: "文生图", backend: "comfyui", operation: "text-to-image", description: "",
            fields: [
                { id: "prompt", node: "1", input: "value", name: "提示词", type: "text", isPrompt: true, required: true },
                { id: "width", node: "2", input: "value", name: "宽度", type: "number", default: 1024 },
                { id: "seed", node: "3", input: "seed", name: "种子", type: "number", default: 42 },
            ],
            outputNodes: ["9"],
        },
    },
    {
        name: "i2v.json",
        workflow: {
            "1": { class_type: "LoadImage", inputs: { image: "in.png" } },
            "2": { class_type: "PrimitiveString", inputs: { value: "" } },
            "3": { class_type: "KSampler", inputs: { seed: 7, steps: 12, latent: ["1", 0] } },
            "9": { class_type: "SaveVideo", inputs: { filename_prefix: "out", frames: ["3", 0], prompt: ["2", 0] } },
        },
        config: {
            title: "图生视频", backend: "comfyui", operation: "image-to-video", description: "",
            fields: [
                { id: "image", node: "1", input: "image", name: "输入图", type: "image", required: true },
                { id: "prompt", node: "2", input: "value", name: "提示词", type: "text", isPrompt: true },
                { id: "seed", node: "3", input: "seed", name: "种子", type: "number", default: 7 },
            ],
            outputNodes: ["9"],
            durationTarget: { nodeId: "3", input: "steps", unit: "seconds" },
        },
    },
    {
        name: "tts.json",
        workflow: {
            "1": { class_type: "PrimitiveString", inputs: { value: "" } },
            "2": { class_type: "PrimitiveString", inputs: { value: "zh" } },
            "9": { class_type: "SaveAudio", inputs: { text: ["1", 0], language: ["2", 0] } },
        },
        config: {
            title: "配音", backend: "comfyui", operation: "tts", description: "",
            fields: [
                { id: "text", node: "1", input: "value", name: "文本", type: "text", isPrompt: true, required: true },
                { id: "language", node: "2", input: "value", name: "语言", type: "text", default: "zh" },
            ],
            outputNodes: ["9"],
        },
    },
];

export type PromptSnapshot = Record<string, unknown>;

/** 假 ComfyUI：记录每次 /prompt 收到的图，其余端点给执行器需要的最小响应。 */
export function startMockComfy() {
    const prompts: Array<{ body: unknown }> = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const raw = Buffer.concat(chunks);
            const json = (body: unknown) => {
                const text = JSON.stringify(body);
                res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)) });
                res.end(text);
            };
            if (url.pathname === "/system_stats") return json({system:{},devices:[]});
            if (url.pathname === "/prompt") {
                prompts.push({ body: JSON.parse(raw.toString("utf8") || "{}") });
                return json({ prompt_id: `p${prompts.length}` });
            }
            if (url.pathname.startsWith("/history")) {
                const id = url.pathname.split("/").pop() ?? "p1";
                return json({
                    [id]: {
                        outputs: {
                            // 不同保存节点用的键不一样，mock 一次全给，免得误判成"未返回文件名"
                            "9": {
                                images: [{ filename: "out.png", subfolder: "", type: "output" }],
                                gifs: [{ filename: "out.mp4", subfolder: "", type: "output", format: "video/h264-mp4" }],
                                videos: [{ filename: "out.mp4", subfolder: "", type: "output" }],
                                audio: [{ filename: "out.wav", subfolder: "", type: "output" }],
                            },
                        },
                        status: { status_str: "success", completed: true },
                    },
                });
            }
            if (url.pathname === "/view") {
                res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length) });
                return res.end(PNG);
            }
            if (url.pathname === "/upload/image") return json({ name: "in.png", subfolder: "", type: "input" });
            if (url.pathname === "/object_info") return json({});
            if (url.pathname === "/queue") return json({ queue_running: [], queue_pending: [] });
            return json({});
        });
    });
    return { server, prompts };
}

/** 去掉每次都会变的标识，只保留"送给 ComfyUI 的图"。 */
function normalizePrompt(body: unknown): unknown {
    const record = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
    delete record.client_id;
    const prompt = record.prompt as Record<string, { inputs?: Record<string, unknown> }> | undefined;
    for (const node of Object.values(prompt ?? {})) {
        for (const [key, value] of Object.entries(node.inputs ?? {})) {
            // 上传到 ComfyUI 的临时文件名带随机前缀，归一化掉
            if ((key === "image" || key === "video" || key === "audio") && typeof value === "string") {
                node.inputs![key] = path.basename(value).replace(/^[0-9a-f-]{8,}_/, "media_");
            }
        }
    }
    return record;
}

/**
 * 跑一遍全部场景，返回快照。
 * `setupModels` 可以在跑之前改模型层（用于验证多对多、参数覆盖等新能力）。
 */
export async function capturePromptSnapshot(options: {
    setupModels?: (base: string, call: (path: string, init?: RequestInit) => Promise<Response>) => Promise<void>;
    cases?: Array<{ name: string; call: (base: string) => Promise<void> }>;
} = {}): Promise<PromptSnapshot> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "param-snapshot-"));
    const mock = startMockComfy();
    await new Promise<void>((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
    const mockUrl = `http://127.0.0.1:${(mock.server.address() as { port: number }).port}`;

    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: mockUrl });
    const server = createEngineServer(engine, { token: "t", syncTimeoutMs: 30_000 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined; // 强制走 /history 轮询

    const call = async (pathname: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("authorization", "Bearer t");
        if (init.body && !(init.body instanceof FormData)) headers.set("content-type", "application/json");
        const response = await fetch(`${base}${pathname}`, { ...init, headers });
        if (!response.ok) throw new Error(`${pathname} → HTTP ${response.status}: ${(await response.clone().text()).slice(0, 300)}`);
        return response;
    };
    const post = (pathname: string, body: unknown) => call(pathname, { method: "POST", body: JSON.stringify(body) });

    const cases = options.cases ?? [
        {
            name: "images/generations 纯文本",
            call: async () => {
                await post("/v1/images/generations", { model: "custom/t2i.json", prompt: "一只猫", size: "1024x1024", seed: 42 });
            },
        },
        {
            name: "images/edits 单图",
            call: async () => {
                const form = new FormData();
                form.set("model", "custom/i2v.json");
                form.set("prompt", "让它动起来");
                form.set("image", new Blob([PNG], { type: "image/png" }), "in.png");
                await call("/v1/images/edits", { method: "POST", body: form });
            },
        },
        {
            name: "videos 单图",
            call: async () => {
                const form = new FormData();
                form.set("model", "custom/i2v.json");
                form.set("prompt", "镜头推进");
                form.set("seconds", "3");
                form.set("image", new Blob([PNG], { type: "image/png" }), "in.png");
                const started = (await (await call("/v1/videos", { method: "POST", body: form })).json()) as { id: string };
                for (let i = 0; i < 80; i++) {
                    const state = (await (await call(`/v1/videos/${started.id}`)).json()) as { status: string };
                    if (["completed", "failed"].includes(state.status)) return;
                    await new Promise((resolve) => setTimeout(resolve, 120));
                }
            },
        },
        {
            name: "audio/speech 文本",
            call: async () => {
                await post("/v1/audio/speech", { model: "custom/tts.json", input: "你好世界" });
            },
        },
    ];

    try {
        for (const fixture of FIXTURES) {
            const uploaded = (await (await post("/api/workflows", { name: fixture.name, workflow: fixture.workflow })).json()) as { name: string };
            await call(`/api/workflows/${encodeURIComponent(uploaded.name)}/config`, { method: "PUT", body: JSON.stringify(fixture.config) });
        }
        // Explicitly seed the three fixtures through the public model-registration path.
        // Public /v1 routes deliberately reject arbitrary unregistered workflow filenames.
        for (const fixture of FIXTURES) {
            const name = "custom/" + fixture.name;
            await post("/api/models", {name,workflows:[name]});
        }
        await options.setupModels?.(base, call);

        const snapshot: PromptSnapshot = {};
        for (const item of cases) {
            const before = mock.prompts.length;
            await item.call(base);
            snapshot[item.name] = mock.prompts.slice(before).map((entry) => normalizePrompt(entry.body));
        }
        return snapshot;
    } finally {
        (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        engine.close();
        await new Promise<void>((resolve) => mock.server.close(() => resolve()));
        fs.rmSync(root, { recursive: true, force: true });
    }
}
