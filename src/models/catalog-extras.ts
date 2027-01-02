/**
 * `/v1/models`（对外目录）与 `/api/models`（控制台列表）共享的非注册表模型来源。
 *
 * 工作流与模型分离：Tela 预设是场景路由的目标（由 `/api/tela-workflows` 管理），
 * 不作为 model 出现在对外目录；model 目录只列 models 注册表条目与本文件追加的默认文本模型。
 * 两端从同一份 `catalogExtras` 派生，保证前后端模型列表一致。
 */
import { TELA_H3_MODEL, TELA_MAGI_MODEL } from "../runtime/tela-h3.js";
import type { TelaPreset } from "../workflows/tela-preset.js";
import { DEFAULT_TEXT_MODEL_ID, resolveTextModel, setTextModelsExposed, textModelsExposed } from "../server/text-channels.js";
import type { Engine } from "../server/engine.js";
import type { ModelView } from "./registry.js";

const HIDDEN_KEY = "catalog.hidden.v1";

/** Tela 执行详情的模型描述；仅用于 `/v1/models/<id>` 与场景路由计划，不进入 `/v1/models` 目录。 */
export const publicTelaModel = {
    id: TELA_H3_MODEL, object: "model" as const, created: 0, owned_by: "comfyui2api",
    title: "Tela · MiniMax H3", capability: "video", model_type: "video", driver: "tela",
    media_inputs: ["images", "videos", "audios"], routing: {}, workflows: [],
    tags: ["video"], field_count: 0, duration: null,
};

/** AIwood MAGI-2 Tela 端点（独立服务于 :8768）；与 H3 分开描述。 */
export const publicTelaMagiModel = {
    ...publicTelaModel, id: TELA_MAGI_MODEL, title: "Tela · MAGI-2",
};

export const telaCatalogItem = (preset: TelaPreset) => ({
    ...(preset.family === "magi2" || preset.id.startsWith("tela-magi2-preset-") ? publicTelaMagiModel : publicTelaModel),
    id: preset.id, title: preset.title, created: Math.floor(Date.parse(preset.createdAt) / 1000),
});

export type CatalogExtra = ReturnType<typeof catalogExtras>[number];

function hiddenIds(engine: Engine): Set<string> {
    const value = engine.settings.get(HIDDEN_KEY);
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);
}

function setHidden(engine: Engine, ids: Set<string>) {
    engine.settings.set(HIDDEN_KEY, [...ids]);
}

/** 全部可追加目录项（含已隐藏），供暴露开关按 ID 定位。 */
export function catalogExtras(engine: Engine) {
    const out: Array<Record<string, unknown>> = [];
    const text = resolveTextModel(engine, DEFAULT_TEXT_MODEL_ID);
    if (text) out.push({
        id: DEFAULT_TEXT_MODEL_ID,
        object: "model",
        created: 0,
        owned_by: "comfyui2api",
        title: DEFAULT_TEXT_MODEL_ID,
        capability: "text",
        driver: "openai-chat",
        channel: text.channelName,
        upstream_model: text.upstreamModel,
        reasoning_effort: text.reasoningEffort || null,
        reasoning_off_style: text.reasoningOffStyle,
        media_inputs: [],
        routing: {},
        workflows: [],
        tags: ["text"],
        field_count: 0,
        duration: null,
    });
    return out;
}

/** 对外 `/v1/models` 追加的非注册表模型：按开关暴露的 default-text。 */
export function publicCatalogExtras(engine: Engine) {
    const hidden = hiddenIds(engine);
    return catalogExtras(engine).filter((item) => {
        if (hidden.has(String(item.id))) return false;
        if (item.id === DEFAULT_TEXT_MODEL_ID) return textModelsExposed(engine);
        return true;
    });
}

/** 控制台 `/api/models` 的只读虚拟行：与对外目录一一对应，不参与工作流/路由编辑，可切暴露。 */
export function controlCatalogExtras(engine: Engine): ModelView[] {
    return publicCatalogExtras(engine).map((item) => controlCatalogView(item, true));
}

function controlCatalogView(item: Record<string, unknown>, exposed: boolean): ModelView {
    const now = new Date(0).toISOString();
    const id = String(item.id);
    const capability = String(item.capability) as ModelView["capability_resolved"];
    const title = String(item.title ?? id);
    const inputs = Array.isArray(item.media_inputs) ? item.media_inputs.map(String) : [];
    return {
        id,
        name: id,
        capability,
        workflows: [],
        routing: {},
        driver: "openai-chat",
        exposed,
        tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
        description: title !== id ? title : undefined,
        origin: "text",
        readonly: true,
        catalog_extra: true,
        deletable: false,
        createdAt: now,
        updatedAt: now,
        capability_resolved: capability,
        routing_resolved: { text: null, single: null, multi: null },
        missing: [],
        inputs: { images: 0, videos: 0, audios: 0, image_field_ids: [] },
        media_inputs: inputs,
        duration: null,
        output_nodes: [],
        field_count: Number(item.field_count ?? 0),
    } as ModelView;
}

/** 在控制台切换目录附加项的暴露状态；返回更新后的视图，不存在时返回 null。 */
export function setCatalogExtraExposed(engine: Engine, id: string, exposed: boolean): ModelView | null {
    const item = catalogExtras(engine).find((row) => row.id === id);
    if (!item) return null;
    const hidden = hiddenIds(engine);
    if (id === DEFAULT_TEXT_MODEL_ID) setTextModelsExposed(engine, exposed);
    if (exposed) hidden.delete(id); else hidden.add(id);
    setHidden(engine, hidden);
    return controlCatalogView(item, exposed);
}

/** 目录附加项均为内置入口，只能关暴露；Tela 预设通过 `/api/tela-workflows/<id>` 删除。 */
export function deleteCatalogExtra(_engine: Engine, _id: string): boolean {
    return false;
}
