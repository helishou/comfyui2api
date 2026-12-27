import path from "node:path";
import { readdir } from "node:fs/promises";
import { resolveComfyRoot } from "./local-root.js";

const modelExtensions = new Set([".ckpt", ".pt", ".pt2", ".bin", ".pth", ".safetensors", ".pkl", ".sft"]);
const modelFolders = ["diffusion_models", "unet", "checkpoints"];
const h3Hint = /h3|minimax/i;
const skipDirs = new Set([".cache", ".git", "segments"]);

export type LocalH3File = { name: string; path: string };
export type LocalH3Catalog = {
    models: LocalH3File[];
    loras: LocalH3File[];
    root?: string;
    error?: string;
};

async function scan(folder: string, prefix: string, relative: string, out: LocalH3File[]) {
    let entries;
    try { entries = await readdir(path.join(folder, relative), { withFileTypes: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
    }
    for (const entry of entries) {
        if (skipDirs.has(entry.name) || entry.name.startsWith(".")) continue;
        const next = path.join(relative, entry.name);
        if (entry.isDirectory()) await scan(folder, prefix, next, out);
        else if (entry.isFile() && modelExtensions.has(path.extname(entry.name).toLowerCase())
            && h3Hint.test(next.replace(/\\/g, "/"))) {
            const full = path.join(prefix, next).replace(/\\/g, "/");
            out.push({ name: entry.name, path: full });
        }
    }
}

/**
 * 从已配置的 ComfyUI 根目录读取 H3 模型与 LoRA。
 * Tela 按裸文件名检索（见 Tela 的 COMFYUI_MODELS 目录发现），因此 name 为裸文件名、
 * path 为 ComfyUI 内的相对路径（供界面标注来源与排查同名冲突）。
 */
export async function listLocalH3Catalog(configuredRoot: string): Promise<LocalH3Catalog> {
    if (!configuredRoot.trim()) return { models: [], loras: [] };
    let root: string;
    try { root = resolveComfyRoot(configuredRoot); }
    catch (error) { return { models: [], loras: [], error: error instanceof Error ? error.message : String(error) }; }
    const modelsDir = path.join(root, "models");
    const models: LocalH3File[] = [];
    const loras: LocalH3File[] = [];
    try {
        for (const folder of modelFolders) await scan(path.join(modelsDir, folder), folder, "", models);
        await scan(path.join(modelsDir, "loras"), "loras", "", loras);
    } catch (error) {
        return { models: dedupe(models), loras: dedupe(loras), root, error: error instanceof Error ? error.message : String(error) };
    }
    return { models: dedupe(models), loras: dedupe(loras), root };
}

function dedupe(rows: LocalH3File[]): LocalH3File[] {
    const seen = new Set<string>();
    const result: LocalH3File[] = [];
    for (const row of rows.sort((a, b) => a.path.localeCompare(b.path) || a.name.localeCompare(b.name))) {
        const key = row.name.normalize("NFC").toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(row);
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
}
