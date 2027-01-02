import { readInputMedia, type InputMedia } from "../runtime/input-media.js";
import { isWorkflowMediaOutput } from "../workflows/media-output.js";
import type { SettingStore } from "../contracts.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { workflowMediaInputs } from "../workflows/media-input-capability.js";
import { listTelaPresets } from "../workflows/tela-preset.js";
import type { Engine } from "../server/engine.js";

/** 模型可绑定的工作流集合：ComfyUI 工作流 + Tela 预设 ID（两者都能作为执行路由目标）。 */
async function availableBindingNames(engine: Engine): Promise<{ comfy: Set<string>; tela: Set<string>; all: Set<string> }> {
    const comfy = new Set((await engine.workflows.list()).map((item) => item.name));
    const tela = new Set(listTelaPresets(engine.settings).map((item) => item.id));
    return { comfy, tela, all: new Set([...comfy, ...tela]) };
}

/**
 * 模型能力层。
 *
 * 与画布 ai.config 的 ChannelModel 对齐，核心是**多对多**：
 *  - 多个模型可以共用同一个工作流（同一张图、不同预设/参数）；
 *  - 一个模型可以按输入场景路由到不同工作流（纯文本 / 单图 / 多图）。
 *
 * 因此模型是独立记录（带路由与参数覆盖），不是"工作流名的派生"；
 * 只有能力（图/视频/音频）和输入槽是从它绑定的工作流图里算出来的。
 */
export type ModelCapability = "image" | "video" | "audio" | "text" | "workflow";
export type InputScenario = "text" | "single" | "multi";

/** 全能模型：候选工作流 + 触发词 + LLM 索引提示词，跑图时由解析结果二次选路。 */
export type OmniCandidate = {
    workflow: string;
    /** 这个工作流可被索引到的触发词/描述关键词，可手动改。 */
    triggers: string[];
    /** 是否参与 LLM 索引（用户勾选）。 */
    enabled: boolean;
    /** LLM 推荐理由（仅展示）。 */
    reason?: string;
    /** 该工作流最少需要的参考图张数（从图里 LoadImage 算）；路由时按用户实际上传张数硬过滤。 */
    minImages?: number;
};

/** 全能模型的解析用例：切解析模型后逐条跑，看是否仍路由到期望工作流。 */
export type OmniTestCase = {
    id: string;
    prompt: string;
    scenario: InputScenario;
    /** 期望命中的工作流名；留空只记录实际结果，不判通过。 */
    expected: string;
    inputMedia?: InputMedia;
};

export type OmniConfig = {
    enabled: boolean;
    /** LLM 解析时用的模型；空=跟随全局默认解析模型。 */
    model?: string;
    /** 给 LLM 的索引提示词：可从一键分析生成，也可手改。 */
    indexPrompt: string;
    /**
     * 模型专属的路由规则（参与实时路由，优先级最高）。
     * 用于「按内容类型二选一」的模型——如文武双全视频模型要判「有明显武打动作→武戏，对话情绪为主→文戏」。
     * 与 indexPrompt 分开存：indexPrompt 是自动生成的索引表（展示用、会被一键分析覆盖），
     * routeRule 是用户手写的判定口径，分析不会覆盖它。配置了它时，触发词零命中也会让解析模型按规则判一次。
     */
    routeRule?: string;
    /** 该全能模型解析/路由时用的思考等级（off/minimal/low/medium/high）；留空跟随全局解析设置。 */
    reasoningEffort?: string;
    candidates: OmniCandidate[];
    /** 各入参场景（text/single/multi）的默认工作流；留空回落到 model.routing。 */
    defaultByScenario?: Partial<Record<InputScenario, string>>;
    /** 解析回归用例，随模型配置持久化。 */
    testCases?: OmniTestCase[];
};

/** 场景路由里"这个场景不支持"的哨兵值，与画布 `WORKFLOW_ROUTE_UNSUPPORTED` 同义。 */
export const ROUTE_UNSUPPORTED = "__unsupported__";

