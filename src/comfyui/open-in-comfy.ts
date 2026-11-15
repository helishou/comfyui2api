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
    const configured = normalizeAddress(engine.bridge.getUrl());
    const listed = (data.instances ?? []).map(normalizeAddress).filter(Boolean);
    const address = listed.includes(configured) ? configured : listed[0] ?? configured;
    if (!address) return { ok: false, reason: "no-instance", error: "未配置 ComfyUI 实例" };

    const url = `http://${address}/`;
    const file = fileNameOf(name);
    const writable = isUiWorkflow(detail.workflow);

    // 1) 先推送：这才是"打开"的主路径，也不依赖本机磁盘（远程实例同样可以推送）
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
        else if (!payload.clients) pushError = "ComfyUI 服务在跑，但没有打开的页面（推送需页面在线）";
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // fetch 失败＝ComfyUI 没开（或端口改过）；说人话，别把 fetch failed 直接甩给用户
        pushError = reason === "fetch failed" ? "ComfyUI 没启动（连接被拒）" : reason;
    }

    // 2) 再写盘（可选兜底，仅本机 + 已登记根目录 + UI 原图）
    let target: string | null = null;
    let rootError: OpenInComfyResult | null = null;
    const host = address.slice(0, address.lastIndexOf(":"));
    const local = host === "127.0.0.1" || host === "localhost";
    if (local && writable) {
        const root = data.roots?.[address] ?? "";
        if (!root) {
            rootError = { ok: false, reason: "no-root", url, error: "还没登记这个实例的本机根目录：到「实例」页填一次 ComfyUI 安装目录" };
        } else {
            try {
                await fs.access(path.join(root, "main.py"));
            } catch {
                rootError = { ok: false, reason: "bad-root", url, error: `不是 ComfyUI 根目录（缺 main.py）：${root}` };
            }
            if (!rootError) {
                const workflowsDir = path.join(root, "user", "default", "workflows");
                await fs.mkdir(workflowsDir, { recursive: true });
                target = path.join(workflowsDir, file);
                await fs.writeFile(target, JSON.stringify(detail.workflow, null, 2), "utf8");
            }
        }
    }

    // 推送成功就算打开成功（画布也是这么判的）；否则要有落盘兜底
    if (pushed) return { ok: true, url, file, path: target, written: Boolean(target), pushed, ...(pushError ? { pushError } : {}) };
    if (target) return { ok: true, url, file, path: target, written: true, pushed, ...(pushError ? { pushError } : {}) };

    if (!writable) {
        return {
            ok: false,
            reason: "api-only",
            url,
            error: `库里这份是 API 格式节点图，写进 workflows 目录 ComfyUI 也打不开（只有 UI 原图能 File → Load）；自动推送也没成功：${pushError ?? "未知原因"}`,
        };
    }
    if (rootError && !rootError.ok) return rootError;
    if (!local) {
        return { ok: false, reason: "remote", url, error: `远程实例无法写入磁盘，推送也没成功：${pushError ?? "未知原因"}` };
    }
    return { ok: false, reason: "no-root", url, error: pushError ?? "打开失败" };
}

function fileNameOf(name: string): string {
    const base = path.basename(name).split("\\").join("/");
    return base.toLowerCase().endsWith(".json") ? base : `${base}.json`;
}
