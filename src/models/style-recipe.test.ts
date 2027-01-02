import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { SettingStore } from "../contracts.js";
import { createEngine } from "../server/engine.js";
import { createEngineServer } from "../server/http.js";
import {
    bindStyleRecipeStore,
    buildStyleRecipeView,
    deleteStyleRecipe,
    listStyleRecipes,
    listStyleRecipeViews,
    saveStyleRecipe,
    STYLE_RECIPE_MAX_LORAS,
    STYLE_RECIPES_KEY,
    styleRecipeLoras,
} from "./style-recipe.js";
import { fieldValuesForDetailed } from "../server/openai-mapping.js";

function store(initial: Record<string, unknown> = {}): SettingStore {
    const data = new Map<string, unknown>(Object.entries(initial));
    return {
        get: (key) => data.get(key),
        set: (key, value) => { data.set(key, value); },
        delete: (key) => { data.delete(key); },
    };
}

const SLOTS_A = [
    { name: "style-a.safetensors", strength: 0.8 },
    { name: "detail-b.safetensors", strength: 1.35 },
];

test("风格配方：保存 → 应用 → 删除（按公开底模 id 取值）", () => {
    const settings = store();
    assert.deepEqual(listStyleRecipes(settings), []);

    const saved = saveStyleRecipe(settings, { label: "暖色电影感", baseModelId: "model-a", loraSlots: SLOTS_A });
    assert.equal(saved.label, "暖色电影感");
    assert.equal(saved.baseModelId, "model-a");
    assert.deepEqual(saved.loraSlots, SLOTS_A);

    const listed = listStyleRecipes(settings, "model-a");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, saved.id);
    assert.deepEqual(styleRecipeLoras(settings, saved.id, "model-a"), SLOTS_A);

    // 改同名配方不会堆叠出第二份
    const updated = saveStyleRecipe(settings, { label: "暖色电影感", baseModelId: "model-a", loraSlots: [{ name: "new.safetensors", strength: 0.5 }] });
    assert.equal(updated.id, saved.id);
    assert.equal(listStyleRecipes(settings).length, 1);
    assert.deepEqual(styleRecipeLoras(settings, saved.id), [{ name: "new.safetensors", strength: 0.5 }]);

    assert.equal(deleteStyleRecipe(settings, saved.id), true);
    assert.equal(listStyleRecipes(settings).length, 0);
    assert.equal(deleteStyleRecipe(settings, saved.id), false);
});

test("风格配方：同一配方名按底模 id 隔离，list 过滤只取该底模", () => {
    const settings = store();
    const a = saveStyleRecipe(settings, { label: "同款风格", baseModelId: "alias-a", loraSlots: SLOTS_A });
    const b = saveStyleRecipe(settings, { label: "同款风格", baseModelId: "model-b", loraSlots: [{ name: "b.safetensors", strength: 0.4 }] });
    assert.notEqual(a.id, b.id);
    assert.equal(listStyleRecipes(settings).length, 2);
    assert.deepEqual(listStyleRecipes(settings, "alias-a").map((r) => r.id), [a.id]);
    assert.deepEqual(listStyleRecipes(settings, "model-b").map((r) => r.id), [b.id]);
    assert.deepEqual(listStyleRecipes(settings, "alias-a")[0].loraSlots, SLOTS_A);

    // 应用也必须带底模约束：拿别的底模去取同一 id 拿不到
    assert.equal(styleRecipeLoras(settings, a.id, "model-b"), undefined);
});

test("风格配方：旧配方继续可读（别名/缺字段/坏项），缺项只报不替换", () => {
    const settings = store({
        [STYLE_RECIPES_KEY]: [
            // 旧格式：name 兼容 label、loras 兼容 loraSlots、lora_name / weight 兼容字段、多出来 createdAt
            {
                id: "legacy-1", label: "旧配方", baseModelId: "old-alias", createdAt: "2020-01-01",
                loras: [
                    { lora_name: "old-a.safetensors", weight: "0.7" },
                    { name: "", strength: 1 },
                ],
            },
            { id: "broken", label: "缺字段", baseModelId: "x" },
            null,
        ],
    });
    const recipes = listStyleRecipes(settings);
    assert.equal(recipes.length, 2);
    assert.deepEqual(recipes[0].loraSlots, [{ name: "old-a.safetensors", strength: 0.7 }]);
    assert.deepEqual(recipes[1].loraSlots, []);

    // 底模改名/缺失与 LoRA 缺失只报 missing，配方内容一个字都不改
    const views = listStyleRecipeViews(settings, { modelIds: new Set(["new-alias"]), loraNames: new Set(["another.safetensors"]) });
    assert.deepEqual(views[0].loraSlots, recipes[0].loraSlots);
    assert.equal(views[0].missingModel, true);
    assert.deepEqual(views[0].missingLoras, ["old-a.safetensors"]);
    assert.equal(views[0].missing.length, 2);
    assert.equal(buildStyleRecipeView(recipes[0]).missing.length, 0); // 没有可用集合时不臆报

    // 旧配方可读后能按原 id 重新落库，不会被“清洗”掉
    assert.equal(saveStyleRecipe(settings, { id: "legacy-1", label: "旧配方", baseModelId: "old-alias", loraSlots: SLOTS_A }).id, "legacy-1");
    assert.deepEqual(styleRecipeLoras(settings, "legacy-1", "old-alias"), SLOTS_A);
});