export type EngineModelEntry = {
    id: string;
    name: string;
    /** Legacy stored API identifier; never exposed or edited as a model setting. */
    alias?: string;
    capability?: ModelCapability;
    /** 绑定的工作流（可多个；同一工作流可被多个模型共用）。driver=openai 时为空。 */
    workflows: string[];
    /** 场景 → 工作流名；缺省回落到 workflows[0]。 */
    routing: Partial<Record<InputScenario, string>>;
    /** 场景 → 字段覆盖（在该工作流字段值之上再盖一层）。 */
    params?: Partial<Record<InputScenario, Record<string, unknown>>>;
    /** 执行驱动：`comfyui` 跑工作流；`openai` 直接把请求转发给兼容 OpenAI 的上游；`tela`/`openai-chat` 仅用于对外目录的只读虚拟模型。 */
    driver?: "comfyui" | "openai" | "tela" | "openai-chat";
    /** driver=openai 时的上游（baseUrl 应已带 /v1；apiKey 只在服务端使用，对外一律掩码）。 */
    endpoint?: { baseUrl: string; apiKey?: string; apiFormat?: "openai" | "openai-chat"; upstreamModel?: string };
    exposed?: boolean;
    tags?: string[];
    description?: string;
    /** 迁移来源：`workflow-seed` 表示从工作流自动建出来的默认模型；`tela`/`text` 用于只读目录行。 */
    origin?: "workflow-seed" | "manual" | "canvas-sync" | "omni" | "tela" | "text";
    /** 全能模型配置：LLM 解析 + 入参数量二次索引到候选工作流。 */
    omni?: OmniConfig;
    createdAt: string;
    updatedAt: string;
};

export type ModelPatch = Partial<Omit<EngineModelEntry, "id" | "createdAt" | "updatedAt" | "alias">>;
export type ResolvedModel =
    | { ok: true; model: EngineModelEntry; workflow: string; scenario: InputScenario; params: Record<string, unknown> }
    | { ok: false; reason: "not_found" | "unsupported" | "no_workflow"; scenario: InputScenario };

const REGISTRY_KEY = "models.registry";
const SEEDED_KEY = "models.seededAt";

export function scenarioFromReferenceCount(count: number): InputScenario {
    return count <= 0 ? "text" : count === 1 ? "single" : "multi";
}

