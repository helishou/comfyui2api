import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

import type { ComfyInstances } from "./instances.js";

// Only a missing entry under an accessible workflow directory establishes that
// the source file is missing. A stale/unmounted instance root is inconclusive.
export class ComfySourceFileMissing extends Error {}

async function resolveSourceFile<T>(read: () => Promise<T>, relativePath: string): Promise<T> {
    try {
        return await read();
    } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
            throw new ComfySourceFileMissing(`在 ComfyUI 工作流目录中找不到原文件：${relativePath}`);
        }
        throw cause;
    }
}

/**
 * 读「本机 ComfyUI 工作流目录」里的原图，并给出内容哈希。
 *
 * 为什么要哈希：导入时记下 sha256，之后每次打开详情都比一次，就能告诉用户
 * 「ComfyUI 里这份已经改过了」，需要点「从 ComfyUI 同步」把原图拉回来。
 * 路径必须落在 `user/default/workflows` 内（先做字面校验，再用 realpath 防符号链接穿越）。
 */
export async function readLocalComfyWorkflow(
    instances: ComfyInstances,
    instance: string,
    relativePath: string,
): Promise<{ raw: string; sha256: string; absolutePath: string }> {
    const address = instance.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
    const root = instances.roots?.[address];
    if (!root) throw new Error(`实例 ${address} 没有登记本机根目录，无法直读`);

    const workflowsDir = path.resolve(root, "user", "default", "workflows");
    const clean = relativePath.split("\\").join("/").replace(/^\/+/, "");
    if (!clean || clean.includes("..")) throw new Error("工作流路径无效");

    const absolutePath = path.resolve(workflowsDir, ...clean.split("/"));
    const relative = path.relative(workflowsDir, absolutePath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error("工作流文件必须位于 ComfyUI 工作流目录内");
    }

    // 真实路径再校验一次：目录里可能有指向外面的符号链接
    const realDir = await fs.realpath(workflowsDir).catch(() => {
        throw new Error(`无法访问实例 ${address} 的工作流目录，请检查根目录和读取权限`);
    });
    const realFile = await resolveSourceFile(() => fs.realpath(absolutePath), clean);
    const realRelative = path.relative(realDir, realFile);
    if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
        throw new Error("工作流文件必须位于 ComfyUI 工作流目录内");
    }

    const raw = await resolveSourceFile(() => fs.readFile(realFile, "utf8"), clean);
    return { raw, sha256: createHash("sha256").update(raw, "utf8").digest("hex"), absolutePath: realFile };
}
