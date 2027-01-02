import type { WorkflowConfig, ProvisionNotify } from "../contracts.js";
import { WorkflowRequestConflict, workflowRequestSignature } from "../workflows/executor.js";
import { ExecutionOnlyError, executionOnlyRequested, assertNoClientExecutionMetadata, readExecutionOnlyEvidence, strictPromptField, strictWorkflowValues } from "../workflows/execution-only.js";
import fs from "node:fs/promises";
import nodeFs from "node:fs";
import { applyGraphLinkEdit, applyGraphNodeValueEdit, listGraphLinks, listGraphNodeValues, type GraphLinkEdit } from "../workflows/graph-links.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { detectRoles, roleCoverage } from "../workflows/standard-fields.js";
import { fieldIdFor, suggestStandardFields } from "../workflows/standard-field-suggest.js";
import { openInComfy } from "../comfyui/open-in-comfy.js";
import { loadInstances } from "../comfyui/instances.js";
import { ComfySourceFileMissing, readLocalComfyWorkflow } from "../comfyui/local-workflow-file.js";
import { findUiWorkflowFile } from "../workflows/ui-workflow-file.js";
import { readRunnerCatalog } from "../comfyui/runner-catalog.js";
import { convertApiWorkflowToUi, loadObjectInfo } from "../workflows/api-to-ui.js";
import nodePath from "node:path";
import { workflowMediaInputs } from "../workflows/media-input-capability.js";
import { findLoraChain, listLoras, setLoraChain, type LoraSlot } from "../workflows/lora-chain.js";
import { listLocalLoras } from "../comfyui/local-lora-catalog.js";
import { listLocalH3Catalog, type LocalH3Catalog } from "../comfyui/h3-local-catalog.js";
import { readWorkflowLivePreview } from "../workflows/live-preview.js";
import { clearCompileCache } from "./llm.js";
import { listModelEntries, pruneWorkflowReferences, workflowCapability, type ModelCapability } from "../models/registry.js";
import type { WorkflowSourceLink } from "../workflows/store.js";
import type { Engine } from "./engine.js";
import { createNativeTelaPreset, duplicateTelaPreset, editTelaPreset, isH3VideoWorkflow, isTelaPresetId, listTelaPresets, matchTelaCheckpoint, normalizeTelaLlm, normalizeTelaPresetDefaults, previewTelaPreset, removeTelaPreset, saveTelaPreset, telaPresetId } from "../workflows/tela-preset.js";
import { applyTelaLlm } from "./tela-llm.js";
import { readInputMedia } from "../runtime/input-media.js";
import { telaSamplerChoices } from "../runtime/tela-options.js";
import { bareTelaCheckpoint, type TelaFamily } from "../runtime/tela-h3.js";

/**
 * 引擎自己的工作流管理面（`/api/*`）。
 *
 * 与 `/v1/*`（对模型调用的协议面）分开：这里是"人改库"的控制台接口——工作流 CRUD、
 * 字段配置、导入导出、跑一次、看任务。画布要管库就走这里，不需要 import 引擎代码。
 */
export type ApiResult = { status: number; body: unknown } | { status: number; raw: Buffer; mimeType: string; filename?: string };

const NAME_PREFIX = "/api/workflows/";

const telaCatalogKey = "tela.catalog.snapshot.v1";
const telaMagiCatalogKey = "tela-magi.catalog.snapshot.v1";
type TelaCatalogSnapshot = { endpoint: string; data: string[]; loras: string[]; observedAt: string };
type TelaLike = Engine["tela"];
function cachedTelaCatalog(engine: Engine, instance: TelaLike = engine.tela): TelaCatalogSnapshot | undefined {
    const row = engine.settings.get(instance?.family === "magi2" ? telaMagiCatalogKey : telaCatalogKey) as TelaCatalogSnapshot | undefined;
    if (row && row.endpoint === instance?.serviceUrl() && Array.isArray(row.data) && Array.isArray(row.loras) && typeof row.observedAt === "string") return row;
}
function telaCatalogError(cause: unknown) {
    const message = cause instanceof Error ? cause.message : "";
    if (/HTTP (401|403)/.test(message)) return "Tela 已拒绝目录请求，请检查服务鉴权";
    if (/HTTP 404/.test(message)) return "Tela 模型目录接口不存在（HTTP 404），请检查服务地址和版本";
    if (/格式无效/.test(message)) return "Tela 模型目录响应格式无效，请检查服务版本";
    return "Tela 目录暂不可达，可能未启动或正在加载";
}
async function fetchTelaCatalog(engine: Engine, instance: TelaLike = engine.tela) {
    if (!instance) throw new Error("尚未配置 Tela 服务");
    const { data, loras } = await instance.videoCatalog();
    const snapshot = { endpoint: instance.serviceUrl(), data, loras, observedAt: new Date().toISOString() };
    engine.settings.set(instance.family === "magi2" ? telaMagiCatalogKey : telaCatalogKey, snapshot);
    return snapshot;
}
function comfyH3Catalog(engine: Engine): Promise<LocalH3Catalog> {
    return listLocalH3Catalog(String(engine.settings.get("comfyui.localRootDir") || ""));
}
function unionNames(...groups: string[][]): string[] {
    return [...new Set(groups.flat().filter(Boolean))].sort((a, b) => a.localeCompare(b));
}
/** 从受信任的部署参数读取 Tela 主模型根，不暴露给网页。 */
function telaModelsRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
    let args: unknown;
    try { args = JSON.parse(env.COMFYUI2API_LAUNCH_TELA_ARGS || "[]"); } catch { return undefined; }
    if (Array.isArray(args) && args.every(value => typeof value === "string")) {
        const list = args as string[];
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i] === "--models" && list[i + 1]) return list[i + 1];
            if (list[i].startsWith("--models=")) return list[i].slice("--models=".length);
        }
    }
    return env.TELA_MODELS?.trim() || undefined;
}

/** Tela 与 ComfyUI 共用同一份模型目录时（直接指向或 junction/reparse point）返回共享根。 */
function sharedModelsRoot(engine: Engine, comfy: LocalH3Catalog): string | undefined {
    const telaRoot = telaModelsRoot();
    if (!telaRoot || !comfy.root) return undefined;
    try {
        const tela = nodeFs.realpathSync(telaRoot).toLowerCase();
        const comfyModels = nodeFs.realpathSync(nodePath.join(comfy.root, "models")).toLowerCase();
        return tela === comfyModels ? comfy.root : undefined;
    } catch { return undefined; }
}