function asOmni(value: unknown): OmniConfig | undefined {
    if (!value || typeof value !== "object") return undefined;
    const record = value as Record<string, unknown>;
    const candidates = Array.isArray(record.candidates)
        ? record.candidates.flatMap((item) => {
              const row = item as Record<string, unknown>;
              const workflow = String(row.workflow ?? "").trim();
              if (!workflow) return [];
              return [{
                  workflow,
                  triggers: Array.isArray(row.triggers) ? row.triggers.map(String) : [],
                  enabled: row.enabled !== false,
                  ...(typeof row.reason === "string" ? { reason: row.reason } : {}),
                  ...(typeof row.minImages === "number" && row.minImages >= 0 ? { minImages: row.minImages } : {}),
              }];
          })
        : [];
    return {
        enabled: Boolean(record.enabled),
        ...(typeof record.model === "string" && record.model ? { model: record.model } : {}),
        indexPrompt: String(record.indexPrompt ?? ""),
        ...(typeof record.routeRule === "string" && record.routeRule.trim() ? { routeRule: record.routeRule } : {}),
        ...(typeof record.reasoningEffort === "string" && record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
        candidates,
        ...(record.defaultByScenario && typeof record.defaultByScenario === "object"
            ? { defaultByScenario: record.defaultByScenario as OmniConfig["defaultByScenario"] }
            : {}),
        ...(Array.isArray(record.testCases) ? {
            testCases: record.testCases.flatMap((item, index) => {
                const row = item as Record<string, unknown>;
                const prompt = String(row.prompt ?? "").trim();
                if (!prompt) return [];
                const scenario = ["text", "single", "multi"].includes(String(row.scenario)) ? String(row.scenario) as InputScenario : "text";
                return [{ id: typeof row.id === "string" && row.id ? row.id : `case-${index + 1}`, prompt, scenario, ...(readInputMedia(row.inputMedia) ? {inputMedia: readInputMedia(row.inputMedia)} : {}), expected: String(row.expected ?? "") }];
            }),
        } : {}),
    };
}

function asEntry(value: unknown): EngineModelEntry | null {
    if (!value || typeof value !== "object") return null;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== "string" || typeof record.name !== "string") return null;
    const workflows = Array.isArray(record.workflows) ? record.workflows.map(String).filter(Boolean) : [];
    // 引擎只做一件事：把 ComfyUI 工作流包成 OpenAI 风格接口。
    // OpenAI 上游转发已移除，旧数据里的 driver=openai 记录读入即丢弃。
    if (record.driver === "openai" || record.endpoint) return null;
    const driver = "comfyui" as "comfyui" | "openai";
    const endpointRaw = record.endpoint as Record<string, unknown> | undefined;
    // 上游模型可以没有 workflows（纯 API 模型），但必须有 endpoint
    if (!workflows.length && driver !== "openai") return null;
    if (driver === "openai" && !(endpointRaw && typeof endpointRaw.baseUrl === "string" && endpointRaw.baseUrl)) return null;
    return {
        id: record.id,
        name: record.name,
        ...(typeof record.alias === "string" && record.alias ? { alias: record.alias } : {}),
        ...(typeof record.capability === "string" ? { capability: record.capability as ModelCapability } : {}),
        workflows,
        routing: (record.routing && typeof record.routing === "object" ? record.routing : {}) as EngineModelEntry["routing"],
        ...(record.params && typeof record.params === "object" ? { params: record.params as EngineModelEntry["params"] } : {}),
        ...(record.exposed === false ? { exposed: false } : {}),
        ...(Array.isArray(record.tags) ? { tags: record.tags.map(String) } : {}),
        ...(typeof record.description === "string" ? { description: record.description } : {}),
        ...(record.origin === "workflow-seed" || record.origin === "manual" || record.origin === "canvas-sync" || record.origin === "omni"
            ? { origin: record.origin }
            : {}),
        ...(asOmni(record.omni) ? { omni: asOmni(record.omni) } : {}),
        ...(driver === "openai"
            ? {
                  driver: "openai" as const,
                  endpoint: {
                      baseUrl: String((record.endpoint as Record<string, unknown>).baseUrl),
                      ...(typeof (record.endpoint as Record<string, unknown>).apiKey === "string" && (record.endpoint as Record<string, unknown>).apiKey
                          ? { apiKey: String((record.endpoint as Record<string, unknown>).apiKey) }
                          : {}),
                      ...(((record.endpoint as Record<string, unknown>).apiFormat === "openai-chat" ||
                          (record.endpoint as Record<string, unknown>).apiFormat === "openai")
                          ? { apiFormat: (record.endpoint as Record<string, unknown>).apiFormat as "openai" | "openai-chat" }
                          : {}),
                      ...(typeof (record.endpoint as Record<string, unknown>).upstreamModel === "string" &&
                      (record.endpoint as Record<string, unknown>).upstreamModel
                          ? { upstreamModel: String((record.endpoint as Record<string, unknown>).upstreamModel) }
                          : {}),
                  },
              }
            : {}),
        createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date().toISOString(),
    };
}

export function readRegistry(settings: SettingStore): EngineModelEntry[] {
    const stored = settings.get(REGISTRY_KEY);
    if (!Array.isArray(stored)) return [];
    return stored.map(asEntry).filter((entry): entry is EngineModelEntry => Boolean(entry));
}

function writeRegistry(settings: SettingStore, models: EngineModelEntry[]): void {
    settings.set(REGISTRY_KEY, models);
}

/**
 * 从工作流建一个跑全场景的默认模型。
 * `name` 用工作流名（不是标题）：迁移前调用方就是拿工作流名当模型名，
 * 默认模型必须能被同一个名字解析到，行为才不变。
 */
export function seedModelFor(workflowName: string): EngineModelEntry {
    const now = new Date().toISOString();
    return {
        id: `seed:${workflowName}`,
        name: workflowName,
        workflows: [workflowName],
        routing: { text: workflowName, single: workflowName, multi: workflowName },
        origin: "workflow-seed",
        createdAt: now,
        updatedAt: now,
    };
}

