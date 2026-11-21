/**
 * 风格配方库 HTTP 控制面：GET/POST/DELETE /api/style-recipes。
 *
 * 只做 HTTP ↔ models/style-recipe.ts 的映射，业务判断都在模型层。
 * 返回形状仿 settings-api.ts 的 ApiResult，错误统一 { error: { message } }。
 */

import { readRegistry } from "../models/registry.js";
import {
    bindStyleRecipeStore,
    deleteStyleRecipe,
    listStyleRecipeViews,
    saveStyleRecipe,
} from "../models/style-recipe.js";
import type { ApiResult } from "./workflow-api.js";
import type { Engine } from "./engine.js";

const err = (status: number, message: string): ApiResult => ({ status, body: { error: { message } } });

/** 底模 id 口径与 publicModel().id 一致：alias || name。 */
function modelIdsOf(engine: Engine): Set<string> {
    return new Set(readRegistry(engine.settings).map((model) => model.alias || model.name));
}

/** LoRA 目录可能要连 ComfyUI；读不到就不报缺失（不把整套配方误判成坏配方）。 */
async function loraNamesOf(engine: Engine): Promise<Set<string> | undefined> {
    const timeout = new Promise<null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 1500);
        timer.unref?.();
    });
    const catalog = await Promise.race([engine.bridge.models().catch(() => null), timeout]);
    const names = catalog?.loras;
    return Array.isArray(names) && names.length ? new Set(names.map(String)) : undefined;
}

export async function handleStyleRecipes(
    engine: Engine,
    method: string,
    path: string,
    url: URL,
    body: () => Promise<Record<string, unknown>>,
): Promise<ApiResult | null> {
    if (path !== "/api/style-recipes" && !path.startsWith("/api/style-recipes/")) return null;
    // /v1/* 的生成请求也会按 styleRecipeId 展开配方，先绑上本 engine 的设置。
    bindStyleRecipeStore(engine.settings);

    if (method === "GET" && path === "/api/style-recipes") {
        const baseModelId = url.searchParams.get("baseModelId") || undefined;
        const loraNames = await loraNamesOf(engine);
        return {
            status: 200,
            body: { data: listStyleRecipeViews(engine.settings, { modelIds: modelIdsOf(engine), loraNames }, baseModelId) },
        };
    }

    if (method === "POST" && path === "/api/style-recipes") {
        let payload: Record<string, unknown>;
        try {
            payload = await body();
        } catch (cause) {
            return err(400, cause instanceof Error ? cause.message : String(cause));
        }
        try {
            return { status: 200, body: saveStyleRecipe(engine.settings, payload) };
        } catch (cause) {
            return err(400, cause instanceof Error ? cause.message : String(cause));
        }
    }

    const deleteMatch = /^\/api\/style-recipes\/([^/]+)$/.exec(path);
    if (method === "DELETE" && deleteMatch) {
        const id = decodeURIComponent(deleteMatch[1]);
        return deleteStyleRecipe(engine.settings, id)
            ? { status: 200, body: { ok: true, id } }
            : err(404, `风格配方不存在：${id}`);
    }

    return err(405, "不支持的风格配方请求方法");
}