async function allowedTelaCheckpoints(engine: Engine, comfy: LocalH3Catalog, instance: TelaLike = engine.tela): Promise<string[] | undefined> {
    let tela: string[] | undefined;
    try { tela = (await fetchTelaCatalog(engine, instance)).data; }
    catch { tela = cachedTelaCatalog(engine, instance)?.data; }
    // MAGI-2 有独立模型根，与 ComfyUI H3 不共享；H3 未共用时也只认自己的 diffusion_models 顶层。
    if (instance?.family === "magi2" || !sharedModelsRoot(engine, comfy)) return tela;
    // 共用一份目录后，ComfyUI 顶层 H3 文件就是 Tela 可直接按裸名加载的 checkpoint。
    return unionNames(tela ?? [], comfy.models.map(row => row.name));
}


/**
 * 与画布 `/api/workflows/:name` 同一规则：媒体字段的 default 不下发。
 * 两边共用一套配置，返回体也必须逐字一致，否则前端 diff 出假差异。
 */
function normalizeWorkflowConfig<T extends { fields?: Array<Record<string, unknown>> }>(config: T): T {
    if (!config || !Array.isArray(config.fields)) return config;
    return {
        ...config,
        fields: config.fields.map((field) =>
            field.type === "image" || field.type === "audio" || field.type === "video" ? { ...field, default: undefined } : field,
        ),
    } as T;
}

/** 名字可能已经是解码后的原文（中文文件名直接出现在 URL 里），只有 %XX 才需要解。 */
function decode(name: string) {
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
}

function error(status: number, message: string) {
    return { status, body: { error: { message } } };
}

const sourceLinkRequired = "没有可用的 ComfyUI 原文件关联记录，无法同步";
const libraryReadFailed = "库内工作流读取失败，请检查 JSON 文件和读取权限";

async function compareSource(instances: Awaited<ReturnType<typeof loadInstances>>, source: WorkflowSourceLink) {
    try {
        const read = await readLocalComfyWorkflow(instances, source.instance, source.relativePath);
        return { state: read.sha256 === source.syncedSha256 ? "current" as const : "changed" as const, comfySha256: read.sha256 };
    } catch (cause) {
        return { state: cause instanceof ComfySourceFileMissing ? "missing" as const : "unavailable" as const,
            error: cause instanceof Error ? cause.message : String(cause) };
    }
}

export function taskSummary(task: ReturnType<Engine["tasks"]["get"]> & object) {
    const result = (task as { result?: { media?: Array<Record<string, unknown>> } }).result;
    return {
        id: (task as { id: string }).id,
        kind: (task as { kind: string }).kind,
        status: (task as { status: string }).status,
        progress: (task as { progress: number }).progress,
        model: (task as { model?: string }).model,
        error: (task as { error?: string | null }).error,
        createdAt: (task as { createdAt: string }).createdAt,
        updatedAt: (task as { updatedAt: string }).updatedAt,
        media: result?.media ?? [],
    };
}