/**
 * 首次启动时按工作流补一批默认模型（迁移的第一步）。
 *
 * 只在"从没播种过"时执行：一旦 `models.seededAt` 落库，就不再自动补。
 * 否则同步完画布那张表之后，没被任何模型引用的工作流会被重新播种成默认模型，
 * 用户又会看到"两边模型不一样"（实测：同步成 16 条，一刷新变 34 条）。
 */
export async function ensureRegistry(engine: Engine): Promise<EngineModelEntry[]> {
    const current = readRegistry(engine.settings);
    if (current.length) return current;
    if (engine.settings.get(SEEDED_KEY)) return current;
    const list = await engine.workflows.list();
    const seeded = list.map((item) => seedModelFor(item.name));
    writeRegistry(engine.settings, seeded);
    engine.settings.set(SEEDED_KEY, new Date().toISOString());
    return seeded;
}

export function listModelEntries(engine: Engine): EngineModelEntry[] {
    return readRegistry(engine.settings);
}

export function createModel(engine: Engine, payload: ModelPatch & { name?: string; workflows?: string[] }): EngineModelEntry {
    const name = String(payload.name ?? "").trim();
    const workflows = (payload.workflows ?? []).map(String).filter(Boolean);
    if (payload.driver === "openai" || payload.endpoint) throw new Error("执行引擎不再支持 OpenAI 上游转发，只能建 ComfyUI 工作流模型");
    const driver = "comfyui" as "comfyui" | "openai";
    if (!name) throw new Error("模型名不能为空");
    if (driver === "comfyui" && !workflows.length) throw new Error("至少要绑定一个工作流");
    const existing = readRegistry(engine.settings);
    if (existing.some((model) => model.name === name || model.alias === name)) throw new Error(`模型名已存在或被旧调用标识占用：${name}`);
    const now = new Date().toISOString();
    const entry: EngineModelEntry = {
        id: `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        workflows,
        routing: payload.routing ?? (workflows[0] ? { text: workflows[0], single: workflows[0], multi: workflows[0] } : {}),
        origin: payload.origin ?? "manual",
        createdAt: now,
        updatedAt: now,
        ...(payload.capability ? { capability: payload.capability } : {}),
        ...(driver === "openai" && payload.endpoint ? { driver: "openai" as const, endpoint: payload.endpoint } : {}),
        ...(payload.params ? { params: payload.params } : {}),
        ...(payload.tags ? { tags: payload.tags } : {}),
        ...(payload.description ? { description: payload.description } : {}),
        ...(payload.omni ? { omni: payload.omni } : {}),
        ...(payload.exposed === false ? { exposed: false } : {}),
    };
    writeRegistry(engine.settings, [...existing, entry]);
    return entry;
}

export function updateModel(engine: Engine, id: string, patch: ModelPatch): EngineModelEntry {
    const models = readRegistry(engine.settings);
    const index = models.findIndex((model) => model.id === id || model.name === id);
    if (index < 0) throw new Error(`模型不存在：${id}`);
    const current = models[index];
    if (patch.name && patch.name !== current.name && models.some((model) => model.id !== current.id && (model.name === patch.name || model.alias === patch.name))) {
        throw new Error(`模型名已存在：${patch.name}`);
    }
    // Older clients may still send an alias. Do not create or change one.
    const { alias: _legacyAlias, ...editable } = patch as ModelPatch & { alias?: unknown };
    const next: EngineModelEntry = {
        ...current,
        ...editable,
        workflows: patch.workflows?.length ? patch.workflows.map(String) : current.workflows,
        updatedAt: new Date().toISOString(),
    };
    models[index] = next;
    writeRegistry(engine.settings, models);
    return next;
}

/**
 * 工作流被删除后，从所有模型的 workflows / routing / omni 候选里清掉对它的引用。
 * 模型的其它引用保留；routing 清空后 resolveWorkflow 会回落到 workflows[0]。
 * 返回被改动的模型数，供删除接口回报。
 */
export function pruneWorkflowReferences(engine: Engine, workflowName: string): number {
    const models = readRegistry(engine.settings);
    let touched = 0;
    const next = models.map((model) => {
        const workflows = (model.workflows ?? []).filter((name) => name !== workflowName);
        const routing = { ...(model.routing ?? {}) };
        for (const scenario of ["text", "single", "multi"] as InputScenario[]) {
            if (routing[scenario] === workflowName) delete routing[scenario];
        }
        const omni = model.omni ? {
            ...model.omni,
            candidates: (model.omni.candidates ?? []).filter((candidate) => candidate.workflow !== workflowName),
            ...(model.omni.defaultByScenario ? {
                defaultByScenario: Object.fromEntries(
                    Object.entries(model.omni.defaultByScenario).filter(([, value]) => value !== workflowName),
                ) as OmniConfig["defaultByScenario"],
            } : {}),
        } : undefined;
        const changed =
            workflows.length !== (model.workflows ?? []).length ||
            JSON.stringify(routing) !== JSON.stringify(model.routing ?? {}) ||
            JSON.stringify(omni) !== JSON.stringify(model.omni);
        if (!changed) return model;
        touched += 1;
        return { ...model, workflows, routing, ...(omni ? { omni } : {}), updatedAt: new Date().toISOString() };
    });
    if (touched) writeRegistry(engine.settings, next);
    return touched;
}

export function deleteModel(engine: Engine, id: string): boolean {
    const models = readRegistry(engine.settings);
    const next = models.filter((model) => model.id !== id && model.name !== id);
    writeRegistry(engine.settings, next);
    return next.length !== models.length;
}

export function duplicateModel(engine: Engine, id: string, name?: string): EngineModelEntry {
    const source = readRegistry(engine.settings).find((model) => model.id === id || model.name === id);
    if (!source) throw new Error(`模型不存在：${id}`);
    const base = name?.trim() || `${source.name} 副本`;
    const existing = readRegistry(engine.settings);
    let candidate = base;
    let index = 2;
    while (existing.some((model) => model.name === candidate || model.alias === candidate)) candidate = `${base} ${index++}`;
    return createModel(engine, { ...source, name: candidate });
}

/** Canonical names take precedence. Old unique aliases remain lookup-only so
 * previously saved Canvas model IDs and task replays do not break. */
export function findRegisteredModel(settings: SettingStore, name: string): EngineModelEntry | undefined {
    const models = readRegistry(settings);
    const exact = models.find(entry => entry.name === name);
    if (exact) return exact;
    const legacy = models.filter(entry => entry.alias === name);
    return legacy.length === 1 ? legacy[0] : undefined;
}

/** 按模型名和参考图数量决定工作流及参数覆盖。 */
export function resolveModel(engine: Engine, value: unknown, referenceCount = 0): ResolvedModel {
    const scenario = scenarioFromReferenceCount(referenceCount);
    const raw = String(value ?? "").trim();
    if (!raw) return { ok: false, reason: "not_found", scenario };
    const model = findRegisteredModel(engine.settings, raw);
    if (!model) return { ok: false, reason: "not_found", scenario };
    let workflow = model.routing?.[scenario] ?? model.workflows[0];
    let effective = scenario;
    // 只带 1 张参考图，但工作流声明了多个图片槽（只登记了 multi）时，允许降级到 multi：
    // 少给一张参考图不应该直接判死，未映射的槽维持工作流默认值。
    if (workflow === ROUTE_UNSUPPORTED && scenario === "single") {
        const multi = model.routing?.multi;
        if (multi && multi !== ROUTE_UNSUPPORTED) {
            workflow = multi;
            effective = "multi";
        }
    }
    if (!workflow) return { ok: false, reason: "no_workflow", scenario };
    if (workflow === ROUTE_UNSUPPORTED) return { ok: false, reason: "unsupported", scenario };
    return { ok: true, model, workflow, scenario: effective, params: model.params?.[effective] ?? {} };
}

export function capabilityOf(outputs: Array<{ id: string; classType: string }>): ModelCapability {
    const types = outputs.map((node) => node.classType);
    if (types.some((name) => /video|VHS|SaveVideo|VHS_VideoCombine|CreateVideo/i.test(name))) return "video";
    if (types.some((name) => /image|SaveImage|PreviewImage/i.test(name))) return "image";
    if (types.some((name) => /audio|SaveAudio|AudioSave|TTS/i.test(name))) return "audio";
    return "workflow";
}

function flatten(graph: Record<string, unknown>): Record<string, { class_type?: string; inputs?: Record<string, unknown> }> {
    return (Array.isArray((graph as { nodes?: unknown }).nodes) ? convertComfyWorkflowToApi(graph) : graph) as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
}

function outputNodesOf(graph: Record<string, unknown>, declared: string[] = []) {
    const api = flatten(graph);
    const wanted = new Set(declared.map(String));
    const picked = Object.entries(api)
        .filter(([id]) => (wanted.size ? wanted.has(id) : true))
        .map(([id, node]) => ({ id, classType: String(node?.class_type ?? "") }))
        .filter((node) => node.classType);
    if (wanted.size && picked.length) return picked;
    // Prefer actual output sinks to terminal but disconnected loaders, e.g. a
    // VHS_LoadVideo leaf next to a SaveImage must not turn an image model into video.
    const media = picked.filter(node => isWorkflowMediaOutput(api[node.id]));
    if (media.length) return media;
    const hasDownstream = new Set<string>();
    for (const node of Object.values(api)) {
        for (const value of Object.values(node?.inputs ?? {})) {
            if (Array.isArray(value) && typeof value[0] === "string") hasDownstream.add(value[0]);
        }
    }
    return Object.entries(api)
        .filter(([id]) => !hasDownstream.has(id))
        .map(([id, node]) => ({ id, classType: String(node?.class_type ?? "") }))
        .filter((node) => node.classType);
}

/** 按工作流的输出节点判定它产出图片/视频/音频，供全能模型按能力筛选候选。 */
export function workflowCapability(graph: Record<string, unknown>, declared: string[] = []): ModelCapability {
    return capabilityOf(outputNodesOf(graph, declared));
}

export type ModelView = EngineModelEntry & {
    capability_resolved: ModelCapability;
    routing_resolved: Record<InputScenario, string | null>;
    missing: string[];
    inputs: { images: number; videos: number; audios: number; image_field_ids: string[] };
    duration: { node_id: string; input: string; unit: string } | null;
    output_nodes: Array<{ id: string; classType: string }>;
    field_count: number;
    exposed: boolean;
    /** 由 `/v1/models` 派生、不落注册表的只读目录行（Tela 预设、default-text）。 */
    readonly?: boolean;
    /** 只读目录行可切换对外暴露，但不能编辑工作流/路由。 */
    catalog_extra?: boolean;
    /** 只读目录行是否可直接删除（Tela 预设可删，内置入口只能关暴露）。 */
    deletable?: boolean;
    /** 只读目录行的媒体输入类型（对外 `media_inputs` 数组）。 */
    media_inputs?: string[];
};

/** 给 UI 用：模型记录 + 从它主工作流派生的能力/输入槽。 */
export async function buildModelViews(engine: Engine): Promise<ModelView[]> {
    await ensureRegistry(engine);
    const models = readRegistry(engine.settings);
    const { comfy: comfyNames, tela: telaIds, all: workflowNames } = await availableBindingNames(engine);
    const views: ModelView[] = [];

    for (const model of models) {
        // Disabling the text scene must not erase the model's inferred output
        // capability (and drop the other scenes' output filter in the editor).
        const primary = model.routing?.text && model.routing.text !== ROUTE_UNSUPPORTED ? model.routing.text : model.workflows[0];
        let capability: ModelCapability = model.capability ?? "workflow";
        let inputs: ModelView["inputs"] = { images: 0, videos: 0, audios: 0, image_field_ids: [] };
        let duration: ModelView["duration"] = null;
        let outputNodes: ModelView["output_nodes"] = [];
        let fieldCount = 0;
        if (primary && comfyNames.has(primary)) {
            const detail = await engine.workflows.get(primary);
            outputNodes = outputNodesOf(detail.workflow, detail.config.outputNodes);
            const media = workflowMediaInputs(flatten(detail.workflow), detail.config.fields ?? [], detail.config.outputNodes);
            inputs = { images: media.images.length, videos: media.videos.length, audios: media.audios.length, image_field_ids: media.images };
            if (!model.capability) capability = capabilityOf(outputNodes);
            duration = detail.config.durationTarget
                ? { node_id: detail.config.durationTarget.nodeId, input: detail.config.durationTarget.input, unit: detail.config.durationTarget.unit }
                : null;
            fieldCount = detail.config.fields?.length ?? 0;
        } else if (primary && telaIds.has(primary) && !model.capability) {
            capability = "video";
        }
        const missingFiles = model.workflows.filter((name) => !workflowNames.has(name));
        views.push({
            ...model,
            capability_resolved: capability,
            routing_resolved: {
                text: model.routing?.text ?? model.workflows[0] ?? null,
                single: model.routing?.single ?? model.workflows[0] ?? null,
                multi: model.routing?.multi ?? model.workflows[0] ?? null,
            },
            missing: missingFiles,
            inputs,
            duration,
            output_nodes: outputNodes,
            field_count: fieldCount,
            // 绑定的工作流一个都不在 = 这个模型必然跑不起来：即便用户没手动关，也不对外暴露
            exposed: model.exposed !== false && missingFiles.length < model.workflows.length,
        });
    }
    return views;
}

export function publicModel(view: ModelView) {
    const driver = view.driver ?? "comfyui";
    return {
        driver,
        ...(driver === "openai" && view.endpoint
            ? { upstream: { baseUrl: view.endpoint.baseUrl, model: view.endpoint.upstreamModel ?? view.name, apiFormat: view.endpoint.apiFormat ?? "openai" } }
            : {}),
        id: view.name,
        object: "model" as const,
        created: 0,
        owned_by: "comfyui2api",
        title: view.name,
        capability: view.capability_resolved,
        media_inputs: view.inputs,
        duration: view.duration,
        field_count: view.field_count,
        routing: view.routing_resolved,
        workflows: view.workflows,
        tags: view.tags ?? [],
        ...(view.description ? { description: view.description } : {}),
    };
}


/** 画布 ai.config 里的模型（`kind=comfyui` 渠道带 workflows/workflowRouting）。 */
export type SyncedModelInput = {
    name: string;
    capability?: ModelCapability;
    driver?: "comfyui" | "openai";
    endpoint?: { baseUrl: string; apiKey?: string; apiFormat?: "openai" | "openai-chat"; upstreamModel?: string };
    workflows?: string[];
    workflowRouting?: Partial<Record<InputScenario, string>>;
    workflowParams?: Partial<Record<InputScenario, Record<string, unknown>>>;
    exposed?: boolean;
    description?: string;
};

export type SyncResult = {
    created: string[];
    updated: string[];
    removed: string[];
    unchanged: string[];
    /** 绑定了但引擎库里没有的工作流（不阻断同步，UI 会标红）。 */
    missingWorkflows: string[];
};

/**
 * 用画布侧模型表整表覆盖引擎的模型表。
 *
 * 为什么要"对等"：画布 `ai.config` 才是用户维护的那份真表（别名、多工作流、场景路由、
 * `__unsupported__` 哨兵），引擎自己按工作流播种出来的 38 条只是占位。两边不一致时
 * 用户看到的模型列表就对不上，所以同步方向上以画布为准。
 *
 * `prune` 为 true 时删掉画布里已经不存在的引擎侧模型（只删 `workflow-seed` / `canvas-sync`，
 * 手建的 `manual` 保留）。没被任何模型引用的工作流仍然可以按文件名直调（resolveModel 的回落路径）。
 */
export async function syncModels(
    engine: Engine,
    input: { channel?: string; models: SyncedModelInput[]; prune?: boolean },
): Promise<SyncResult> {
    const channel = input.channel ?? "local-comfyui";
    const existing = readRegistry(engine.settings);
    const byName = new Map(existing.map((model) => [model.name, model]));
    const workflowNames = (await availableBindingNames(engine)).all;
    const result: SyncResult = { created: [], updated: [], removed: [], unchanged: [], missingWorkflows: [] };
    const missing = new Set<string>();
    const now = new Date().toISOString();
    const incoming = new Map<string, EngineModelEntry>();

    for (const item of input.models) {
        const name = String(item.name ?? "").trim();
        if (!name) continue;
        const driver = item.driver === "openai" ? "openai" : "comfyui";
        // 画布同步过来的工作流名可能已经改名/删除：只收存在的文件，陈旧引用就地丢弃，
        // 不再写进 registry 变成「缺失」。missingWorkflows 仍回报给调用方用于排查。
        const rawWorkflows = (item.workflows ?? []).map(String).filter(Boolean);
        const workflows = rawWorkflows.filter((name) => workflowNames.has(name));
        if (driver === "comfyui" && !workflows.length) continue;
        if (driver === "openai" && !item.endpoint?.baseUrl) continue;
        for (const workflow of rawWorkflows) if (!workflowNames.has(workflow)) missing.add(workflow);
        for (const workflow of Object.values(item.workflowRouting ?? {})) {
            if (workflow && workflow !== ROUTE_UNSUPPORTED && !workflowNames.has(workflow)) missing.add(workflow);
        }
        const routing: Partial<Record<InputScenario, string>> = {};
        for (const scenario of ["text", "single", "multi"] as InputScenario[]) {
            const value = item.workflowRouting?.[scenario];
            if (value && (value === ROUTE_UNSUPPORTED || workflowNames.has(String(value)))) routing[scenario] = String(value);
        }
        const next: EngineModelEntry = {
            id: byName.get(name)?.id ?? `sync:${channel}:${name}`,
            name,
            workflows,
            routing,
            ...(item.capability ? { capability: item.capability } : {}),
            ...(driver === "openai" && item.endpoint ? { driver: "openai" as const, endpoint: item.endpoint } : {}),
            ...(item.workflowParams ? { params: item.workflowParams } : {}),
            ...(byName.get(name)?.alias ? { alias: byName.get(name)!.alias } : {}),
            ...(item.description ? { description: item.description } : {}),
            ...(item.exposed === false ? { exposed: false } : {}),
            origin: "canvas-sync",
            createdAt: byName.get(name)?.createdAt ?? now,
            updatedAt: now,
        };
        incoming.set(name, next);
    }

    const kept: EngineModelEntry[] = [];
    for (const model of existing) {
        const replacement = incoming.get(model.name);
        if (replacement) {
            const same =
                JSON.stringify(model.workflows) === JSON.stringify(replacement.workflows) &&
                JSON.stringify(model.routing) === JSON.stringify(replacement.routing) &&
                JSON.stringify(model.params ?? {}) === JSON.stringify(replacement.params ?? {}) &&
                JSON.stringify(model.endpoint ?? null) === JSON.stringify(replacement.endpoint ?? null) &&
                (model.driver ?? "comfyui") === (replacement.driver ?? "comfyui") &&
                model.capability === replacement.capability &&
                (model.exposed !== false) === (replacement.exposed !== false);
            if (same) {
                result.unchanged.push(model.name);
                kept.push(model);
                continue;
            }
            result.updated.push(model.name);
            kept.push(replacement);
            continue;
        }
        // 画布里没有这条：只清掉播种/同步来的，手建的保留
        if (input.prune !== false && (model.origin === "workflow-seed" || model.origin === "canvas-sync")) {
            result.removed.push(model.name);
            continue;
        }
        kept.push(model);
    }
    for (const [name, model] of incoming) {
        if (!byName.has(name)) {
            result.created.push(name);
            kept.push(model);
        }
    }

    writeRegistry(engine.settings, kept);
    engine.settings.set(SEEDED_KEY, engine.settings.get(SEEDED_KEY) ?? new Date().toISOString());
    result.missingWorkflows = [...missing].sort();
    return result;
}
