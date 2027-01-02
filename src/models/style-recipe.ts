/**
 * 风格配方库：把「某个底模 + 一组动态 LoRA」存成可复用的配方。
 *
 * 真值归属：没有独立的表，也没有前端静态常量。配方跟模型注册表一样落在
 * engine 的 runtime_settings（SettingStore）里，key = `styles.recipes`，值为
 * [{id, label, baseModelId, loraSlots:[{name, strength}]}]。照抄 models/registry.ts
 * 的数组档案 CRUD 与 runninghub 的 list/save/remove 形状，不建表、不造真值链。
 *
 * baseModelId 口径固定为 publicModel().id = name（见 registry.ts）。
 * 已有唯一旧别名按当前登记名称解析；不明确的旧配方保持原样，不猜测归属。
 *
 * 应用只走动态 LoRA 通道（parseDynamicLoras / applyDynamicLoras），
 * 不碰 setLoraChain，不会覆盖工作流预置的 LoRA 链。H3 的 loraSlots 是
 * bridge/runtime-params 的另一条链路，与本模块无关，不要混用。
 */

import { findRegisteredModel } from "./registry.js";
import type { SettingStore } from "../contracts.js";
import { parseDynamicLoras, type DynamicLora } from "../workflows/dynamic-lora.js";

export const STYLE_RECIPES_KEY = "styles.recipes";
/** 配方侧上限，比全局 DYNAMIC_LORA_MAX(12) 更保守；不改全局上限。 */
export const STYLE_RECIPE_MAX_LORAS = 10;

export type StyleLoraSlot = { name: string; strength: number };

export type StyleRecipe = {
    id: string;
    label: string;
    /** publicModel().id = name */
    baseModelId: string;
    loraSlots: StyleLoraSlot[];
};

export type StyleRecipeAvailability = {
    /** 当前仍存在的底模 id 集合（name）；不传表示无法判断，不报缺失。 */
    modelIds?: Set<string>;
    /** 当前可用的 LoRA 文件名集合；不传表示无法判断，不报缺失。 */
    loraNames?: Set<string>;
};

export type StyleRecipeView = StyleRecipe & {
    /** 缺项只报不替换：配方内容原样保留，前端据此提示用户。 */
    missing: string[];
    missingModel: boolean;
    missingLoras: string[];
};

/** 兼容旧档案：多读几个别名，坏项按 parseDynamicLoras 的规则跳过。 */
function asRecipe(value: unknown): StyleRecipe | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    const id = String(row.id ?? "").trim();
    const label = String(row.label ?? row.name ?? "").trim();
    const baseModelId = String(row.baseModelId ?? row.model ?? "").trim();
    if (!id || !label || !baseModelId) return null;
    const rawSlots = Array.isArray(row.loraSlots)
        ? row.loraSlots
        : Array.isArray(row.loras)
            ? row.loras
            : [];
    const loraSlots = parseDynamicLoras(rawSlots).loras.slice(0, STYLE_RECIPE_MAX_LORAS).map((slot) => ({ ...slot }));
    return { id, label, baseModelId, loraSlots };
}

function readAll(settings: SettingStore): StyleRecipe[] {
    const stored = settings.get(STYLE_RECIPES_KEY);
    if (!Array.isArray(stored)) return [];
    return stored.map(asRecipe).filter((recipe): recipe is StyleRecipe => Boolean(recipe)).map(recipe => ({ ...recipe, baseModelId: findRegisteredModel(settings, recipe.baseModelId)?.name ?? recipe.baseModelId }));
}

function writeAll(settings: SettingStore, recipes: StyleRecipe[]): void {
    settings.set(STYLE_RECIPES_KEY, recipes);
}

/** 列配方；传 baseModelId 时只取该底模的（口径：publicModel().id = name）。 */
export function listStyleRecipes(settings: SettingStore, baseModelId?: string): StyleRecipe[] {
    const all = readAll(settings);
    const canonical = baseModelId && (findRegisteredModel(settings, baseModelId)?.name ?? baseModelId);
    return canonical ? all.filter((recipe) => recipe.baseModelId === canonical) : all;
}