/** 返回 null 表示这个路径不归本模块管，交给 /v1 与静态页。 */
export async function handleWorkflowApi(engine: Engine, method: string, path: string, url: URL, body: () => Promise<Record<string, unknown>>, prepareComfy?: (notify?: ProvisionNotify) => Promise<string>, allowManagedExit=false): Promise<ApiResult | null> {
    if (path === "/api/tela-workflows" && method === "GET") {
        return { status: 200, body: { data: listTelaPresets(engine.settings), enabled: Boolean(engine.tela || engine.telaMagi) } };
    }
    if (path === "/api/tela-workflows" && method === "POST") {
        const payload = await body();
        if (payload.family !== "h3" && payload.family !== "magi2") return error(400,"选择 H3 或 MAGI-2 模型家族");
        const instance = payload.family === "magi2" ? engine.telaMagi : engine.tela;
        if (!instance) return error(503,"该模型家族尚未配置 Tela 服务");
        const checkpoints = await allowedTelaCheckpoints(engine, await comfyH3Catalog(engine), instance);
        if (!checkpoints?.length) return error(409,"无法核验该家族模型目录，请刷新目录后重试");
        try {
            const reserved = new Set(listModelEntries(engine).flatMap(model => [model.name,model.alias].filter((value): value is string => typeof value === "string")));
            const preset = createNativeTelaPreset(engine.settings, payload, checkpoints, reserved);
            return {status:201,body:{preset,enabled:true}};
        } catch (cause) { return error(400,cause instanceof Error ? cause.message : String(cause)); }
    }
    if (path === "/api/tela-workflows/checkpoints" && method === "GET") {
        // family 决定目录来源：MAGI-2 预设必须读 MAGI 实例与它的独立快照，
        // 否则 MAGI 绑定模型永远不在 H3 目录里，编辑器会误报「模型不在目录」。
        const family: TelaFamily = url.searchParams.get("family") === "magi2" ? "magi2" : "h3";
        const telaInstance = family === "magi2" ? engine.telaMagi : engine.tela;
        const offlineHint = family === "magi2" ? "；MAGI-2 服务会在提交生成时自动拉起" : "；ComfyUI 本地 H3 目录仍可选";
        const comfy = await comfyH3Catalog(engine);
        const comfyData = comfy.models.map(row => row.name);
        const comfyLoras = comfy.loras.map(row => row.name);
        const sharedRoot = family === "h3" ? sharedModelsRoot(engine, comfy) : undefined;
        const shared = Boolean(sharedRoot);
        const sources = { tela: { data: shared ? comfyData : [] as string[], loras: shared ? comfyLoras : [] as string[] }, comfyui: comfy };
        if (!telaInstance) return { status: 200, body: {
            data: unionNames(comfyData), loras: unionNames(comfyLoras), samplers: telaSamplerChoices(family),
            shared, sharedRoot,
            enabled: false, sources, error: "尚未配置 Tela 服务；当前仅显示 ComfyUI 本地 H3 目录",
        } };
        try {
            const { data, loras, observedAt } = await fetchTelaCatalog(engine, telaInstance);
            sources.tela = { data: shared ? unionNames(data, comfyData) : data, loras: shared ? unionNames(loras, comfyLoras) : loras };
            return { status: 200, body: {
                data: unionNames(data, comfyData), loras: unionNames(loras, comfyLoras),
                observedAt, stale: false, samplers: telaSamplerChoices(family), enabled: true, shared, sharedRoot, sources,
            } };
        } catch (cause) {
            const cached = cachedTelaCatalog(engine, telaInstance);
            sources.tela = {
                data: shared ? unionNames(cached?.data ?? [], comfyData) : cached?.data ?? [],
                loras: shared ? unionNames(cached?.loras ?? [], comfyLoras) : cached?.loras ?? [],
            };
            return { status: 200, body: {
                data: unionNames(sources.tela.data, comfyData), loras: unionNames(sources.tela.loras, comfyLoras),
                observedAt: cached?.observedAt, stale: true, samplers: telaSamplerChoices(family), enabled: true, shared, sharedRoot, sources,
                error: telaCatalogError(cause) + (cached ? "；显示上次读取的目录（尚未实时核验）" : "") + offlineHint,
            } };
        }
    }
    const telaParsePreview = /^\/api\/tela-workflows\/([^/]+)\/llm\/preview$/.exec(path);
    if (telaParsePreview && method === "POST") {
        const preset = listTelaPresets(engine.settings).find(row => row.id === decode(telaParsePreview[1]));
        if (!preset) return error(404, "Tela 工作流不存在");
        const payload = await body();
        try {
            if (typeof payload.prompt !== "string" || !payload.prompt.trim() || payload.prompt.length > 100_000)
                throw new Error("请输入有效的测试提示词");
            const media = readInputMedia(payload.media);
            if (!media || Object.values(media).some(n => n > 64)) throw new Error("参考素材数量无效");
            const llm = normalizeTelaLlm(payload.llm ?? preset.llm);
            if (!llm.enabled) throw new Error("请先开启 LLM 前置解析");
            const defaults = payload.defaults === undefined ? preset.defaults : normalizeTelaPresetDefaults(payload.defaults, preset.family);
            // Test unsaved draft settings without changing the preset, starting a
            // video service, or allocating a generation task.
            const result = await applyTelaLlm(engine, { ...preset, defaults, llm }, { prompt: payload.prompt }, { media, noCache: true });
            return { status: 200, body: { report: result.report } };
        } catch (cause) { return error(400, cause instanceof Error ? cause.message : String(cause)); }
    }
    const telaCopy = /^\/api\/tela-workflows\/([^/]+)\/duplicate$/.exec(path);
    if (telaCopy && method === "POST") {
        const id = decode(telaCopy[1]);
        if (!isTelaPresetId(id)) return error(404, "Tela 工作流不存在");
        const payload = await body();
        try {
            const reserved = new Set(listModelEntries(engine).flatMap(model => [model.name, model.alias].filter((value): value is string => typeof value === "string")));
            const preset = duplicateTelaPreset(engine.settings, id, payload.title, reserved);
            if (!preset) return error(404, "Tela 工作流不存在");
            return { status: 201, body: { preset, enabled: Boolean(engine.telaForTarget(preset.id)) } };
        } catch (cause) {
            return error(400, cause instanceof Error ? cause.message : String(cause));
        }
    }
    if (method === "PUT" && path.startsWith("/api/tela-workflows/")) {
        const id = path.slice("/api/tela-workflows/".length);
        if (!isTelaPresetId(id)) return error(404, "Tela 工作流不存在");
        const payload = await body();
        let checkpoints: string[] | undefined;
        const telaInstance = engine.telaForTarget(id);
        if (telaInstance && typeof payload.checkpoint === "string" && payload.checkpoint.trim()) {
            // Preserve an unchanged binding offline. New selections require
            // live or previously observed Tela membership, or a local ComfyUI H3 model.
            checkpoints = await allowedTelaCheckpoints(engine, await comfyH3Catalog(engine), telaInstance);
        }
        try {
            const preset = editTelaPreset(engine.settings, id, payload, checkpoints);
            if (!preset) return error(404, "Tela 工作流不存在");
            return { status: 200, body: { preset, enabled: Boolean(engine.telaForTarget(id)) } };
        } catch (cause) {
            return error(400, cause instanceof Error ? cause.message : String(cause));
        }
    }
    if (method === "DELETE" && path.startsWith("/api/tela-workflows/")) {
        const id = path.slice("/api/tela-workflows/".length);
        if (!isTelaPresetId(id) || !removeTelaPreset(engine.settings, id)) return error(404, "Tela 工作流不存在");
        return { status: 200, body: { ok: true } };
    }

    if (path === "/api/tasks" && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const status = url.searchParams.get("status") ?? undefined;
        const tasks = engine.tasks.listSummaries({ ...(status ? { status: status as never } : {}), limit: Number.isFinite(limit) ? limit : 50 });
        return { status: 200, body: { object: "list", data: tasks.map((task) => taskSummary(task)) } };
    }

    const taskMatch = /^\/api\/tasks\/([^/]+)(\/cancel|\/reclaim)?$/.exec(path);
    if (taskMatch) {
        const id = decode(taskMatch[1]);
        const task = engine.tasks.getSummary(id);
        if (!task) return error(404, `任务不存在：${id}`);
        if (taskMatch[2] === "/cancel" && method === "POST") {
            const cancelled = (await engine.requestCancelTask(id, allowManagedExit)) ?? task;
            return { status: 200, body: { ...taskSummary(cancelled), ...(task.kind==="tela:video" ? {remoteCancellation:engine.telaForTask(task)?.cancellation(id)} : {}) } };
        }
        if (taskMatch[2] === "/reclaim" && method === "POST") {
            // 引擎判失败但 ComfyUI 可能已经跑完：优先核对原 prompt 回执，不重新提交。
            try {
                const reclaim = task.kind === "tela:video"
                    ? (engine.tela?.recoverArchive(id) ?? {status: "noop"})
                    : task.kind.startsWith("runninghub:") ? engine.runningHub.recoverArchive(id) : await engine.bridge.reclaim(id);
                return { status: 200, body: { ...taskSummary(engine.tasks.getSummary(id) ?? task), reclaim } };
            } catch (failure) {
                const code = (failure as { code?: string }).code ?? "RECLAIM_FAILED";
                const message = failure instanceof Error ? failure.message : String(failure);
                if (code === "TASK_NOT_FOUND") return error(404, message);
                if (code === "COMFY_UNAVAILABLE" || code === "NOT_RECLAIMABLE") return { status: 409, body: { ok: false, code, error: message } };
                return error(500, message);
            }
        }
        if (method === "GET") {
            // 实时预览：先看 bridge 内存帧（一次采样过程中每步都更新），再看工作流注册表里的落盘帧。
            const preview = engine.bridge.getLivePreview(id) || readWorkflowLivePreview(id) || null;
            return { status: 200, body: { ...taskSummary(task), ...(preview ? { preview } : {}), ...(task.result?.longVideoRecovery ? { longVideoRecovery: task.result.longVideoRecovery } : {}), events: engine.tasks.events(id) } };
        }
    }

    if (path === "/api/workflows/sync-check" && method === "POST") {
        // 批量对比全部工作流与 ComfyUI 原流的差异：现场比 sha256。
        // ignoreSync 的流跳过；无 source 的流标 no_source（让用户知道它无法对比）。
        const list = await engine.workflows.list();
        const instances = await loadInstances();
        const rows = await Promise.all(list.map(async (item) => {
            const row = { name: item.name, title: item.title };
            const detail = await engine.workflows.get(item.name).catch(() => null);
            if (!detail) return { ...row, state: "workflow_error" as const, error: libraryReadFailed };
            if (!detail.source) return { ...row, state: "no_source" as const };
            if (detail.source.ignoreSync) return { ...row, state: "ignored" as const, source: detail.source };
            return { ...row, source: detail.source, ...await compareSource(instances, detail.source) };
        }));
        const counts = rows.reduce<Record<string, number>>((acc, row) => { acc[row.state] = (acc[row.state] ?? 0) + 1; return acc; }, {});
        return { status: 200, body: { object: "list", data: rows, counts } };
    }

    if (path === "/api/workflows/sync-apply" && method === "POST") {
        // 勾选的流批量从 ComfyUI 同步：复用单流同步逻辑，跳过 ignoreSync 的。
        const payload = await body();
        const names = Array.isArray(payload.names) ? payload.names.map(String).filter(Boolean) : [];
        const instances = await loadInstances();
        const results: Array<{ name: string; ok: boolean; error?: string }> = [];
        for (const name of names) {
            const detail = await engine.workflows.get(name).catch(() => null);
            if (!detail) { results.push({ name, ok: false, error: libraryReadFailed }); continue; }
            if (!detail.source) { results.push({ name, ok: false, error: sourceLinkRequired }); continue; }
            if (detail.source.ignoreSync) { results.push({ name, ok: false, error: "已忽略同步" }); continue; }
            try {
                const read = await readLocalComfyWorkflow(instances, detail.source.instance, detail.source.relativePath);
                await engine.workflows.saveWorkflow(name, JSON.parse(read.raw) as Record<string, unknown>);
                await engine.workflows.saveSourceLink(name, { ...detail.source, syncedSha256: read.sha256, syncedAt: new Date().toISOString() });
                results.push({ name, ok: true });
            } catch (cause) {
                results.push({ name, ok: false, error: cause instanceof Error ? cause.message : String(cause) });
            }
        }
        return { status: 200, body: { results, synced: results.filter((r) => r.ok).length } };
    }

    if (path === "/api/workflows" && method === "GET") {
        const list = await engine.workflows.list();
        const includeImageCounts = url.searchParams.get("imageInputCounts") === "1";
        const data = await Promise.all(list.map(async (item) => {
            const config = engine.workflows.getConfig(item.name);
            let capability: ModelCapability | undefined;
            let imageInputCounts: number[] | undefined;
            try {
                const detail = await engine.workflows.get(item.name);
                const raw = detail.workflow;
                const graph = Array.isArray(raw.nodes) ? convertComfyWorkflowToApi(raw) : raw;
                capability = workflowCapability(graph, detail.config.outputNodes);
                // Other library consumers do not need missing-image simulations. One bulk
                // request for the editor, using the same execution contract as workflow detail.
                if (includeImageCounts && Object.values(graph).some(node => node && typeof node === "object" && "class_type" in node)) {
                    imageInputCounts = workflowMediaInputs(graph, detail.config.fields ?? [], detail.config.outputNodes).imageCounts;
                }
            } catch { /* 读不到图就先不标能力，别让列表整页挂掉 */ }
            return { ...item, config, capability, ...(imageInputCounts !== undefined ? { imageInputCounts } : {}) };
        }));
        return { status: 200, body: { object: "list", data } };
    }

    if (path === "/api/workflows" && method === "POST") {
        const payload = await body();
        const name = String(payload.name ?? "").trim();
        if (!name) return error(400, "缺少 name");
        const workflow = payload.workflow;
        if (!workflow || typeof workflow !== "object") return error(400, "workflow 必须是对象");
        const saved = await engine.workflows.upload(name, workflow as Record<string, unknown>);
        return { status: 201, body: saved };
    }

    if (path === "/api/workflows/import" && method === "POST") {
        const payload = await body();
        const fallbackName = String(payload.fallbackName ?? payload.name ?? "imported.json");
        const imported = await engine.workflows.importPackage(fallbackName, payload.package ?? payload);
        return { status: 201, body: imported };
    }

    // 把任意工作流统一成 API 格式，并回带 UI 原件（不落库）；CLI/外部工具直接用
    if (path === "/api/workflows/convert-graph" && method === "POST") {
        const payload = await body();
        const input = payload.workflow;
        if (!input || typeof input !== "object" || Array.isArray(input)) return error(400, "缺少 workflow 对象");
        const uiWorkflow = Array.isArray((input as { nodes?: unknown }).nodes) ? (input as Record<string, unknown>) : undefined;
        try {
            // Existing inspection callers remain offline-compatible. Execution
            // exports must explicitly request the actual runner's schema.
            const strict = payload.execution === true;
            const catalog = strict && uiWorkflow ? await readRunnerCatalog(engine.bridge.getUrl(),AbortSignal.timeout(25_000)) : undefined;
            if(strict && uiWorkflow && (!catalog || !Object.keys(catalog).length || Object.values(catalog).some(info=>!info?.input||!Array.isArray(info.output))))
                return error(503,"当前 ComfyUI object_info 不可用，无法可靠转换执行图；请在原实例导出原生 API JSON");
            const workflow = convertComfyWorkflowToApi(input,catalog||undefined);
            return { status: 200, body: { workflow, ...(uiWorkflow ? { uiWorkflow, conversion: strict ? "runner_schema" : "inspection_only" } : {conversion:"native_api"}) } };
        } catch (cause) {
            return error(400, cause instanceof Error ? cause.message : String(cause));
        }
    }

    if (path.startsWith(NAME_PREFIX)) {
        const rest = path.slice(NAME_PREFIX.length);
        // 标准字段：查询现状 / 自动识别（可落库）/ 手工绑定
        const standardMatch = /^(.*?)\/standard-fields(\/detect|\/fill)?$/.exec(rest);
        if (standardMatch) {
            const target = decode(standardMatch[1]);
            const detail = await engine.workflows.get(target);
            if (method === "GET" && !standardMatch[2]) {
                return { status: 200, body: { name: target, ...roleCoverage(detail.config?.fields ?? []) } };
            }
            if (method === "POST" && standardMatch[2] === "/detect") {
                const payload = await body();
                const proposals = detectRoles(detail.config?.fields ?? []);
                if (payload.apply !== true) return { status: 200, body: { name: target, applied: false, proposals } };
                // 同一个字段可能同时像两个角色（比例下拉的选项里含 "Standard" 就会像 quality），
                // 只按置信度最高的那个落库，别让后写入的把对的覆盖掉。
                const byField = new Map<string, string>();
                for (const proposal of [...proposals].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))) {
                    if (!byField.has(proposal.fieldId)) byField.set(proposal.fieldId, proposal.role);
                }
                const fields = (detail.config?.fields ?? []).map((field) => {
                    const role = byField.get(field.id);
                    return role ? { ...field, role } : field;
                });
                const saved = await engine.workflows.saveConfig(target, { ...detail.config, fields } as WorkflowConfig);
                return { status: 200, body: { name: target, applied: true, proposals, ...roleCoverage(saved.config?.fields ?? []) } };
            }
            if (method === "POST" && standardMatch[2] === "/fill") {
                // 补「本来能改但没露出来」的输入：从 API 格式图里找字面量，生成字段并绑角色
                const raw = detail.workflow as Record<string, unknown>;
                const graph = (Array.isArray(raw.nodes) ? convertComfyWorkflowToApi(raw) : raw) as never;
                const suggestions = suggestStandardFields(graph, detail.config?.fields ?? []);
                if (!suggestions.length) {
                    return { status: 200, body: { name: target, added: [], ...roleCoverage(detail.config?.fields ?? []) } };
                }
                const fields = [...(detail.config?.fields ?? [])];
                const added: Array<{ id: string; role: string; node: string; input: string }> = [];
                // 下拉字段（分辨率选择器这类）必须带选项，否则 OpenAI 的 size 翻不成具体值。
                const comboOptions: Record<string, Record<string, string[]>> = suggestions.some((item) => item.type === "dropdown")
                    ? await engine.workflows.getComboOptions(target, engine.bridge).catch(() => ({}))
                    : {};
                for (const suggestion of suggestions) {
                    const id = fieldIdFor(suggestion.role, fields);
                    const options = comboOptions?.[suggestion.node]?.[suggestion.input];
                    fields.push({
                        id,
                        node: suggestion.node,
                        input: suggestion.input,
                        name: suggestion.name,
                        type: suggestion.type,
                        role: suggestion.role,
                        ...(options?.length ? { options } : {}),
                    } as WorkflowConfig["fields"][number]);
                    added.push({ id, role: suggestion.role, node: suggestion.node, input: suggestion.input });
                }
                const saved = await engine.workflows.saveConfig(target, { ...detail.config, fields } as WorkflowConfig);
                return { status: 200, body: { name: target, added, ...roleCoverage(saved.config?.fields ?? []) } };
            }
            if (method === "PUT") {
                const payload = await body();
                const bindings = (payload.bindings ?? {}) as Record<string, string | null>;
                // 先清掉这些角色在其它字段上的旧绑定，再按新绑定写回；null 表示解绑。
                const fields = (detail.config?.fields ?? []).map((field) => {
                    const fieldRole = field.role;
                    const cleared = fieldRole && Object.prototype.hasOwnProperty.call(bindings, fieldRole)
                        ? { ...field, role: undefined }
                        : field;
                    const wanted = Object.entries(bindings).find(([, fieldId]) => fieldId === field.id)?.[0];
                    return wanted ? { ...cleared, role: wanted } : cleared;
                });
                const saved = await engine.workflows.saveConfig(target, { ...detail.config, fields } as WorkflowConfig);
                return { status: 200, body: { name: target, ...roleCoverage(saved.config?.fields ?? []) } };
            }
            return error(405, "只支持 GET / POST …/standard-fields/detect / PUT");
        }

        const suffix = /\/(config|export|run|workflow|title|combo-options|nodes|loras|layout|graph-links|node-value|node-values|open-in-comfyui|sync-comfyui|source|tela-conversion|duplicate)$/.exec(rest);
        const rawName = suffix ? rest.slice(0, -suffix[0].length) : rest;
        const name = decode(rawName);
        if (!name) return error(400, "缺少工作流名");

        if (suffix?.[1] === "duplicate" && method === "POST") {
            const payload = await body();
            try {
                return {
                    status: 201,
                    body: await engine.workflows.duplicate(name, {
                        ...(typeof payload.name === "string" && payload.name.trim() ? { name: payload.name.trim() } : {}),
                        ...(typeof payload.title === "string" && payload.title.trim() ? { title: payload.title.trim() } : {}),
                    }),
                };
            } catch (cause) {
                const message = cause instanceof Error ? cause.message : String(cause);
                return /Workflow not found/.test(message) ? error(404, "工作流不存在") : error(400, message);
            }
        }

        if (suffix?.[1] === "tela-conversion" && (method === "GET" || method === "POST")) {
            const payload = method === "POST" ? await body() : {};
            const readSource = () => engine.workflows.get(name).catch(() => null);
            let detail = await readSource();
            if (!detail) return error(404, "原工作流不存在");
            let checkpoints: string[] = [];
            let catalogError: string | undefined;
            if (engine.tela) {
                try { checkpoints = await engine.tela.videoCheckpoints(); }
                catch (cause) { catalogError = telaCatalogError(cause); }
                // The catalog is asynchronous. The source or stored conversions may
                // have changed (or been deleted) while this request was waiting.
                if (method === "POST") {
                    detail = await readSource();
                    if (!detail) return error(404, "原工作流不存在");
                }
            }
            checkpoints = unionNames(checkpoints, (await comfyH3Catalog(engine)).models.map(row => row.name));
            // Read, check the submitted revision, and write synchronously from here;
            // never replace the library with an array captured before a network wait.
            const rows = listTelaPresets(engine.settings);
            const id = telaPresetId(detail.name);
            const current = rows.find(row => row.id === id);
            let preview: ReturnType<typeof previewTelaPreset>;
            try {
                preview = previewTelaPreset(detail, convertComfyWorkflowToApi(detail.workflow), current);
            } catch (cause) {
                return error(400, cause instanceof Error ? cause.message : String(cause));
            }
            const autoCheckpoint = matchTelaCheckpoint(preview.preset.sourceCheckpoints ?? [], checkpoints);
            const unchangedSource = !!preview.preset.sourceCheckpointKey && current?.sourceCheckpointKey === preview.preset.sourceCheckpointKey;
            const checkpoint = unchangedSource && current?.checkpoint && (catalogError || !engine.tela || checkpoints.includes(current.checkpoint)) ? current.checkpoint : autoCheckpoint;
            if (method === "GET") return { status: 200, body: { ...preview,
                preset: { ...preview.preset, checkpoint }, checkpoints, catalogError, enabled: Boolean(engine.tela) } };
            if (payload.revision !== preview.revision) return error(409, "工作流或现有 Tela 预设已变化，请重新预览后再保存");
            if (listModelEntries(engine).some(model => model.name === id || model.alias === id)) {
                return error(409, "该 Tela 模型 ID 已被占用，请先调整原模型的名称或别名");
            }
            const rawSelected = !engine.tela && payload.checkpoint === undefined ? (unchangedSource ? current?.checkpoint : undefined) : payload.checkpoint === undefined ? checkpoint : payload.checkpoint;
            const selected = bareTelaCheckpoint(rawSelected);
            if (rawSelected !== undefined && (selected === undefined || ((!!engine.tela || payload.checkpoint !== undefined) && !checkpoints.includes(selected)
                && !(catalogError && unchangedSource && selected === bareTelaCheckpoint(current?.checkpoint))))) {
                return error(409, "所选模型不在 Tela 或 ComfyUI 的 H3 模型目录中，请重新预览和选择");
            }
            if (!selected && engine.tela) return error(409, catalogError ?? "未找到对应视频模型，请选择一个已安装的 Tela 模型");
            const preset = { ...preview.preset, ...(selected ? { checkpoint: selected } : {}) };
            return { status: current ? 200 : 201, body: { preset: saveTelaPreset(engine.settings, preset, rows), enabled: Boolean(engine.tela) } };
        }
        if (!suffix && method === "GET") {
            const detail = await engine.workflows.get(name);
            // 前端按 imageInputCounts 过滤参考图选择，能力跟 /v1/models/{id} 同源。
            const raw = detail.workflow as Record<string, unknown>;
            const workflow = Array.isArray(raw.nodes) ? convertComfyWorkflowToApi(raw) : raw;
            const media = workflowMediaInputs(workflow, detail.config?.fields ?? [], detail.config?.outputNodes);
            // 与画布一致：有来源链接就现场比一次哈希，告诉前端 ComfyUI 里那份是否已改动
            let source = detail.source;
            if (source) {
                const { state } = await compareSource(await loadInstances(), source);
                source = { ...source, syncState: state };
            }
            return {
                status: 200,
                body: {
                    ...detail,
                    ...(source ? { source } : {}),
                    config: normalizeWorkflowConfig(detail.config),
                    imageInputCounts: media.imageCounts,
                    imageInputFieldIds: media.images,
                    telaConvertible: isH3VideoWorkflow(workflow, detail.config.outputNodes, detail.config.fields, detail.config.operation),
                },
            };
        }
        if (!suffix && method === "DELETE") {
            await engine.workflows.delete(name);
            // 删工作流时同步清掉模型里对它的引用，避免留下「缺失」的陈旧引用。
            const clearedModels = pruneWorkflowReferences(engine, name);
            return { status: 200, body: { ok: true, ...(clearedModels ? { clearedModels } : {}) } };
        }
        if (suffix?.[1] === "workflow" && method === "PUT") {
            const payload = await body();
            if (!payload.workflow || typeof payload.workflow !== "object") return error(400, "workflow 必须是对象");
            return { status: 200, body: await engine.workflows.saveWorkflow(name, payload.workflow as Record<string, unknown>) };
        }
        if (suffix?.[1] === "config" && method === "PUT") {
            // 配置是手工映射的资产（参考图槽位、提示词节点），被谁覆盖必须能查：
            // 之前武戏 16 个字段被清成 2 个，日志里完全找不到写入方。
            const payload = await body();
            const incoming = (payload.config ?? payload) as Partial<WorkflowConfig>;
            if (!incoming || typeof incoming !== "object" || !Array.isArray(incoming.fields)) return error(400, "config.fields 必须是数组");
            console.log(`[workflows:config] PUT ${name} fields=${incoming.fields.length}`);
            // 与已存配置合并：客户端没带上的键（mediaInputs / miniCards / runningHubProfileId …）
            // 一律保留。画布与引擎共用同一份配置，任何一侧漏字段都不能把另一侧的配置清空。
            const existing = await engine.workflows.get(name);
            // 字段上的标准角色是「人配过的东西」：同步/导入带回来的新字段如果没写 role，
            // 就按 node+input 认领旧绑定，不能让一次同步把 20 个工作流的映射全抹掉。
            const previousRoles = new Map<string, string>();
            for (const field of existing.config?.fields ?? []) {
                if (field.role) previousRoles.set(`${field.node}|${field.input}`, field.role);
            }
            const fieldsWithRoles = incoming.fields.map((field) => {
                // 显式带了 role 键就是「人已经表态」——包括显式清除（null / 空串）。
                // 只有完全没这个键（同步/导入带回来的新字段）才继承旧绑定，
                // 否则错误的 role 永远清不掉：PUT role:null 会被 previousRoles 覆盖回原值。
                if ("role" in field) return field.role === "" || field.role === null ? { ...field, role: undefined } : field;
                const inherited = previousRoles.get(`${field.node}|${field.input ?? field.name}`);
                return inherited ? { ...field, role: inherited } : field;
            });
            const merged = { ...existing.config, ...incoming, fields: fieldsWithRoles } as WorkflowConfig;
            clearCompileCache();
            return { status: 200, body: await engine.workflows.saveConfig(name, merged) };
        }
        if (suffix?.[1] === "loras" && method === "GET") {
            // 列可用 LoRA + 当前工作流已配置的 LoRA 链。
            const detail = await engine.workflows.get(name).catch(() => null);
            if (!detail) return error(404, "工作流不存在");
            const raw = detail.workflow as Record<string, unknown>;
            const graph = (Array.isArray(raw?.nodes) ? convertComfyWorkflowToApi(raw) : raw ?? {}) as never;
            const comfyUrl = String(engine.settings.get("comfyui.url") || "http://127.0.0.1:8188");
            const [remote, local, current] = await Promise.all([
                listLoras(comfyUrl),
                listLocalLoras(String(engine.settings.get("comfyui.localRootDir") || "")).catch(() => [] as string[]),
                Promise.resolve(findLoraChain(graph as never)),
            ]);
            // ComfyUI 没启动时 object_info 拿不到，退回本地 models/loras 文件清单，
            // 否则下拉永远显示「ComfyUI 未返回 LoRA 列表」。
            const available = [...new Set([...remote, ...local])].sort((a, b) => a.localeCompare(b));
            return { status: 200, body: { available, current } };
        }
        if (suffix?.[1] === "layout" && method === "GET") {
            return { status: 200, body: { layout: await engine.workflows.getLayout(name) } };
        }
        if (suffix?.[1] === "graph-links" && method === "GET") {
            const detail = await engine.workflows.get(name);
            return { status: 200, body: { links: listGraphLinks(detail.workflow as Record<string, unknown>) } };
        }
        if (suffix?.[1] === "graph-links" && method === "PUT") {
            const payload = await body();
            const detail = await engine.workflows.get(name);
            const raw = detail.workflow as Record<string, unknown>;
            const edit = payload.edit as GraphLinkEdit;
            if (!edit || (edit.op !== "add" && edit.op !== "remove")) return error(400, "edit.op 必须是 add 或 remove");
            const result = applyGraphLinkEdit(raw, edit);
            if (!result.changed) return error(400, result.error ?? "连线未改动");
            // 写回前校验：转换失败就不落盘。兼容性：UI 图和 API 图都支持。
            let converted: Record<string, unknown>;
            try {
                converted = convertComfyWorkflowToApi(raw);
            } catch (cause) {
                return error(400, `改连线后的工作流无法转换，已拒绝写入：${cause instanceof Error ? cause.message : String(cause)}`);
            }
            if (!Object.keys(converted).length) return error(400, "改连线后的工作流为空，已拒绝写入");
            // 备份原文件（只留一份 .bak，失败也不影响执行）
            try {
                const src = engine.workflows.getWorkflowPath(name);
                await fs.copyFile(src, `${src}.bak`);
            } catch { /* 备份失败不阻断 */ }
            const saved = await engine.workflows.saveWorkflow(name, raw);
            clearCompileCache();
            return { status: 200, body: { ...saved, links: listGraphLinks(raw) } };
        }
        if (suffix?.[1] === "node-values" && method === "GET") {
            const detail = await engine.workflows.get(name);
            const raw = detail.workflow as Record<string, unknown>;
            // combo 选项 best-effort：ComfyUI 不可达时全退回文本/数字控件，不阻断改值。
            const options = await engine.workflows.getComboOptions(name, engine.bridge).catch(() => ({}));
            return { status: 200, body: { values: listGraphNodeValues(raw, options) } };
        }
        if (suffix?.[1] === "node-value" && method === "PUT") {
            const payload = await body();
            const nodeId = String(payload.nodeId ?? "").trim();
            const inputName = String(payload.inputName ?? "").trim();
            if (!nodeId || !inputName || !Object.prototype.hasOwnProperty.call(payload, "value")) return error(400, "nodeId / inputName / value 必填");
            const detail = await engine.workflows.get(name);
            const raw = detail.workflow as Record<string, unknown>;
            const result = applyGraphNodeValueEdit(raw, { nodeId, inputName, value: payload.value });
            if (!result.changed) return error(400, result.error ?? "节点值未改动");
            // 与 graph-links 同一门禁：改后的图必须还能转换成可执行 API 图才落盘。
            let converted: Record<string, unknown>;
            try {
                converted = convertComfyWorkflowToApi(raw);
            } catch (cause) {
                return error(400, `改值后的工作流无法转换，已拒绝写入：${cause instanceof Error ? cause.message : String(cause)}`);
            }
            if (!Object.keys(converted).length) return error(400, "改值后的工作流为空，已拒绝写入");
            // 备份原文件（只留一份 .bak，失败也不影响执行）
            try {
                const src = engine.workflows.getWorkflowPath(name);
                await fs.copyFile(src, `${src}.bak`);
            } catch { /* 备份失败不阻断 */ }
            const saved = await engine.workflows.saveWorkflow(name, raw);
            clearCompileCache();
            const values = listGraphNodeValues(raw);
            return { status: 200, body: { ...saved, nodeId, inputName, value: payload.value, values: values[nodeId] ?? [] } };
        }
        if (suffix?.[1] === "layout" && method === "PUT") {
            const payload = await body();
            const raw = payload.layout ?? payload;
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) return error(400, "layout 必须是对象");
            return { status: 200, body: await engine.workflows.saveLayout(name, raw as Record<string, { x: number; y: number; w: number; h: number }>) };
        }
        if (suffix?.[1] === "loras" && method === "PUT") {
            // 按槽位重建 LoRA 链并保存工作流（增/删/改权重都走这里）。
            const payload = await body();
            const slots = Array.isArray(payload.slots) ? payload.slots as LoraSlot[] : [];
            const detail = await engine.workflows.get(name);
            const raw = detail.workflow as Record<string, unknown>;
            const isUi = Array.isArray(raw?.nodes);
            const graph = (isUi ? convertComfyWorkflowToApi(raw) : raw) as never;
            let rebuilt: Record<string, unknown>;
            try {
                rebuilt = setLoraChain(graph as never, slots) as Record<string, unknown>;
            } catch (cause) {
                return error(400, cause instanceof Error ? cause.message : String(cause));
            }
            // UI 格式工作流：把重建后的 API 图存回去（LoRA 编辑后不再保留 UI 坐标，但执行正确）。
            const saved = await engine.workflows.saveWorkflow(name, rebuilt);
            clearCompileCache();
            return { status: 200, body: { ...saved, current: findLoraChain(rebuilt as never) } };
        }
        // 画布导入 ComfyUI 原流后要记来源（实例 + 相对路径 + 同步哈希），
        // 画布不再直连库，所以补一个 HTTP 入口。
        if (suffix?.[1] === "source" && method === "PUT") {
            const payload = await body();
            const source = payload.source;
            if (!source || typeof source !== "object") return error(400, "source 必须是对象");
            // 支持只传 { ignoreSync } 做「忽略/取消忽略」：与已存来源合并，避免清掉 instance/path/hash。
            const current = await engine.workflows.get(name);
            if (!current) return error(404, "工作流不存在");
            const merged = current.source
                ? { ...current.source, ...source }
                : source;
            await engine.workflows.saveSourceLink(name, merged as never);
            return { status: 200, body: { ok: true, source: await engine.workflows.getSourceLink(name) } };
        }

        if (suffix?.[1] === "title" && method === "PUT") {
            const payload = await body();
            return { status: 200, body: await engine.workflows.renameTitle(name, String(payload.title ?? "")) };
        }
        if (suffix?.[1] === "nodes" && method === "GET") {
            const detail = await engine.workflows.get(name);
            return { status: 200, body: { nodes: flattenWorkflowNodes(detail.workflow) } };
        }
        if (suffix?.[1] === "combo-options" && method === "GET") {
            const options = await engine.workflows.getComboOptions(name, engine.bridge);
            return { status: 200, body: { options } };
        }
        if (suffix?.[1] === "sync-comfyui" && method === "POST") {
            const detail = await engine.workflows.get(name);
            if (!detail.source) return error(409, sourceLinkRequired);
            try {
                const read = await readLocalComfyWorkflow(await loadInstances(), detail.source.instance, detail.source.relativePath);
                await engine.workflows.saveWorkflow(name, JSON.parse(read.raw) as Record<string, unknown>);
                const updated = { ...detail.source, syncedSha256: read.sha256, syncedAt: new Date().toISOString() };
                await engine.workflows.saveSourceLink(name, updated);
                return { status: 200, body: { name, source: { ...updated, syncState: "current" } } };
            } catch (cause) {
                return error(400, cause instanceof Error ? cause.message : String(cause));
            }
        }
        if (suffix?.[1] === "open-in-comfyui" && method === "POST") {
            const result = await openInComfy(engine, name);
            if (!result.ok) return { status: result.reason === "no-workflow" ? 404 : 503, body: result };
            return { status: 200, body: result };
        }
        if (suffix?.[1] === "export" && method === "GET") {
            // 默认导出 ComfyUI 可直接 File→Load 的 UI 格式工作流；
            // ?format=package 仍然给画布/引擎自己的数据包（含字段配置）。
            if (url.searchParams.get("format") === "package") {
                return { status: 200, body: await engine.workflows.exportPackage(name) };
            }
            const detail = await engine.workflows.get(name);
            const raw = detail.workflow as Record<string, unknown>;
            if (Array.isArray(raw.nodes)) {
                return { status: 200, body: { name, format: "ui", workflow: raw } };
            }
            // 存的是 API 格式时，去 ComfyUI 的 user/default/workflows 里找同名 UI 原件。
            const instances = await loadInstances();
            for (const address of instances.instances ?? []) {
                const root = instances.roots?.[address.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "")];
                if (!root) continue;
                const hit = await findUiWorkflowFile(nodePath.join(root, "user", "default", "workflows"), name).catch(() => null);
                if (hit) return { status: 200, body: { name, format: "ui", workflow: hit as unknown as Record<string, unknown> } };
            }
            // 既没有 UI 原件，就把 API 图反推成 UI 格式：ComfyUI 能直接 File→Load。
            // object_info 拿得到就按官方定义排控件顺序，拿不到按 API 字面量顺序。
            const objectInfo = await loadObjectInfo(engine.bridge.getUrl()).catch(() => null);
            const ui = convertApiWorkflowToUi(raw as never, { objectInfo });
            return { status: 200, body: { name, format: "ui", generated: true, workflow: ui } };
        }
        if (suffix?.[1] === "run" && method === "POST") {
            const payload = await body();
            const detail = await engine.workflows.get(name);
            if (payload.dry_run === true || payload.dry_run === "true") return { status: 400, body: { error: { message: "此运行接口不支持 dry_run，请使用 /v1 的参数预览" } } };
            const executionOnly=executionOnlyRequested(payload.executionOnly);
            let fields = (payload.fields && typeof payload.fields === "object" ? payload.fields : {}) as Record<string, unknown>;
            if(Object.hasOwn(fields,"__executionOnly") || (executionOnly && ["__llm","__route"].some(key=>Object.hasOwn(fields,key)))) throw new ExecutionOnlyError(
                    "execution_only_receipt_conflict","执行回执由网关生成，不接受客户端内部字段","correct_request",{},400);
            if(executionOnly) {
                assertNoClientExecutionMetadata(payload);
                const prompt = strictPromptField(detail.config);
                const negative=detail.config.fields.find(f=>f.role==="negative_prompt");
                fields = strictWorkflowValues(detail.workflow,detail.config,fields,
                    payload.prompt ?? fields[prompt.id],payload.negative_prompt ?? (negative ? fields[negative.id] : undefined));
            }
            const clientTaskId = typeof payload.clientTaskId === "string" ? payload.clientTaskId : undefined;
            const signature = clientTaskId ? workflowRequestSignature(name, detail.workflow, detail.config, fields) : undefined;
            try {
                const { taskId } = await engine.executor.runBackground(detail.workflow, detail.config, fields, `console-${Date.now()}`, prepareComfy, name,
                    clientTaskId, undefined, undefined, undefined, signature);
                // 任务表记下工作流名：任务列表与"按工作流"历史都要靠它分组。
                if (engine.tasks.getSummary(taskId)?.model !== name) engine.tasks.update(taskId, { model: name });
                return { status: 200, body: { taskId, ...(executionOnly?{execution_only:readExecutionOnlyEvidence(fields.__executionOnly)}:{}) } };
            } catch (error) {
                if (error instanceof WorkflowRequestConflict) return { status: 409, body: { error: { code: "idempotency_conflict", message: error.message } } };
                throw error;
            }
        }
    }

    return null;
}

