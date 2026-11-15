import fs from "node:fs/promises";
import path from "node:path";

import type { Engine } from "../server/engine.js";
import { loadInstances } from "./instances.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";

/**
 * 「在 ComfyUI 打开」：把库里的节点图送到正在运行的 ComfyUI 客户端。
 *
 * 两步，缺一步都不算打开：
 *  1. 写 `<comfy_root>/user/default/workflows/<file>`（UI 原图）—— 保证 File → Load 里能看见，
 *     重启 ComfyUI 也不丢；
 *  2. POST `<comfy>/infinite-canvas/open-workflow`（伴生扩展）推 **API 格式**图，让已连接的
 *     浏览器直接载入，省掉手动 Load。
 *
 * 第 2 步失败不算整体失败：ComfyUI 没开 / 没装扩展时，文件已经落盘，前端可以提示用户手动载入。
 * 远程实例（非 127.0.0.1）写不了人家的磁盘，直接报 remote 让前端走下载兜底。
 */
export type OpenInComfyResult =
    | { ok: true; url: string; file: string; path: string | null; written: boolean; pushed: boolean; pushError?: string }
    | {
          ok: false;
          reason: "no-instance" | "remote" | "no-root" | "bad-root" | "no-workflow" | "api-only";
          error: string;
          url?: string;
      };

/** 库里存的是 ComfyUI UI 原图（nodes/links）还是 API 图（id → {class_type}）。 */
export function isUiWorkflow(workflow: Record<string, unknown>): boolean {
    return Array.isArray((workflow as { nodes?: unknown }).nodes);
}

function normalizeAddress(value: string): string {
    return value.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

export async function openInComfy(engine: Engine, name: string): Promise<OpenInComfyResult> {
    let detail: Awaited<ReturnType<Engine["workflows"]["get"]>>;
    try {
        detail = await engine.workflows.get(name);
    } catch {
        return { ok: false, reason: "no-workflow", error: `工作流不存在：${name}` };
    }

    const data = await loadInstances();
    // 优先用引擎配置的那个 ComfyUI，其次用实例列表里的第一个
    const configured = normalizeAddress(engine.bridge.getUrl());
    const listed = (data.instances ?? []).map(normalizeAddress).filter(Boolean);
    const address = listed.includes(configured) ? configured : listed[0] ?? configured;
    if (!address) return { ok: false, reason: "no-instance", error: "未配置 ComfyUI 实例" };

    const url = `http://${address}/`;
    const host = address.slice(0, address.lastIndexOf(":"));
    if (host !== "127.0.0.1" && host !== "localhost") {
        return { ok: false, reason: "remote", url, error: "远程实例无法写入磁盘，请先「导出」再在 ComfyUI 里加载" };
    }

    const root = data.roots?.[address] ?? "";
    if (!root) {
        return { ok: false, reason: "no-root", url, error: "还没登记这个实例的本机根目录：到「实例」页填一次 ComfyUI 安装目录" };
    }
    try {
        await fs.access(path.join(root, "main.py"));
    } catch {
        return { ok: false, reason: "bad-root", url, error: `不是 ComfyUI 根目录（缺 main.py）：${root}` };
    }

    let file = path.basename(name).split("\\").join("/");
    if (!file.toLowerCase().endsWith(".json")) file += ".json";

    // 只有 UI 原图才能塞进 user/default/workflows：ComfyUI 的 File→Load 读的是 nodes/links，
    // 把 API 图（id → {class_type}）写进去只会得到一个打不开的文件。
    const writable = isUiWorkflow(detail.workflow);
    let target: string | null = null;
    if (writable) {
        const workflowsDir = path.join(root, "user", "default", "workflows");
        await fs.mkdir(workflowsDir, { recursive: true });
        target = path.join(workflowsDir, file);
        await fs.writeFile(target, JSON.stringify(detail.workflow, null, 2), "utf8");
    }

    // 推送（可选）：伴生扩展把 API 图转成 LiteGraph 塞进客户端
    let pushed = false;
    let pushError: string | undefined;
    try {
        const graph = convertComfyWorkflowToApi(detail.workflow);
        const response = await fetch(`${url.replace(/\/$/, "")}/infinite-canvas/open-workflow`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ graph, title: detail.config.title || file }),
            signal: AbortSignal.timeout(5000),
        });
        const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; clients?: number };
        pushed = Boolean(payload.ok);
        if (!pushed) pushError = payload.error ? String(payload.error) : `HTTP ${response.status}`;
        else if (!payload.clients) pushError = "ComfyUI 里没有打开的页面，已写入工作流目录，手动 File→Load 即可";
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // fetch 失败＝ComfyUI 没开（或端口改过）；说人话，别把 fetch failed 直接甩给用户
        pushError = reason === "fetch failed" ? "ComfyUI 没启动（连接被拒）" : reason;
    }

    if (!writable && !pushed) {
        return {
            ok: false,
            reason: "api-only",
            url,
            error: `库里这份是 API 格式节点图（不能当 ComfyUI 工作流文件保存），推送也没成功：${pushError ?? "未知原因"}。装好伴生扩展并保持 ComfyUI 页面打开，或改用有 UI 原图的工作流。`,
        };
    }
    return { ok: true, url, file, path: target, written: writable, pushed, ...(pushError ? { pushError } : {}) };
}