export function saveStyleRecipe(
    settings: SettingStore,
    input: { id?: string; label?: string; baseModelId?: string; loraSlots?: unknown },
): StyleRecipe {
    const label = String(input.label ?? "").trim();
    const requestedModel = String(input.baseModelId ?? "").trim();
    const baseModelId = findRegisteredModel(settings, requestedModel)?.name ?? requestedModel;
    if (!label) throw new Error("配方名不能为空");
    if (!baseModelId) throw new Error("配方必须绑定一个底模（baseModelId）");
    const slots = parseDynamicLoras(input.loraSlots).loras.slice(0, STYLE_RECIPE_MAX_LORAS).map((slot) => ({ ...slot }));
    if (!slots.length) throw new Error("配方至少要有一个 LoRA");

    const current = readAll(settings);
    const wantedId = String(input.id ?? "").trim();
    // 同 id 优先；否则同（底模 + 名字）视为改同一个配方，避免重复保存堆叠多份。
    const index = current.findIndex((recipe) =>
        wantedId ? recipe.id === wantedId : recipe.baseModelId === baseModelId && recipe.label === label,
    );
    const saved: StyleRecipe = {
        id: index >= 0 ? current[index].id : `sr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        label,
        baseModelId,
        loraSlots: slots,
    };
    const next = [...current];
    if (index >= 0) next[index] = saved;
    else next.unshift(saved);
    writeAll(settings, next);
    return saved;
}

export function deleteStyleRecipe(settings: SettingStore, id: string): boolean {
    const current = readAll(settings);
    const next = current.filter((recipe) => recipe.id !== id);
    writeAll(settings, next);
    return next.length !== current.length;
}

/** 给 UI 用：配方 + 缺项报告。缺项不替换、不丢弃，只标记。 */
export function listStyleRecipeViews(
    settings: SettingStore,
    available: StyleRecipeAvailability = {},
    baseModelId?: string,
): StyleRecipeView[] {
    return listStyleRecipes(settings, baseModelId).map((recipe) => buildStyleRecipeView(recipe, available));
}

export function buildStyleRecipeView(recipe: StyleRecipe, available: StyleRecipeAvailability = {}): StyleRecipeView {
    const missing: string[] = [];
    const missingModel = Boolean(available.modelIds && !available.modelIds.has(recipe.baseModelId));
    if (missingModel) missing.push(`底模不存在或名称已改动：${recipe.baseModelId}`);
    const missingLoras = available.loraNames
        ? recipe.loraSlots.filter((slot) => !available.loraNames!.has(slot.name)).map((slot) => slot.name)
        : [];
    for (const name of missingLoras) missing.push(`LoRA 不存在：${name}`);
    return { ...recipe, loraSlots: recipe.loraSlots.map((slot) => ({ ...slot })), missing, missingModel, missingLoras };
}

/** 把配方展开成动态 LoRA 列表，交给现有 dynamic loras 通道（不做任何节点级操作）。 */
export function styleRecipeLoras(settings: SettingStore, id: string, baseModelId?: string): DynamicLora[] | undefined {
    const recipe = listStyleRecipes(settings, baseModelId).find((item) =>
        item.id === id,
    );
    return recipe?.loraSlots.map((slot) => ({ name: slot.name, strength: slot.strength }));
}

/**
 * openai-mapping.ts 用的默认解析器：由 HTTP 入口/控制面把当前 engine.settings 绑进来。
 * 显式传 resolver 的调用方（单测等）优先，绑定值只是兜底。
 */
let boundStore: SettingStore | null = null;
export function bindStyleRecipeStore(settings: SettingStore | null): void {
    boundStore = settings;
}

export function resolveBoundStyleRecipeLoras(id: string, baseModelId?: string): DynamicLora[] | undefined {
    return boundStore ? styleRecipeLoras(boundStore, id, baseModelId) : undefined;
}