/**
 * 把工作流摊平成"节点 + 输入"清单，给字段编辑器选 `node.input`、给输出节点选择器列候选。
 * 只读图结构，不猜语义：连线的输入标 link（不能当字段覆写），字面量按值的类型给 text/number/boolean。
 */
export type FlatNode = {
    id: string;
    classType: string;
    title?: string;
    outputLike: boolean;
    inputs: Array<{ name: string; type: "text" | "number" | "boolean" | "link"; value?: string | number | boolean }>;
};

type ApiNode = { class_type?: string; _meta?: { title?: string }; inputs?: Record<string, unknown> };

export function flattenWorkflowNodes(workflow: unknown): FlatNode[] {
    const raw = workflow as (Record<string, unknown> & { nodes?: unknown }) | null;
    const graph = (Array.isArray(raw?.nodes) ? convertComfyWorkflowToApi(raw as Record<string, unknown>) : raw ?? {}) as Record<string, ApiNode>;
    const outputPattern = /^(Save|Preview|VHS_|.*Save.*|.*Preview.*)/i;
    return Object.entries(graph)
        .filter(([, node]) => Boolean(node) && typeof node === "object" && typeof (node as ApiNode).class_type === "string")
        .map(([id, node]) => {
            const typed = node as ApiNode;
            const inputs: FlatNode["inputs"] = Object.entries(typed.inputs ?? {}).map(([name, value]) => {
                if (Array.isArray(value) && value.length === 2 && typeof value[1] === "number") return { name, type: "link" as const };
                if (typeof value === "number") return { name, type: "number" as const, value };
                if (typeof value === "boolean") return { name, type: "boolean" as const, value };
                if (typeof value === "string") return { name, type: "text" as const, value };
                return { name, type: "link" as const };
            });
            const classType = String(typed.class_type);
            return { id, classType, title: typed._meta?.title, outputLike: outputPattern.test(classType), inputs };
        });
}