test("风格配方：应用上限 10 条，不改全局 DYNAMIC_LORA_MAX", () => {
    const settings = store();
    const many = Array.from({ length: 14 }, (_, i) => ({ name: `lora-${i}.safetensors`, strength: 0.5 }));
    const saved = saveStyleRecipe(settings, { label: "上限", baseModelId: "m", loraSlots: many });
    assert.equal(saved.loraSlots.length, STYLE_RECIPE_MAX_LORAS);
    assert.equal(styleRecipeLoras(settings, saved.id, "m")?.length, 10);
});

test("风格配方：styleRecipeId 展开进 __loras，走动态 LoRA 通道而非字段寻址", () => {
    const settings = store();
    const saved = saveStyleRecipe(settings, { label: "暖色", baseModelId: "alias-a", loraSlots: SLOTS_A });
    const config = { fields: [{ id: "f1", node: "1", input: "prompt", name: "提示词", type: "text" as const }] };

    // 显式 resolver：按 (配方 id, publicModel().id) 展开，不落字段
    const resolver = (id: string, baseModelId: string) => styleRecipeLoras(settings, id, baseModelId);
    const mapped = fieldValuesForDetailed(config, { model: "alias-a", styleRecipeId: saved.id }, [], resolver);
    assert.deepEqual(mapped.values.__loras, SLOTS_A);
    assert.equal(mapped.report.ignored.includes("styleRecipeId"), false);

    // 底模不匹配 → 静默忽略，行为与没传一样
    const mismatch = fieldValuesForDetailed(config, { model: "model-b", styleRecipeId: saved.id }, [], resolver);
    assert.equal(mismatch.values.__loras, undefined);

    // 显式 loras 优先，不被配方覆盖
    const explicit = [{ name: "manual.safetensors", strength: 0.2 }];
    const override = fieldValuesForDetailed(config, { model: "alias-a", styleRecipeId: saved.id, loras: explicit }, [], resolver);
    assert.deepEqual(override.values.__loras, explicit);

    // 绑定式兜底（生产请求走这条）：HTTP 入口绑定 engine.settings
    bindStyleRecipeStore(settings);
    const bound = fieldValuesForDetailed(config, { model: "alias-a", styleRecipeId: saved.id });
    assert.deepEqual(bound.values.__loras, SLOTS_A);
    bindStyleRecipeStore(null);
});

test("HTTP：GET/POST/DELETE /api/style-recipes 走控制面并返回 ApiResult", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-style-recipes-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:8199" });
    const server = createEngineServer(engine, { token: "t" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (pathname: string, init: RequestInit = {}) =>
        fetch(`${base}${pathname}`, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), authorization: "Bearer t", ...(init.headers ?? {}) } });

    try {
        const empty = await call("/api/style-recipes");
        assert.equal(empty.status, 200);
        assert.deepEqual((await empty.json() as { data: unknown[] }).data, []);

        const created = await call("/api/style-recipes", {
            method: "POST",
            body: JSON.stringify({ label: "暖色", baseModelId: "model-x", loraSlots: SLOTS_A }),
        });
        assert.equal(created.status, 200);
        const recipe = await created.json() as { id: string; label: string; baseModelId: string };
        assert.equal(recipe.label, "暖色");

        const listed = await call("/api/style-recipes?baseModelId=model-x");
        const rows = (await listed.json() as { data: Array<{ id: string; loraSlots: unknown[] }> }).data;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, recipe.id);
        assert.deepEqual(rows[0].loraSlots, SLOTS_A);

        const other = await call("/api/style-recipes?baseModelId=model-y");
        assert.deepEqual((await other.json() as { data: unknown[] }).data, []);

        const removed = await call(`/api/style-recipes/${encodeURIComponent(recipe.id)}`, { method: "DELETE" });
        assert.equal(removed.status, 200);
        assert.deepEqual(await removed.json(), { ok: true, id: recipe.id });

        const missing = await call(`/api/style-recipes/${encodeURIComponent(recipe.id)}`, { method: "DELETE" });
        assert.equal(missing.status, 404);

        const bad = await call("/api/style-recipes", { method: "POST", body: JSON.stringify({ label: "", baseModelId: "m" }) });
        assert.equal(bad.status, 400);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        // Windows 上 SQLite 句柄可能还没释放，清理失败不影响断言结果。
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    }
});

test("legacy model alias recipe remains usable by canonical model name without changing stored history",()=>{
    const settings=store({"models.registry":[{id:"m-one",name:"canonical",alias:"old-alias",workflows:["a.json"]}],
        [STYLE_RECIPES_KEY]:[{id:"recipe",label:"Old",baseModelId:"old-alias",loraSlots:SLOTS_A}]});
    const original=JSON.stringify(settings.get(STYLE_RECIPES_KEY));
    assert.equal(listStyleRecipes(settings,"canonical")[0].baseModelId,"canonical");
    assert.deepEqual(styleRecipeLoras(settings,"recipe","canonical"),SLOTS_A);
    assert.deepEqual(styleRecipeLoras(settings,"recipe","old-alias"),SLOTS_A);
    assert.equal(JSON.stringify(settings.get(STYLE_RECIPES_KEY)),original);
});
