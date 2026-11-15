import type { SettingStore } from "../contracts.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { workflowMediaInputs } from "../workflows/media-input-capability.js";
import type { Engine } from "../server/engine.js";

/**
 * 模型能力层：把"工作流"提升成"可调用的模型"。
 *
 * 为什么要有这一层：工作流是图，模型是"输入槽 + 能力 + 参数"的契约。画布的
 * ai.config 渠道当年干的就是这件事；引擎独立后必须自带，否则对外只剩一张文件列表，
 * 谁也判断不出某个工作流能不能吃图、出的是视频还是音频。
 *
 * 能力全部**从图与字段派生**，不手填：输出节点的 class_type 决定产物类型，字段的
 * node/input + 目标节点类型决定输入槽。只有"是否对外暴露 / 别名 / 标签 / 描述"
 * 这类人的判断才落库（settings: models.overrides）。
 */
export type ModelCapability = "image" | "video" | "audio" | "workflow";

export type EngineModel = {
    /** 模型 id = 工作流名（RunningHub 档案是 `rh:<profileId>`）。 */
    id: string;
    source: "workflow" | "runninghub";
    name: string;
    title: string;
    capability: ModelCapability;
    run_target: string;
    builtin: boolean;
    exposed: boolean;
    alias?: string;
    tags: string[];
    description?: string;
    field_count: number;
    inputs: { images: number; videos: number; audios: number; image_field_ids: string[] };
    duration: { node_id: string; input: string; unit: string } | null;
    outputs: string[];
    output_nodes: Array<{ id: string; class_type: string }>;
};

export type ModelOverride = { exposed?: boolean; capability?: ModelCapability; alias?: string; tags?: string[]; description?: string };
export type ModelOverrides = Record<string, ModelOverride>;

const OVERRIDES_KEY = "models.overrides";

function readOverrides(settings: SettingStore): ModelOverrides {
    const stored = settings.get(OVERRIDES_KEY);
    return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as ModelOverrides) : {};
}

export function setModelOverride(settings: SettingStore, id: string, patch: ModelOverride): ModelOverrides {
    const current = readOverrides(settings);
    const next = { ...current, [id]: { ...(current[id] ?? {}), ...patch } };
    settings.set(OVERRIDES_KEY, next);
    return next;
}

/**
 * 产物类型由输出节点决定，按"视频 > 图像 > 音频 > 图"的优先级取一个主能力。
 * 只看输出节点，不看工作流名——名字是用户随便起的。
 */
export function capabilityOf(outputs: Array<{ id: string; classType: string }>): ModelCapability {
    const types = outputs.map((node) => node.classType);
    if (types.some((name) => /video|VHS|SaveVideo|VHS_VideoCombine|CreateVideo/i.test(name))) return "video";
    if (types.some((name) => /image|SaveImage|PreviewImage/i.test(name))) return "image";
    if (types.some((name) => /audio|SaveAudio|AudioSave|TTS/i.test(name))) return "audio";
    return "workflow";
}

function flatten(graph: Record<string, unknown>): Record<string, { class_type?: string }> {
    return (Array.isArray((graph as { nodes?: unknown }).nodes) ? convertComfyWorkflowToApi(graph) : graph) as Record<string, { class_type?: string }>;
}

function outputNodesOf(graph: Record<string, unknown>, declared: string[] = []) {
    const api = flatten(graph);
    const wanted = new Set(declared.map(String));
    const picked = Object.entries(api)
        .filter(([id]) => (wanted.size ? wanted.has(id) : true))
        .map(([id, node]) => ({ id, classType: String(node?.class_type ?? "") }))
        .filter((node) => node.classType);
    if (wanted.size && picked.length) return picked;
    // 没声明输出节点时，按"这个节点没有任何下游"兜底（图里真实的叶子节点）
    const hasDownstream = new Set<string>();
    for (const node of Object.values(api)) {
        for (const value of Object.values((node as { inputs?: Record<string, unknown> }).inputs ?? {})) {
            if (Array.isArray(value) && typeof value[0] === "string") hasDownstream.add(value[0]);
        }
    }
    return Object.entries(api)
        .filter(([id]) => !hasDownstream.has(id))
        .map(([id, node]) => ({ id, classType: String(node?.class_type ?? "") }))
        .filter((node) => node.classType);
}

export async function buildModels(engine: Engine): Promise<EngineModel[]> {
    const overrides = readOverrides(engine.settings);
    const list = await engine.workflows.list();
    const models: EngineModel[] = [];

    for (const item of list) {
        const detail = await engine.workflows.get(item.name);
        const outputs = outputNodesOf(detail.workflow, detail.config.outputNodes);
        const media = workflowMediaInputs(flatten(detail.workflow), detail.config.fields ?? [], detail.config.outputNodes);
        const override = overrides[item.name] ?? {};
        models.push({
            id: item.name,
            source: "workflow",
            name: item.name,
            title: item.title || item.name,
            capability: override.capability ?? capabilityOf(outputs),
            run_target: detail.config.runTarget ?? "local",
            builtin: Boolean(item.builtin),
            exposed: override.exposed !== false,
            ...(override.alias ? { alias: override.alias } : {}),
            tags: override.tags ?? [],
            ...(override.description ? { description: override.description } : {}),
            field_count: detail.config.fields?.length ?? 0,
            inputs: { images: media.images.length, videos: media.videos.length, audios: media.audios.length, image_field_ids: media.images },
            duration: detail.config.durationTarget ? { node_id: detail.config.durationTarget.nodeId, input: detail.config.durationTarget.input, unit: detail.config.durationTarget.unit } : null,
            outputs: detail.config.outputNodes ?? outputs.map((node) => node.id),
            output_nodes: outputs.map((node) => ({ id: node.id, class_type: node.classType })),
        });
    }

    // 云端：RunningHub 档案也是可调用模型（它有自己的字段映射与站点）
    for (const profile of engine.runningHub.listWorkflowProfiles()) {
        const id = `rh:${profile.id}`;
        const override = overrides[id] ?? {};
        const enabledFields = (profile.fields ?? []).filter((field) => field.enabled !== false);
        models.push({
            id,
            source: "runninghub",
            name: profile.name || profile.id,
            title: profile.name || profile.id,
            capability: override.capability ?? "workflow",
            run_target: "cloud",
            builtin: false,
            exposed: override.exposed === true,
            ...(override.alias ? { alias: override.alias } : {}),
            tags: override.tags ?? [],
            ...(override.description ? { description: override.description } : {}),
            field_count: enabledFields.length,
            inputs: {
                images: enabledFields.filter((field) => field.source === "image").length,
                videos: enabledFields.filter((field) => field.source === "video").length,
                audios: enabledFields.filter((field) => field.source === "audio").length,
                image_field_ids: [],
            },
            duration: null,
            outputs: [],
            output_nodes: [],
        });
    }

    return models;
}

export function publicModel(model: EngineModel) {
    return {
        id: model.alias || model.id,
        object: "model" as const,
        created: 0,
        owned_by: `media-engine:${model.source}`,
        title: model.title,
        capability: model.capability,
        media_inputs: model.inputs,
        duration: model.duration,
        field_count: model.field_count,
        run_target: model.run_target,
        tags: model.tags,
        ...(model.description ? { description: model.description } : {}),
    };
}
