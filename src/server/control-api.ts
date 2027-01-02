import { isMagi2Format } from "./magi2-prompts.js";
import { ExecutionOnlyError, executionOnlyRequested } from "../workflows/execution-only.js";
import {readInputMedia,sceneCount} from "../runtime/input-media.js";
import {scenarioFromReferenceCount} from "../models/registry.js";
import { handleRunApi } from "./run-api.js";
import { deleteRunSnapshots, listRunSnapshots, summarizeRunSnapshots } from "../storage/runs.js";
import { handleOutputGallery } from "./output-gallery.js";
import fs from "node:fs/promises";
import path from "node:path";
import { basename as pathBasename, join as pathJoin } from "node:path";

import { loadInstances, saveInstances, validateInstance } from "../comfyui/instances.js";
import { readLocalComfyWorkflow } from "../comfyui/local-workflow-file.js";
import type { WorkflowField, ProvisionNotify } from "../contracts.js";
import { buildModelViews, createModel, deleteModel, duplicateModel, listModelEntries, syncModels, updateModel, workflowCapability, type InputScenario, type ModelCapability, type ModelPatch, type OmniCandidate, type SyncedModelInput } from "../models/registry.js";
import { deleteCatalogExtra, setCatalogExtraExposed } from "../models/catalog-extras.js";
import { controlCatalogExtras } from "../models/catalog-extras.js";
import type { Engine } from "./engine.js";

/** RunningHub 站点；不合法的值交给后端 normalizeSite 兜底成 default。 */
type RunningHubSiteValue = "default" | "ai" | "cn";
const siteOf = (value: unknown): RunningHubSiteValue | undefined =>
    value === "ai" || value === "cn" || value === "default" ? value : undefined;
import { handleWorkflowApi, type ApiResult } from "./workflow-api.js";
import { clearMockLog, debugState, mockImageSize, mockMediaFile, mockVideoSpec, readMockLog, setDebugState, type MockKind } from "./debug-mode.js";
import { channelById, deleteTextChannel, fetchChannelModels, listTextChannels, normalizeHeaders, normalizeEffort, publicTextChannel, saveTextChannel, testChannel, textModelViews } from "./text-channels.js";
import { analyzeOmniWorkflows, analyzeWorkflowFields, clearCompileCache, compilePrompt, diagnoseOmniIndex, minRequiredImages, readLlmSettings, routeOmniModel, workflowLlmOf, writeLlmSettings } from "./llm.js";
import { DEFAULT_ANALYZE_PROMPT, DEFAULT_INDEX_PROMPT, DEFAULT_ROUTE_PROMPT } from "./omni-prompts.js";
import { handleSettings } from "./settings-api.js";
import { handleStyleRecipes } from "./style-recipes-api.js";
import {
    buildOverall, buildParamOptions, buildRoutingStats, buildWorkflowStats, effectiveStatsMaxScan, PARAM_LABELS,
    prepareStatLogs, standardParamsOfLog, type StatFilter,
} from "./log-stats.js";

/**
 * 控制面里"非工作流"的三组接口：ComfyUI 实例、生成日志、RunningHub。
 *
 * 分工与 workflow-api 一致：这里只做 HTTP ↔ 已有能力的映射，业务判断都在
 * `comfyui/instances.ts`、`storage/persistence.ts`、`runtime/runninghub.ts` 里。
 */
export type ControlBody = () => Promise<Record<string, unknown>>;

const err = (status: number, message: string): ApiResult => ({ status, body: { error: { message } } });

const MASK = "********";

/**
 * 密钥按掩码回给前端：真值只留在服务端。
 * setConfig 认这个掩码为"没改"，所以表单原样提交不会把密钥清掉。
 */
function maskRunningHubConfig<T extends Record<string, unknown>>(config: T): T {
    const mask = (value: unknown) => (value ? MASK : "");
    const siteApiKeys = (config.siteApiKeys ?? {}) as Record<string, unknown>;
    return {
        ...config,
        apiKey: mask(config.apiKey),
        walletApiKey: mask(config.walletApiKey),
        siteApiKeys: { ai: mask(siteApiKeys.ai), cn: mask(siteApiKeys.cn) },
    };
}

async function probeInstance(url: string, timeoutMs = 3000): Promise<{ ready: boolean; device?: string; error?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(`${url.replace(/\/$/, "")}/system_stats`, { signal: controller.signal });
        if (!response.ok) return { ready: false, error: `HTTP ${response.status}` };
        const stats = (await response.json()) as { devices?: Array<{ name?: string }> };
        return { ready: true, device: stats.devices?.[0]?.name };
    } catch (error) {
        return { ready: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
        clearTimeout(timer);
    }
}

async function handleInstances(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    // 实例在引擎里就是"地址列表 + 地址→本机根目录"（comfyui-instances.json），不另造一套 id/name。
    if (path === "/api/instances" && method === "GET") {
        const data = await loadInstances();
        const probe = url.searchParams.get("probe") === "1";
        const items = await Promise.all(
            (data.instances ?? []).map(async (address) => ({
                url: address,
                root: data.roots?.[address.replace(/^https?:\/\//, "")] ?? null,
                ...(probe ? await probeInstance(address) : {}),
            })),
        );
        return { status: 200, body: { data: items, comfyUrl: engine.bridge.getUrl(), roots: Object.keys(data.roots ?? {}).length } };
    }
    if (path === "/api/instances" && method === "POST") {
        const payload = await body();
        const address = String(payload.url ?? "").trim().replace(/\/+$/, "");
        const invalid = validateInstance(address);
        if (invalid) return err(400, invalid);
        const data = await loadInstances();
        const instances = data.instances.includes(address) ? data.instances : [...data.instances, address];
        const root = String(payload.root ?? "").trim().replace(/\/+$/, "");
        const roots = { ...(data.roots ?? {}) };
        if (root) roots[address.replace(/^https?:\/\//, "")] = root;
        await saveInstances({ instances, roots });
        return { status: 200, body: { url: address, root: root || null } };
    }
    if (path === "/api/instances" && method === "DELETE") {
        const address = (url.searchParams.get("url") ?? "").trim();
        if (!address) return err(400, "缺少要删除的实例地址");
        const data = await loadInstances();
        const key = address.replace(/^https?:\/\//, "");
        const roots = { ...(data.roots ?? {}) };
        delete roots[key];
        await saveInstances({ instances: data.instances.filter((item) => item !== address), roots });
        return { status: 200, body: { ok: true } };
    }
    if (path === "/api/instances/root" && method === "PUT") {
        const payload = await body();
        const address = String(payload.url ?? "").trim();
        const root = String(payload.root ?? "").trim().replace(/\/+$/, "");
        const data = await loadInstances();
        if (!data.instances.includes(address)) return err(404, "实例不存在");
        const roots = { ...(data.roots ?? {}) };
        const key = address.replace(/^https?:\/\//, "");
        if (root) roots[key] = root;
        else delete roots[key];
        await saveInstances({ instances: data.instances, roots });
        return { status: 200, body: { url: address, root: root || null } };
    }
    return null;
}

type LocalWorkflowFile = { instance: string; relativePath: string; name: string; bytes: number; modifiedAt: number; ui: boolean };

/** 已登记实例里本机可直读的那部分（只有回环 + 配了根目录的实例才能扫盘）。 */
function readableRoots(instances: { instances: string[]; roots?: Record<string, string> }) {
    const out: Array<{ instance: string; root: string }> = [];
    for (const address of instances.instances ?? []) {
        const instance = address.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
        if (!/^(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(instance)) continue;
        const root = instances.roots?.[instance];
        if (root) out.push({ instance, root });
    }
    return out;
}

async function scanLocalWorkflows(instances: Awaited<ReturnType<typeof loadInstances>>): Promise<LocalWorkflowFile[]> {
    const files: LocalWorkflowFile[] = [];
    for (const { instance, root } of readableRoots(instances)) {
        const workflowsDir = path.join(root, "user", "default", "workflows");
        try { await fs.access(path.join(root, "main.py")); } catch { continue; }
        const walk = async (dir: string): Promise<void> => {
            let entries;
            try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
            for (const entry of entries) {
                if (entry.isSymbolicLink()) continue;
                const absolute = path.join(dir, entry.name);
                if (entry.isDirectory()) { await walk(absolute); continue; }
                if (!entry.isFile()) continue;
                const lower = entry.name.toLowerCase();
                if (!lower.endsWith(".json") || lower.endsWith(".config.json")) continue;
                const stat = await fs.stat(absolute).catch(() => undefined);
                if (!stat) continue;
                let ui = false;
                try {
                    const parsed = JSON.parse(await fs.readFile(absolute, "utf8")) as { nodes?: unknown };
                    ui = Array.isArray(parsed.nodes);
                } catch { /* 坏文件照样列出来，前端提示即可 */ }
                files.push({
                    instance,
                    relativePath: path.relative(workflowsDir, absolute).split(path.sep).join("/"),
                    name: entry.name.replace(/\.json$/i, ""),
                    bytes: stat.size,
                    modifiedAt: stat.mtimeMs,
                    ui,
                });
            }
        };
        await walk(workflowsDir);
    }
    return files.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

async function handleComfyImport(engine: Engine, method: string, pathname: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (pathname === "/api/comfyui/local-workflows" && method === "GET") {
        const files = await scanLocalWorkflows(await loadInstances());
        return { status: 200, body: { data: files } };
    }
    if (pathname === "/api/workflows/import-comfyui" && method === "POST") {
        const payload = await body();
        const instance = String(payload.instance ?? "").trim();
        const relativePath = String(payload.relativePath ?? "").split("\\").join("/");
        if (!instance || !relativePath) return err(400, "缺少 instance 或 relativePath");

        let read: Awaited<ReturnType<typeof readLocalComfyWorkflow>>;
        try {
            read = await readLocalComfyWorkflow(await loadInstances(), instance, relativePath);
        } catch (error) {
            return err(400, error instanceof Error ? error.message : String(error));
        }
        let workflow: unknown;
        try { workflow = JSON.parse(read.raw); } catch { return err(400, "不是合法 JSON"); }

        const stored = await engine.workflows.importLocalSource(workflow as Record<string, unknown>, {
            instance,
            relativePath,
            syncedSha256: read.sha256,
            syncedAt: new Date().toISOString(),
        });
        return { status: 201, body: stored };
    }
    return null;
}

/** 上游 apiKey 只留在服务端，列表/详情一律掩码（画布那边也是这么做的）。 */
function maskModel<T extends { endpoint?: { apiKey?: string }; alias?: string }>(model: T): Omit<T,"alias"> & { hasApiKey?: boolean } {
    const { alias: _legacyAlias, ...visible } = model;
    if (!visible.endpoint) return visible;
    const { apiKey, ...rest } = visible.endpoint;
    return { ...visible, endpoint: rest as T["endpoint"], ...(apiKey ? { hasApiKey: true } : {}) };
}

async function handleModels(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (path === "/api/models" && method === "GET") {
        const capability = url.searchParams.get("capability");
        // 与 `/v1/models` 共用目录来源：控制台必须看得到调用方能选到的全部 model。
        const models = [...await buildModelViews(engine), ...controlCatalogExtras(engine)];
        const listed = capability ? models.filter((model) => model.capability_resolved === capability) : models;
        return { status: 200, body: { object: "list", data: listed.map(maskModel) } };
    }
    if (path === "/api/models/sync" && method === "POST") {
        const payload = (await body()) as { channel?: string; models?: SyncedModelInput[]; prune?: boolean };
        if (!Array.isArray(payload.models)) return err(400, "models 必须是数组");
        const result = await syncModels(engine, {
            ...(payload.channel ? { channel: String(payload.channel) } : {}),
            models: payload.models,
            ...(payload.prune === false ? { prune: false } : {}),
        });
        return { status: 200, body: result };
    }
    if (path === "/api/models" && method === "POST") {
        const payload = await body();
        try {
            return { status: 201, body: createModel(engine, payload as ModelPatch & { name?: string; workflows?: string[] }) };
        } catch (error) {
            return err(400, error instanceof Error ? error.message : String(error));
        }
    }
    if (path === "/api/models/omni/analyze" && method === "POST") {
        const payload = await body();
        if(executionOnlyRequested(payload.executionOnly)) throw new ExecutionOnlyError("execution_only_text_forbidden", "纯执行不会调用文字模型", "author_prompt");
        const names = Array.isArray(payload.workflows) ? payload.workflows.map(String).filter(Boolean) : (await engine.workflows.list()).map((item) => item.name);
        const capability: ModelCapability | undefined =
            payload.capability === "image" || payload.capability === "video" || payload.capability === "audio" || payload.capability === "text"
                ? payload.capability
                : undefined;
        const workflows: Array<{ name: string; title?: string; fields?: string[]; description?: string; minImages?: number }> = [];
        for (const name of names.slice(0, 60)) {
            try {
                const detail = await engine.workflows.get(name);
                const produced = workflowCapability(detail.workflow as Record<string, unknown>, (detail.config.outputNodes ?? []).map(String));
                if (capability && produced !== capability) continue;
                workflows.push({
                    name,
                    title: detail.config.title,
                    description: detail.config.description,
                    fields: (detail.config.fields ?? []).map((field) => field.name || field.input || field.id).filter(Boolean),
                    minImages: minRequiredImages(detail.workflow as Record<string, unknown>, detail.config.fields ?? []),
                });
            } catch { /* 名字已失效就跳过，别让整个分析挂掉 */ }
        }
        const result = await analyzeOmniWorkflows(engine, {
            workflows,
            ...(typeof payload.hint === "string" ? { hint: payload.hint } : {}),
            ...(typeof payload.model === "string" && payload.model ? { modelRef: payload.model } : {}),
            ...(typeof payload.reasoningEffort === "string" && payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}),
        });
        return {
            status: 200,
            body: {
                ...result,
                scope: { capability: capability ?? null, requested: names.length, matched: workflows.length },
            },
        };
    }
    if (path === "/api/models/omni/route-preview" && method === "POST") {
        const payload = await body();
        if(executionOnlyRequested(payload.executionOnly)) throw new ExecutionOnlyError("execution_only_text_forbidden", "纯执行不会调用文字模型", "author_prompt");
        const media=readInputMedia(payload.inputMedia);
        if(payload.inputMedia!==undefined&&!media)return err(400,"inputMedia 必须为五项非负整数，首尾帧各不超过 1");
        const scenario = media?scenarioFromReferenceCount(sceneCount(media)):(["text", "single", "multi"].includes(String(payload.scenario)) ? payload.scenario : "text") as InputScenario;
        const defaults = payload.defaultByScenario && typeof payload.defaultByScenario === "object"
            ? payload.defaultByScenario as Partial<Record<InputScenario, string>>
            : undefined;
        const defaultWorkflow = defaults?.[scenario];
        return {
            status: 200,
            body: await routeOmniModel(engine, {
                prompt: String(payload.prompt ?? ""),
                ...(media?{inputMedia:media}:{}),
                scenario,
                ...(typeof payload.referenceCount === "number" ? { referenceCount: payload.referenceCount } : {}),
                candidates: Array.isArray(payload.candidates) ? payload.candidates : [],
                ...(defaultWorkflow && defaultWorkflow !== "__unsupported__" ? { defaultWorkflow } : {}),
                ...(typeof payload.model === "string" && payload.model ? { modelRef: payload.model } : {}),
                ...(typeof payload.reasoningEffort === "string" && payload.reasoningEffort ? { reasoningEffort: payload.reasoningEffort } : {}),
                ...(typeof payload.routeRule === "string" && payload.routeRule.trim() ? { routeRule: payload.routeRule } : {}),
            }),
        };
    }

    if (path === "/api/models/omni/diagnose" && method === "POST") {
        // 索引体检：只读检查，不写配置、不调解析模型。前端用它回答
        // 「为什么这个全能模型总走默认工作流 / 为什么新加的工作流选不到」。
        const payload = await body();
        let candidates: OmniCandidate[] = Array.isArray(payload.candidates) ? payload.candidates as OmniCandidate[] : [];
        const payloadDefaults = payload.defaultByScenario && typeof payload.defaultByScenario === "object"
            ? payload.defaultByScenario as Partial<Record<InputScenario, string>>
            : undefined;
        let defaultByScenario = payloadDefaults;
        let indexPrompt = typeof payload.indexPrompt === "string" ? payload.indexPrompt : "";
        let routeRule = typeof payload.routeRule === "string" ? payload.routeRule : "";
        let modelName: string | null = null;
        if (typeof payload.modelId === "string" && payload.modelId) {
            const entry = listModelEntries(engine).find((item) => item.id === payload.modelId);
            if (entry?.omni) {
                modelName = entry.name;
                if (!candidates.length) candidates = entry.omni.candidates ?? [];
                if (!defaultByScenario) defaultByScenario = entry.omni.defaultByScenario ?? entry.routing;
                if (!indexPrompt) indexPrompt = entry.omni.indexPrompt ?? "";
                if (!routeRule) routeRule = entry.omni.routeRule ?? "";
            }
        }
        const existing = (await engine.workflows.list()).map((item) => item.name);
        const existingSet = new Set(existing);
        // 只对「勾选了但没有触发词」的候选去读标题/描述，用来生成补齐建议：不编内容、按现有元数据兜底。
        const summaries: Array<{ name: string; title?: string; description?: string; fields?: string[] }> = [];
        for (const item of candidates) {
            if (!item?.workflow || !item.enabled || !existingSet.has(item.workflow)) continue;
            if ((item.triggers ?? []).some((trigger) => String(trigger ?? "").trim())) continue;
            try {
                const detail = await engine.workflows.get(item.workflow);
                summaries.push({
                    name: item.workflow,
                    title: detail.config.title,
                    description: detail.config.description,
                    fields: (detail.config.fields ?? []).map((field) => field.name || field.input || field.id).filter(Boolean) as string[],
                });
            } catch { /* 失效候选由 existingWorkflows 报 error，不用在这里重复 */ }
        }
        return {
            status: 200,
            body: {
                model: modelName,
                ...diagnoseOmniIndex({
                    candidates,
                    ...(defaultByScenario ? { defaultByScenario } : {}),
                    indexPrompt,
                    routeRule,
                    summaries,
                    existingWorkflows: existing,
                }),
            },
        };
    }

    const match = /^\/api\/models\/([^/]+)(\/duplicate)?$/.exec(path);
    if (match) {
        const id = (() => {
            try { return decodeURIComponent(match[1]); } catch { return match[1]; }
        })();
        if (match[2] && method === "POST") {
            const payload = await body();
            try {
                return { status: 201, body: duplicateModel(engine, id, payload.name ? String(payload.name) : undefined) };
            } catch (error) {
                return err(400, error instanceof Error ? error.message : String(error));
            }
        }
        if (method === "GET") {
            const views = [...await buildModelViews(engine), ...controlCatalogExtras(engine)];
            const model = views.find((item) => item.id === id || item.name === id);
            return model ? { status: 200, body: maskModel(model) } : err(404, `模型不存在：${id}`);
        }
        if (method === "PUT") {
            const change = await body();
            if ("exposed" in change) {
                const extra = setCatalogExtraExposed(engine, id, Boolean(change.exposed));
                if (extra) return { status: 200, body: maskModel(extra) };
            }
            try {
                const updated = updateModel(engine, id, change);
                // 回读完整 view：前端场景路由下拉读的是 routing_resolved，
                // 只回裸 entry 会让「不支持（留空）」等切换在抽屉里显示旧值，看着像点不动。
                const view = (await buildModelViews(engine)).find((item) => item.id === updated.id);
                return { status: 200, body: maskModel(view ?? updated) };
            } catch (error) {
                return err(400, error instanceof Error ? error.message : String(error));
            }
        }
        if (method === "DELETE") {
            if (deleteCatalogExtra(engine, id)) return { status: 200, body: { ok: true } };
            return deleteModel(engine, id) ? { status: 200, body: { ok: true } } : err(404, `模型不存在：${id}`);
        }
    }
    return null;
}

/** 统计页：从 query 解析基础过滤 + 标准参数值筛选（params JSON 或 ?seed=… 直写都收）。 */
function statFilterOf(url: URL): StatFilter {
    const get = (key: string) => url.searchParams.get(key) || undefined;
    const standard: Record<string, string> = {};
    const raw = get("params");
    if (raw) {
        try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                for (const [key, value] of Object.entries(parsed)) {
                    if (value === undefined || value === null || value === "") continue;
                    standard[key] = String(value);
                }
            }
        } catch {
            // 非法 JSON 当没传，不让一个坏参数把整页打挂。
        }
    }
    for (const key of Object.keys(PARAM_LABELS)) {
        const value = get(key);
        if (value) standard[key] = value;
    }
    const sort = get("sort");
    return {
        from: get("from"), to: get("to"), status: get("status"), model: get("model"),
        platform: get("platform"), q: get("q"), standard,
        sort: sort === "count" || sort === "recent" ? sort : "avg",
    };
}

/** 工作流字段按名字现取现解析并缓存，供标准角色绑定用；历史日志也能算。 */
function workflowFieldsOf(engine: Engine, workflow: string): WorkflowField[] {
    if (!workflow) return [];
    const config = engine.persistence.getWorkflowConfig(workflow);
    if (!config?.fieldsJson) return [];
    try {
        const parsed = JSON.parse(config.fieldsJson) as unknown;
        return Array.isArray(parsed) ? parsed as WorkflowField[] : [];
    } catch {
        return [];
    }
}

/** 统计接口共用：读一批日志 + 按角色归一化；超过上限的部分不参与统计，并明确上报。 */
function preparedStats(engine: Engine, filter: StatFilter) {
    const maxScan = effectiveStatsMaxScan(engine.settings);
    const found = engine.persistence.listGenerationLogs({
        from: filter.from, to: filter.to, status: filter.status as never,
        model: filter.model, platform: filter.platform, q: filter.q,
        limit: maxScan + 1,
    });
    const truncated = found.length > maxScan;
    const logs = truncated ? found.slice(0, maxScan) : found;
    return {
        prepared: prepareStatLogs(logs, (workflow) => workflowFieldsOf(engine, workflow), filter),
        scanned: logs.length,
        truncated,
        maxScan,
    };
}

async function handleStats(engine: Engine, method: string, path: string, url: URL, _body: ControlBody): Promise<ApiResult | null> {
    if (method !== "GET") return null;
    if (path === "/api/stats/workflows") {
        const filter = statFilterOf(url);
        const { prepared, scanned, truncated, maxScan } = preparedStats(engine, filter);
        const rows = buildWorkflowStats(prepared, filter);
        // 可选项基于基础过滤后的全量日志，不受当前参数筛选影响。
        const availableParams = buildParamOptions(prepared);
        return {
            status: 200,
            body: {
                data: rows, availableParams, summary: buildOverall(rows), total: rows.length,
                scanned, truncated, maxScan,
            },
        };
    }
    if (path === "/api/stats/runs") {
        const rows = engine.db.prepare(
            "SELECT model, COUNT(*) AS runs FROM tasks WHERE model IS NOT NULL AND model <> '' GROUP BY model",
        ).all() as Array<{ model: string; runs: number }>;
        return { status: 200, body: { data: rows.map(row => ({ model: row.model, runs: Number(row.runs) })) } };
    }
    if (path === "/api/stats/routing") {
        // 选路质量：literal/soft/rule 越高越好，default 表示「提示词没命中、退回场景默认」。
        const filter = statFilterOf(url);
        const { prepared, scanned, truncated, maxScan } = preparedStats(engine, filter);
        return { status: 200, body: { data: buildRoutingStats(prepared), scanned, truncated, maxScan } };
    }
    if (path === "/api/stats/params") {
        const filter = statFilterOf(url);
        const { prepared, scanned, truncated, maxScan } = preparedStats(engine, filter);
        return { status: 200, body: { data: buildParamOptions(prepared), scanned, truncated, maxScan } };
    }
    return null;
}

async function handleLogs(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (path === "/api/logs" && method === "GET") {
        const get = (key: string) => url.searchParams.get(key) || undefined;
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const offset = Number(url.searchParams.get("offset") ?? 0);
        // 排序只放行白名单键；传别的值当作没传，回落到默认的时间倒序。
        const sortKeys = ["createdAt", "durationMs", "status", "model", "platform", "workflow"] as const;
        const sortRaw = get("sort");
        const sort = sortKeys.find((key) => key === sortRaw);
        const orderRaw = get("order");
        const filter = {
            platform: get("platform"),
            model: get("model"),
            status: get("status") as never,
            from: get("from"),
            to: get("to"),
            q: get("q"),
            sort,
            order: orderRaw === "asc" ? ("asc" as const) : orderRaw === "desc" ? ("desc" as const) : undefined,
            limit: Number.isSafeInteger(limit) ? Math.max(1, Math.min(1000, limit)) : 50,
            offset: Number.isSafeInteger(offset) ? Math.max(0, offset) : 0,
        };
        const {data, total} = listRunSnapshots(engine.db, filter, filter.limit, filter.offset);
        // 每条日志附带按标准角色归一化后的关键参数（尺寸/时长/步数/种子…），
        // 复用统计层的能力：历史日志的 params.fields 只有字段 id→值，也能现算出来。
        // 按 workflow 缓存字段解析，避免逐条重复 JSON.parse。
        const fieldsCache = new Map<string, ReturnType<typeof workflowFieldsOf>>();
        const enriched = data.map((log) => {
            const wf = log.workflow || "";
            let fields = fieldsCache.get(wf);
            if (!fields) {
                fields = workflowFieldsOf(engine, wf);
                fieldsCache.set(wf, fields);
            }
            return { ...log, standard: standardParamsOfLog(log as never, fields) };
        });
        return { status: 200, body: { object: "list", data: enriched, total, limit: filter.limit, offset: filter.offset } };
    }
    if (path === "/api/logs/summary" && method === "GET") {
        return { status: 200, body: summarizeRunSnapshots(engine.db) };
    }

    if (path === "/api/logs" && method === "DELETE") {
        const payload = await body();
        const ids = Array.isArray(payload.ids) ? payload.ids.map(String) : payload.id ? [String(payload.id)] : [];
        if (!ids.length) return err(400, "缺少要删除的日志 id");
        if (ids.length > 1000) return err(400, "每次最多删除 1000 条历史日志");
        const removed = deleteRunSnapshots(engine.db, ids);
        if (removed === "active") return err(409, "仍在运行或待确认的记录不可清理，本次未删除任何日志");
        return { status: 200, body: { removed } };
    }
    if (path === "/api/logs/input-image" && method === "GET") {
        // 输入参考图的轻量复用：日志只存了上传时落盘的文件名，这里按文件名去
        // ComfyUI input/ 读原件（不复制、不入库）；文件还在就返回，被清了就 404 → 前端标「丢失」。
        const name = url.searchParams.get("file") || "";
        const safe = name ? pathBasename(name) : "";
        if (!safe || safe !== name) return err(400, "文件名不合法");
        const inputDir = engine.bridge.localH3DirectConfig().inputDir;
        if (!inputDir) return err(404, "本地 ComfyUI 未配置");
        const target = pathJoin(inputDir, safe);
        let bytes: Buffer;
        try {
            bytes = await fs.readFile(target);
        } catch {
            return err(404, "本地文件已丢失");
        }
        const mime = /\.jpe?g$/i.test(safe) ? "image/jpeg"
            : /\.png$/i.test(safe) ? "image/png"
            : /\.webp$/i.test(safe) ? "image/webp"
            : /\.gif$/i.test(safe) ? "image/gif"
            : /\.wav$/i.test(safe) ? "audio/wav"
            : /\.mp3$/i.test(safe) ? "audio/mpeg"
            : "application/octet-stream";
        return { status: 200, raw: bytes, mimeType: mime };
    }
    return null;
}

async function handleRunningHub(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (!path.startsWith("/api/runninghub")) return null;
    const runningHub = engine.runningHub;

    if (path === "/api/runninghub" && method === "GET") {
        return { status: 200, body: { config: maskRunningHubConfig(runningHub.getConfig()), status: runningHub.status(), session: runningHub.sessionStatus() } };
    }
    if (path === "/api/runninghub/config" && method === "PUT") {
        runningHub.setConfig(await body());
        // 回给前端的一律是掩码版：setConfig 的返回值带明文密钥，不能直接透出去。
        return { status: 200, body: { config: maskRunningHubConfig(runningHub.getConfig()), status: runningHub.status() } };
    }
    if (path === "/api/runninghub/session" && method === "GET") {
        return { status: 200, body: runningHub.sessionStatus(siteOf(url.searchParams.get("site"))) };
    }
    if (path === "/api/runninghub/session" && method === "POST") {
        const payload = await body();
        const site = siteOf(payload.site);
        const session = payload.import === true ? await runningHub.importBrowserSession(site) : await runningHub.setSessionToken(String(payload.token ?? ""), site);
        return { status: 200, body: session };
    }
    if (path === "/api/runninghub/session" && method === "DELETE") {
        return { status: 200, body: runningHub.disconnectSession(siteOf(url.searchParams.get("site"))) };
    }
    if (path === "/api/runninghub/profiles" && method === "GET") {
        return { status: 200, body: { data: runningHub.listWorkflowProfiles() } };
    }
    if (path === "/api/runninghub/profiles" && method === "PUT") {
        return { status: 200, body: runningHub.saveWorkflowProfile(await body()) };
    }
    if (path === "/api/runninghub/inspect" && method === "POST") {
        const payload = await body();
        return { status: 200, body: await runningHub.inspectWorkflow(payload.workflowId ? String(payload.workflowId) : undefined, siteOf(payload.site)) };
    }
    if (path === "/api/runninghub/publish" && method === "POST") {
        const payload = await body();
        const workflowName = payload.workflow ? String(payload.workflow) : undefined;
        const detail = workflowName ? await engine.workflows.get(workflowName) : undefined;
        const localFields = detail?.config?.fields?.map((field) => ({ node: field.node, input: field.input, name: field.name, type: field.type, default: field.default, isPrompt: field.isPrompt, required: field.required })) ?? [];
        return {
            status: 200,
            body: await runningHub.publishLocalWorkflow({
                name: workflowName,
                graph: detail?.workflow,
                uiWorkflow: detail?.workflow,
                site: siteOf(payload.site),
                localFields,
            }),
        };
    }
    if (path === "/api/runninghub/tasks" && method === "GET") {
        const profileId = url.searchParams.get("profileId");
        if (!profileId) return err(400, "缺少 profileId");
        return { status: 200, body: { data: runningHub.listWorkflowTasks(profileId) } };
    }

    const profileMatch = /^\/api\/runninghub\/profiles\/([^/]+)(\/(graph|apply-fields))?$/.exec(path);
    if (profileMatch) {
        const id = (() => {
            try { return decodeURIComponent(profileMatch[1]); } catch { return profileMatch[1]; }
        })();
        const action = profileMatch[3];
        if (!action && method === "DELETE") {
            runningHub.removeWorkflowProfile(id);
            return { status: 200, body: { ok: true } };
        }
        if (action === "graph" && method === "GET") {
            return { status: 200, body: await runningHub.refreshProfileGraph(id) };
        }
        if (action === "apply-fields" && method === "POST") {
            const payload = await body();
            const workflowName = payload.workflow ? String(payload.workflow) : undefined;
            const detail = workflowName ? await engine.workflows.get(workflowName) : undefined;
            const localFields = detail?.config?.fields?.map((field) => ({ node: field.node, input: field.input, name: field.name, type: field.type, default: field.default, isPrompt: field.isPrompt, required: field.required })) ?? [];
            return { status: 200, body: runningHub.applyLocalFieldsToProfile(id, localFields, detail?.workflow) };
        }
    }
    return err(404, `未实现的 RunningHub 接口：${method} ${path}`);
}

/**
 * 调试模式（mock）：开关 + 命中日志。
 *
 * GET    /api/debug            → 开/关状态、延迟、日志路径、最近命中
 * PUT    /api/debug            → { enabled?, delayMs? }
 * GET    /api/debug/logs       → ?limit=200 命中记录（倒序）
 * DELETE /api/debug/logs       → 清空命中日志
 * POST   /api/debug/preview    → { kind: image|video|audio } 现场造一个假产物看效果
 */
async function handleDebug(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (!path.startsWith("/api/debug")) return null;

    if (path === "/api/debug" && method === "GET") {
        const log = readMockLog(engine, 50);
        return { status: 200, body: { ...debugState(engine), logPath: log.path, total: log.total, recent: log.entries } };
    }

    if (path === "/api/debug" && (method === "PUT" || method === "PATCH" || method === "POST")) {
        const payload = await body();
        const enabled = typeof payload.enabled === "boolean" ? payload.enabled : undefined;
        const delayMs = typeof payload.delayMs === "number" ? payload.delayMs : undefined;
        if (enabled === undefined && delayMs === undefined) return err(400, "PUT /api/debug 需要 enabled 或 delayMs");
        return { status: 200, body: setDebugState(engine, { enabled, delayMs }) };
    }

    if (path === "/api/debug/logs" && method === "GET") {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 200) || 200, 2000));
        const log = readMockLog(engine, limit);
        return { status: 200, body: { data: log.entries, total: log.total, path: log.path } };
    }

    if (path === "/api/debug/logs" && method === "DELETE") {
        await clearMockLog(engine);
        return { status: 200, body: { ok: true } };
    }

    if (path === "/api/debug/preview" && method === "POST") {
        const payload = await body();
        const kind = payload.kind === "video" || payload.kind === "audio" ? payload.kind : "image";
        const spec = kind === "image"
            ? mockImageSize(payload)
            : kind === "video"
                ? mockVideoSpec(payload)
                : { seconds: typeof payload.seconds === "number" ? payload.seconds : undefined };
        const file = await mockMediaFile(engine, kind as MockKind, `preview-${Date.now()}`, spec);
        return { status: 200, body: { file: { ...file, url: engine.media.url(file) } } };
    }

    return null;
}

/**
 * 文字模型渠道（OpenAI 兼容上游）。
 *
 * GET    /api/text-channels                 → 渠道列表（apiKey 掩码）
 * POST   /api/text-channels                 → 新建（没给 models 就顺手拉一次上游 /models）
 * PUT    /api/text-channels/{id}            → 改（apiKey 传 "" 表示清空，不传表示保持）
 * DELETE /api/text-channels/{id}
 * POST   /api/text-channels/{id}/models     → 从上游重新拉模型列表并保存
 * POST   /api/text-channels/{id}/test       → { model?, message? } 发一句试通
 */
async function handleTextChannels(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (!path.startsWith("/api/text-channels")) return null;

    const match = /^\/api\/text-channels\/([^/]+)(\/models|\/test)?$/.exec(path);

    if (path === "/api/text-channels" && method === "GET") {
        return { status: 200, body: { data: listTextChannels(engine).map(publicTextChannel) } };
    }

    if (path === "/api/text-channels" && method === "POST") {
        const payload = await body();
        let channel;
        try {
            channel = saveTextChannel(engine, {
                name: typeof payload.name === "string" ? payload.name : undefined,
                baseUrl: String(payload.baseUrl ?? ""),
                apiKey: typeof payload.apiKey === "string" ? payload.apiKey : undefined,
                models: Array.isArray(payload.models) ? payload.models.map(String).filter(Boolean) : [],
                reasoningEffort: typeof payload.reasoningEffort === "string" ? payload.reasoningEffort : undefined,
                reasoningOffStyle: typeof payload.reasoningOffStyle === "string" ? payload.reasoningOffStyle : undefined,
                modelReasoning: payload.modelReasoning && typeof payload.modelReasoning === "object"
                    ? payload.modelReasoning as Record<string, string>
                    : undefined,
                headers: normalizeHeaders(payload.headers) ?? undefined,
                enabled: payload.enabled !== false,
                note: typeof payload.note === "string" ? payload.note : undefined,
            });
        } catch (error) {
            return err(400, (error as Error).message);
        }
        // 拉一次上游模型当候选；暴露哪些仍以用户挑的 models 为准（100 个模型全塞给画布没法用）
        let modelsError: string | null = null;
        try {
            const available = await fetchChannelModels(channel);
            channel = saveTextChannel(engine, {
                id: channel.id,
                availableModels: available,
                models: channel.models.length ? channel.models : available,
            });
        } catch (error) {
            modelsError = (error as Error).message;
        }
        return { status: 201, body: { channel: publicTextChannel(channel), modelsError } };
    }

    if (match && match[2] === undefined && method === "PUT") {
        const payload = await body();
        const existing = channelById(engine, decodeURIComponent(match[1]));
        if (!existing) return err(404, "渠道不存在");
        try {
            const channel = saveTextChannel(engine, {
                id: existing.id,
                name: typeof payload.name === "string" ? payload.name : undefined,
                baseUrl: typeof payload.baseUrl === "string" ? payload.baseUrl : undefined,
                apiKey: payload.apiKey === undefined ? undefined : payload.apiKey === null ? null : String(payload.apiKey),
                models: Array.isArray(payload.models) ? payload.models.map(String).filter(Boolean) : undefined,
                availableModels: Array.isArray(payload.availableModels) ? payload.availableModels.map(String).filter(Boolean) : undefined,
                // 思考等级：字符串 = 设定，null/"" = 清空（回到不干预），不传 = 保持
                reasoningEffort: payload.reasoningEffort === undefined
                    ? undefined
                    : payload.reasoningEffort === null ? null : String(payload.reasoningEffort),
                // 关闭思考的写法：字符串 = 设定，null = 回默认（none），不传 = 保持
                reasoningOffStyle: payload.reasoningOffStyle === undefined
                    ? undefined
                    : payload.reasoningOffStyle === null ? null : String(payload.reasoningOffStyle),
                modelReasoning: payload.modelReasoning === undefined
                    ? undefined
                    : payload.modelReasoning === null ? null : payload.modelReasoning as Record<string, string>,
                // 自定义请求头：对象 = 设定，null/{} = 清空，不传 = 保持
                headers: payload.headers === undefined
                    ? undefined
                    : normalizeHeaders(payload.headers) ?? null,
                enabled: typeof payload.enabled === "boolean" ? payload.enabled : undefined,
                note: payload.note === undefined ? undefined : payload.note === null ? null : String(payload.note),
            });
            return { status: 200, body: { channel: publicTextChannel(channel) } };
        } catch (error) {
            return err(400, (error as Error).message);
        }
    }

    if (match && match[2] === undefined && method === "DELETE") {
        const existing = channelById(engine, decodeURIComponent(match[1]));
        if (!existing) return err(404, "渠道不存在");
        deleteTextChannel(engine, existing.id);
        return { status: 200, body: { ok: true } };
    }

    if (match && match[2] === "/models" && method === "POST") {
        const channel = channelById(engine, decodeURIComponent(match[1]));
        if (!channel) return err(404, "渠道不存在");
        try {
            const available = await fetchChannelModels(channel);
            const saved = saveTextChannel(engine, {
                id: channel.id,
                availableModels: available,
                // 已经挑过的保留（过滤掉上游消失的），全新渠道才默认全选
                models: channel.models.length ? channel.models.filter((model) => available.includes(model)) : available,
            });
            return { status: 200, body: { channel: publicTextChannel(saved), models: available } };
        } catch (error) {
            return err(502, (error as Error).message);
        }
    }

    if (match && match[2] === "/test" && method === "POST") {
        const channel = channelById(engine, decodeURIComponent(match[1]));
        if (!channel) return err(404, "渠道不存在");
        const payload = await body();
        const model = typeof payload.model === "string" && payload.model ? payload.model : channel.models[0];
        if (!model) return err(400, "这个渠道还没有模型：先拉取模型列表或手填一个");
        try {
            const result = await testChannel(channel, model, typeof payload.message === "string" ? payload.message : undefined);
            return { status: 200, body: result };
        } catch (error) {
            return err(502, (error as Error).message);
        }
    }

    return null;
}

/**
 * LLM 前置解析：全局默认 + 单工作流配置 + 两个试跑口子。
 *
 * GET    /api/llm                          → { settings, models, channels }
 * PUT    /api/llm                          → { defaultModel?, timeoutMs? }
 * PUT    /api/workflows/{name}/llm         → { enabled, model?, instructions?, timeoutMs? }  存进工作流配置
 * POST   /api/workflows/{name}/llm/preview → { prompt, params? } 只跑解析，不执行工作流
 * POST   /api/workflows/{name}/llm/fields  → { model?, apply?, maxFields? } 分析工作流、建议可配置字段
 */
async function handleLlm(engine: Engine, method: string, path: string, url: URL, body: ControlBody): Promise<ApiResult | null> {
    if (path === "/api/llm" && method === "GET") {
        return {
            status: 200,
            body: {
                settings: readLlmSettings(engine),
                // 内置默认模板原样下发，控制台把它显示在输入框里供查看/基于它修改。
                defaults: { analyze: DEFAULT_ANALYZE_PROMPT, index: DEFAULT_INDEX_PROMPT, route: DEFAULT_ROUTE_PROMPT },
                models: textModelViews(engine).map((item) => ({ id: item.id, qualifiedId: item.qualifiedId, channel: item.channelName })),
                channels: listTextChannels(engine).map(publicTextChannel),
            },
        };
    }

    if (path === "/api/llm" && (method === "PUT" || method === "PATCH")) {
        const payload = await body();
        return {
            status: 200,
            body: writeLlmSettings(engine, {
                ...(typeof payload.defaultModel === "string" ? { defaultModel: payload.defaultModel } : {}),
                ...(typeof payload.timeoutMs === "number" ? { timeoutMs: payload.timeoutMs } : {}),
                ...(payload.reasoningEffort !== undefined ? { reasoningEffort: normalizeEffort(payload.reasoningEffort) } : {}),
                // 提示词模板覆盖：string=保存，null/空串=清空恢复内置默认
                ...(payload.omniAnalyzePrompt !== undefined ? { omniAnalyzePrompt: typeof payload.omniAnalyzePrompt === "string" ? payload.omniAnalyzePrompt : null } : {}),
                ...(payload.omniIndexPrompt !== undefined ? { omniIndexPrompt: typeof payload.omniIndexPrompt === "string" ? payload.omniIndexPrompt : null } : {}),
                ...(payload.omniRoutePrompt !== undefined ? { omniRoutePrompt: typeof payload.omniRoutePrompt === "string" ? payload.omniRoutePrompt : null } : {}),
            }),
        };
    }

    const llmMatch = /^\/api\/workflows\/([^/]+)\/llm(\/preview|\/fields)?$/.exec(path);
    if (!llmMatch) return null;
    const name = decodeURIComponent(llmMatch[1]);

    if (llmMatch[2] === undefined && (method === "PUT" || method === "PATCH")) {
        const payload = await body();
        let detail;
        try {
            detail = await engine.workflows.get(name);
        } catch {
            return err(404, "工作流不存在");
        }
        const current = detail.config;
        const enabled = payload.enabled === undefined ? Boolean(current.llm?.enabled) : Boolean(payload.enabled);
        const format = payload.promptFormat === undefined ? current.llm?.promptFormat : payload.promptFormat;
        if (format != null && format !== "" && !isMagi2Format(format) && !["ref2va","t2va","i2va","fl2va","l2va"].includes(String(format))) return err(400, "LLM 提示词格式无效");
        if (payload.maxOutputTokens !== undefined && (!Number.isInteger(payload.maxOutputTokens) || Number(payload.maxOutputTokens) < 1 || Number(payload.maxOutputTokens) > 32768)) return err(400, "LLM 输出 Token 上限无效");
        const llm = {
            enabled,
            ...(format ? { promptFormat: format as NonNullable<typeof current.llm>["promptFormat"] } : {}),
            ...(typeof payload.maxOutputTokens === "number" ? { maxOutputTokens: payload.maxOutputTokens } : current.llm?.maxOutputTokens ? { maxOutputTokens: current.llm.maxOutputTokens } : {}),
            ...(typeof payload.model === "string" ? (payload.model.trim() ? { model: payload.model.trim() } : {}) : current.llm?.model ? { model: current.llm.model } : {}),
            ...(typeof payload.instructions === "string" && payload.instructions ? { instructions: payload.instructions } : current.llm?.instructions ? { instructions: current.llm.instructions } : {}),
            ...(typeof payload.timeoutMs === "number" ? { timeoutMs: payload.timeoutMs } : current.llm?.timeoutMs ? { timeoutMs: current.llm.timeoutMs } : {}),
            ...(payload.reasoningEffort !== undefined ? { reasoningEffort: normalizeEffort(payload.reasoningEffort) } : current.llm?.reasoningEffort ? { reasoningEffort: current.llm.reasoningEffort } : {}),
        };
        const saved = await engine.workflows.saveConfig(name, { ...current, llm });
        clearCompileCache();
        return { status: 200, body: { llm: saved.config.llm ?? llm } };
    }

    if (llmMatch[2] === "/preview" && method === "POST") {
        const payload = await body();
        if(executionOnlyRequested(payload.executionOnly)) throw new ExecutionOnlyError("execution_only_text_forbidden", "纯执行不会调用文字模型", "author_prompt");
        let detail;
        try {
            detail = await engine.workflows.get(name);
        } catch {
            return err(404, "工作流不存在");
        }
        const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
        if (!prompt.trim()) return err(400, "需要 prompt");
        const configured = workflowLlmOf(engine, detail.config);
        const llm = {
            ...configured,
            enabled: true,
            ...(typeof payload.model === "string" && payload.model ? { model: payload.model } : {}),
            timeoutMs: Math.max(configured.timeoutMs ?? 12_000, 5_000),
        };
        const compiled = await compilePrompt(engine, {
            config: detail.config,
            llm,
            prompt,
            provided: payload.params && typeof payload.params === "object" ? payload.params as Record<string, unknown> : {},
            noCache: true,
            workflow: name,
        });
        return {
            status: 200,
            body: {
                compiled,
                // 试跑是给人看的：字段 id 对执行链路是必要的，但展示时用字段显示名更容易核对。
                paramsByDisplayName: Object.fromEntries(
                    Object.entries(compiled.params).map(([key, value]) => [
                        detail.config.fields.find((field) => field.id === key || field.name === key || field.input === key)?.name ||
                        detail.config.fields.find((field) => field.id === key)?.input || key,
                        value,
                    ]),
                ),
            },
        };
    }

    if (llmMatch[2] === "/fields" && method === "POST") {
        const payload = await body();
        if(executionOnlyRequested(payload.executionOnly)) throw new ExecutionOnlyError("execution_only_text_forbidden", "纯执行不会调用文字模型", "author_prompt");
        let detail;
        try {
            detail = await engine.workflows.get(name);
        } catch {
            return err(404, "工作流不存在");
        }
        const configured = workflowLlmOf(engine, detail.config);
        const llm = {
            ...configured,
            enabled: true,
            ...(typeof payload.model === "string" && payload.model ? { model: payload.model } : {}),
            // 字段分析是一次性操作，不在生成热路径上：大工作流的节点清单更长，给到 30s
            timeoutMs: Math.max(configured.timeoutMs ?? 12_000, 30_000),
        };
        const result = await analyzeWorkflowFields(engine, {
            config: detail.config,
            workflow: detail.workflow as Record<string, unknown>,
            llm,
            maxFields: typeof payload.maxFields === "number" ? payload.maxFields : undefined,
            existing: detail.config.fields ?? [],
        });
        if (payload.apply !== true) return { status: 200, body: { ...result, applied: false } };

        const existing = detail.config.fields ?? [];
        const taken = new Set(existing.map((field) => `${field.node}.${field.input}`));
        const additions = result.fields.filter((field) => !taken.has(`${field.node}.${field.input}`));
        const fields = [...existing, ...additions.map(({ reason: _reason, ...field }) => field)];
        const saved = await engine.workflows.saveConfig(name, { ...detail.config, fields });
        return { status: 200, body: { ...result, applied: true, added: additions.length, fieldCount: saved.config.fields.length } };
    }

    return null;
}

export async function handleControlApi(engine: Engine, method: string, path: string, url: URL, body: ControlBody, prepareComfy?: (notify?: ProvisionNotify) => Promise<string>, allowManagedExit=false): Promise<ApiResult | null> {
    if (path === "/api/runs" || path.startsWith("/api/runs/")) return handleRunApi(engine, method, path, url, body, workflowFieldsOf);
    for (const handler of [handleDebug, handleTextChannels, handleLlm, handleSettings, handleStyleRecipes, handleInstances, handleComfyImport, handleStats, handleOutputGallery, handleLogs, handleRunningHub, handleModels]) {
        const result = await handler(engine, method, path, url, body);
        if (result) return result;
    }
    return handleWorkflowApi(engine, method, path, url, body, prepareComfy, allowManagedExit);
}
