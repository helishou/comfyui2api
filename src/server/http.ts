import { CanvasBatchAdmission } from "./canvas-batch-admission.js";
import { canvasBatchJournal, CanvasBatchError } from "./canvas-batch-journal.js";
import { cleanText } from "../runtime/generation-settings.js";
import { registerProvision } from "../runtime/provision-admission.js";
import { workflowMediaBlocker, collectMedia, bindComfy, routeMediaCheck, normalizeMirroredVideoFields, eligibleRoutes, type RouteMediaCheck } from "./route-inputs.js";
import { omniReferenceBudget } from "./omni-reference-budget.js";
import { emptyMedia, sceneCount, type InputMedia } from "../runtime/input-media.js";
import { mapVideoWorkflow, nativeVideoSize } from "./h3-video-size.js";
import { requestedResolution } from "../workflows/recorded-resolution.js";
import { continuationValues, ContinuationRequestError } from "./video-continuation-contract.js";
import { applyTelaVideoContinuation, parseTelaVideoContinuation, TelaVideoContinuationError, type TelaVideoContinuationSummary } from "../runtime/tela-video-continuation.js";
import { videoSubmissions } from "./video-submissions.js";
import { imageBatches, imageRequestFingerprint, imageIdempotencyKey, explicitImageIdentity, ImageKeyConflict, imagePlans, imagePlanDigest, singleFlight, LegacyImageBatchUnknown, type ImageBatch } from "./image-batches.js";
export { imageRequestFingerprint, imageIdempotencyKey } from "./image-batches.js";
import { videoFailureCode } from "../comfyui/required-node.js";
import { hasCompletedArchiveEvidence } from "../storage/runs.js";
import crypto from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeTask, WorkflowConfig, WorkflowField, ProvisionNotify } from "../contracts.js";
import { effectiveComfyOfflineGraceMs, effectiveComfyOfflinePollMs } from "../comfyui/offline-recovery.js";
import { effectiveProgressStallMs } from "../comfyui/progress-watchdog.js";
import { retentionOf } from "../storage/retention.js";
import { effectiveStatsMaxScan } from "./log-stats.js";
import type { WorkflowDetail } from "../workflows/store.js";
import type { Engine } from "./engine.js";
import { TELA_H3_MODEL, TELA_MAGI_MODEL, TELA_TASK_KIND, telaInput, telaPreviewEnabled, type TelaFamily } from "../runtime/tela-h3.js";
import { applyTelaLlm } from "./tela-llm.js";
import { telaLoraOptions } from "../workflows/tela-loras.js";
import { isTelaPresetId, isTelaTargetId, listTelaPresets, telaTargetFamily, withTelaPresetDefaults, type TelaPreset } from "../workflows/tela-preset.js";
import { absoluteMediaUrl, fieldValuesFor, fieldValuesForDetailed, standardAliasMap, type ParamReport, type UploadedMedia } from "./openai-mapping.js";
import { roleCoverage } from "../workflows/standard-fields.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { workflowMediaInputs } from "../workflows/media-input-capability.js";
import { workflowLaunchModel } from "./model-launch-plan.js";
import { localEngineApi, LaunchError } from "./local-engines.js";
import { handleControlApi } from "./control-api.js";
import { videoPoster } from "./media-poster.js";
import { serveArchivedMedia } from "./media-response.js";
import { readWorkflowLivePreview } from "../workflows/live-preview.js";
import { isMocked, mockDelay, mockImageSize, mockMediaFile, mockVideoSpec, recordMock } from "./debug-mode.js";
import { applyReasoningEffort, channelById, forwardChat, resolveTextModel, textModelsExposed } from "./text-channels.js";
import { compilePrompt, resolveMaxInputChars, routeOmniModel, workflowLlmOf, type RouteConfidence } from "./llm.js";
import { isMagi2Format } from "./magi2-prompts.js";
import { buildModelViews, listModelEntries, publicModel, readRegistry, resolveModel, scenarioFromReferenceCount, ROUTE_UNSUPPORTED } from "../models/registry.js";
import { readExecutionRoute, type ExecutionRoute } from "../runtime/execution-route.js";
import { publicCatalogExtras, publicTelaMagiModel, publicTelaModel, telaCatalogItem } from "../models/catalog-extras.js";
import { bindStyleRecipeStore } from "../models/style-recipe.js";
import { fixedLocalPromptQueue, telaWorkflowRevision, videoWorkflowRevision } from "./video-workflow-revision.js";
import { CONSOLE_HTML } from "./console.js";
import { ExecutionOnlyError, executionOnlyRequested, assertNoClientExecutionMetadata, qualifyExecutionOnlyWorkflow, strictWorkflowValues, strictTelaEvidence, readExecutionOnlyEvidence } from "../workflows/execution-only.js";

/** 前端构建产物：`npm run build:web` 生成 `<包>/dist/web`，serve 直接托管。 */
const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../web");

/** 进程启动时刻：早于磁盘上 dist 的 mtime 就说明跑的是旧构建（前端新、服务端旧会白屏）。 */
const STARTED_AT = Date.now();

/**
 * 「旧构建」判定的基准时间。
 *
 * 默认是进程启动时刻；但开发启动器会在起服务前自己构建一次（tsc + vite），
 * 构建收尾与进程启动常常只差几秒，于是刚构建完就自我提示「服务端在跑旧构建」。
 * 启动器可以把构建完成的时间点通过 COMFYUI2API_DIST_BASELINE 传进来，
 * 之后人工再改代码重建仍然会照常告警。
 */
const DIST_BASELINE = (() => {
    const raw = Number(process.env.COMFYUI2API_DIST_BASELINE);
    return Number.isFinite(raw) && raw > 0 ? Math.max(STARTED_AT, raw) : STARTED_AT;
})();

/** dist 目录里最新的构建产物时间（server 代码 + 前端入口）。 */
function distStamp(): number {
    const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    let newest = 0;
    const touch = (file: string) => {
        try {
            newest = Math.max(newest, fs.statSync(file).mtimeMs);
        } catch {
            /* 没那个文件就不参与比较 */
        }
    };
    touch(path.join(distDir, "server", "http.js"));
    touch(path.join(WEB_DIR, "index.html"));
    for (const name of ["cli", "models", "workflows", "storage", "runtime", "comfyui"]) touch(path.join(distDir, name));
    return newest;
}
const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".map": "application/json; charset=utf-8",
};

/**
 * 托管前端：命中真实文件就发文件，其余路径回落 index.html（前端路由）。
 * 返回 false 表示没有构建产物，交给内置的单文件控制台兜底。
 */
function serveWeb(res: http.ServerResponse, pathname: string): boolean {
    const indexFile = path.join(WEB_DIR, "index.html");
    if (!fs.existsSync(indexFile)) return false;
    const wanted = pathname === "/" ? "/index.html" : pathname;
    const resolved = path.resolve(WEB_DIR, `.${wanted}`);
    const inside = resolved.startsWith(WEB_DIR);
    const file = inside && fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : indexFile;
    const body = fs.readFileSync(file);
    res.writeHead(200, {
        "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
        "content-length": String(body.length),
        "cache-control": file === indexFile ? "no-cache" : "public, max-age=31536000, immutable",
    });
    res.end(body);
    return true;
}

export type EngineServerOptions = {
    /** 非空时要求 `Authorization: Bearer <token>`（/health 除外）。 */
    token?: string;
    /** Allow the built-in, directly loopback-bound CLI to control its own engines without a token. */
    allowLocalEngineControl?: boolean;
    host?: string;
    port?: number;
    /** 同步接口等待执行完成的上限；超时返回 504 + task_id，任务继续跑。 */
    syncTimeoutMs?: number;
    /** 幂等窗口（毫秒）：同工作流同参数的请求在这段时间内重投会接回原任务；默认 10 分钟。 */
    imageIdempotencyWindowMs?: number;
};

class HttpError extends Error {
    constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
        super(message);
    }
}

const telaRoles = [
    ["prompt", "提示词"], ["negative_prompt", "负面提示词"], ["size", "尺寸"],
    ["seconds", "时长"], ["frames", "帧数"], ["steps", "步数"], ["cfg", "提示词引导强度"], ["seed", "种子"], ["audio", "音频模式"], ["sampler", "采样器"], ["knots", "Sigma 序列"], ["ref_image_size", "参考图尺寸模式"],
] as const;
const telaMagiRoles = [...telaRoles, ["fps", "帧率"] as const];
function telaPresetFamilyOf(preset?: TelaPreset): TelaFamily {
    return preset && (preset.family === "magi2" || preset.id.startsWith("tela-magi2-preset-")) ? "magi2" : "h3";
}
function telaModelDetail(preset?: TelaPreset, familyHint?: TelaFamily) {
    const family: TelaFamily = preset ? telaPresetFamilyOf(preset) : familyHint === "magi2" ? "magi2" : "h3";
    const roles = family === "magi2" ? telaMagiRoles : telaRoles;
    const base = preset ? telaCatalogItem(preset) : family === "magi2" ? publicTelaMagiModel : publicTelaModel;
    return {
        ...base, workflow_revision: null,
        ...(family === "magi2" ? { family } : {}),
        // 宽高是 Tela 的可验证数值参数：H3 要求 32 的倍数，MAGI-2 按 16 对齐（608x352 为默认 352p）。
        fields: [
            { id: "width", name: "宽度", type: "slider", role: "width", input: "width", min: family === "magi2" ? 64 : 32, max: 4096, step: family === "magi2" ? 16 : 32, default: family === "magi2" ? 608 : 1280 },
            { id: "height", name: "高度", type: "slider", role: "height", input: "height", min: family === "magi2" ? 64 : 32, max: 4096, step: family === "magi2" ? 16 : 32, default: family === "magi2" ? 352 : 704 },
            { id: "preview", name: "生成中预览", type: "dropdown", input: "preview", options: ["", "off", "on", "auto", "linear", "vae", ...(typeof preset?.defaults.preview === "string" && preset.defaults.preview.includes(":") ? [preset.defaults.preview] : [])], default: "" },
        ],
        media_inputs: { images: ["images"], videos: ["videos"], audios: ["audios"] },
        standard_params: {
            supported: roles.map(([role]) => role), missing: [],
            roles: roles.map(([role, label]) => ({ role, label, openai_param: role, bound: true })),
        },
        ...(preset ? { required_frame_inputs: preset.frameSlots, source_workflow: preset.sourceWorkflow, defaults: preset.defaults, checkpoint: preset.checkpoint, source_checkpoints: preset.sourceCheckpoints, loras: preset.loras, requires_reconversion: preset.loras === undefined } : {}),
    };
}

type NamedUpload = UploadedMedia & { sourceField?: string };

const MAX_BODY = 256 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY) { reject(new HttpError(413, "请求体过大")); req.destroy(); return; }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

type MultipartPart = { name: string; filename?: string; mimeType: string; data: Buffer };

/** 极简 multipart/form-data 解析：OpenAI SDK 的 edits 走这个格式。 */
export function parseMultipart(body: Buffer, contentType: string): MultipartPart[] {
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!match) throw new HttpError(400, "multipart 缺少 boundary");
    const boundary = Buffer.from(`--${(match[1] ?? match[2]).trim()}`);
    const parts: MultipartPart[] = [];
    let cursor = body.indexOf(boundary);
    while (cursor >= 0) {
        const start = cursor + boundary.length;
        if (body.subarray(start, start + 2).toString() === "--") break;
        const next = body.indexOf(boundary, start);
        if (next < 0) break;
        const chunk = body.subarray(start + 2, next - 2); // 去掉前导 \r\n 与本段结尾 \r\n
        const headerEnd = chunk.indexOf("\r\n\r\n");
        if (headerEnd >= 0) {
            const headerText = chunk.subarray(0, headerEnd).toString("utf8");
            const data = chunk.subarray(headerEnd + 4);
            const disposition = /name="([^"]*)"/i.exec(headerText)?.[1] ?? "";
            const filename = /filename="([^"]*)"/i.exec(headerText)?.[1];
            const mimeType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() || "application/octet-stream";
            parts.push({ name: disposition, filename, mimeType, data });
        }
        cursor = next;
    }
    return parts;
}

function mediaKindOf(name: string, mimeType: string, filename?: string): UploadedMedia["field"] | null {
    const probe = `${name} ${filename ?? ""} ${mimeType}`.toLowerCase();
    if (/image|\.png|\.jpe?g|\.webp/.test(probe)) return "images";
    if (/audio|\.mp3|\.wav|\.flac|\.ogg/.test(probe)) return "audios";
    if (/video|\.mp4|\.webm|\.mov/.test(probe)) return "videos";
    return null;
}

async function parseRequest(req: http.IncomingMessage): Promise<{ json: Record<string, unknown>; uploads: NamedUpload[]; parts?: MultipartPart[] }> {
    const body = await readBody(req);
    const contentType = String(req.headers["content-type"] ?? "");
    if (contentType.includes("multipart/form-data")) {
        const parts = parseMultipart(body, contentType);
        const json: Record<string, unknown> = {};
        const uploads: NamedUpload[] = [];
        for (const part of parts) {
            if (part.filename) {
                const kind = ["first_frame", "last_frame"].includes(part.name) ? "images" : mediaKindOf(part.name, part.mimeType, part.filename);
                if (kind) uploads.push({ field: kind, sourceField: part.name, name: part.filename, mimeType: part.mimeType, data: part.data });
                continue;
            }
            const text = part.data.toString("utf8");
            if(part.name==="executionOnly" && Object.hasOwn(json,"executionOnly") && json.executionOnly!==text)
                throw new ExecutionOnlyError("execution_only_invalid_flag","multipart 中 executionOnly 重复且冲突","correct_request",{},400);
            if (part.name === "fields" || part.name === "params") {
                try { json[part.name] = JSON.parse(text); } catch { json[part.name] = text; }
            } else json[part.name] = text;
        }
        // multipart 的文本部分全是字符串：布尔/数字要按 JSON 的语义归一，
        // 否则 `-F dry_run=true` 会走成真跑图（严格等于 true 判断不到）。
        for (const key of ["dry_run", "stream", "keep_prompt", "executionOnly"]) {
            if (json[key] === "true") json[key] = true;
            else if (json[key] === "false") json[key] = false;
        }
        for (const key of ["n", "seed", "steps", "cfg", "guidance", "fps", "frames", "seconds", "speed", "max_tokens", "temperature", "top_p"]) {
            const raw = json[key];
            if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) json[key] = Number(raw);
        }
        return { json, uploads, parts };
    }
    if (!body.length) return { json: {}, uploads: [] };
    try {
        const parsed = JSON.parse(body.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        return { json: parsed as Record<string, unknown>, uploads: [] };
    } catch {
        throw new HttpError(400, "请求体必须是 JSON 对象或 multipart/form-data");
    }
}

/**
 * 文件名不能原样进 header：非 ASCII（中文/全角）会让 Node 抛
 * ERR_INVALID_CHAR 并返回 500。降级成 ASCII 兜底 + RFC 5987 的 filename*，
 * 浏览器仍能拿到正确的中文名。
 */
function contentDispositionOf(filename: string | null | undefined, fallback = "download.bin") {
    const raw = String(filename || fallback);
    const stripped = raw.split("\r").join("_").split("\n").join("_").split('"').join("_").split("\\").join("_");
    let ascii = "";
    for (const ch of stripped) {
        const code = ch.codePointAt(0) ?? 0;
        ascii += code >= 0x20 && code <= 0x7e ? ch : "_";
    }
    return `attachment; filename="${ascii || fallback}"; filename*=UTF-8''${encodeURIComponent(stripped)}`;
}

function bindRequestedMedia(json:Record<string,unknown>,detail:WorkflowDetail,entries:Awaited<ReturnType<typeof collectMedia>>["entries"]){
    try{return bindComfy(json,detail,entries);}
    catch(error){throw new HttpError(422,error instanceof Error?error.message:String(error),{code:"media_inputs_unsupported"});}
}
async function assertStrictMedia(engine:Engine,detail:WorkflowDetail,media:InputMedia,check:RouteMediaCheck) {
    qualifyExecutionOnlyWorkflow(detail.workflow,detail.config);
    const reason=workflowMediaBlocker(detail,media,check);
    if(reason) throw new ExecutionOnlyError("execution_only_media_unsupported",
        "所选工作流不能完整接收本次素材","provide_image",{excluded:[{workflow:detail.name,reason}]},422);
}
async function requestInputs(engine:Engine,json:Record<string,unknown>,uploads:NamedUpload[],parts?:MultipartPart[]){
    try{return await collectMedia(engine,json,uploads,parts);}
    catch(err){throw new HttpError(400,err instanceof Error?err.message:String(err),{code:"invalid_input_media"});}
}
function baseUrlOf(req: http.IncomingMessage) {
    const host = req.headers.host || "127.0.0.1";
    const proto = (req.headers["x-forwarded-proto"] as string) || "http";
    return `${proto}://${host}`;
}

/**
 * 模型 → 工作流。迁移后模型层是多对多（多个模型共用一个工作流、一个模型按场景分派），
 * 所以这里先按"模型名/别名 + 参考图数量"解析出工作流，再取实体。
 * 解析不到模型时，退一步按工作流名直调（兼容只传文件名的老调用方）。
 */
async function resolveWorkflow(engine: Engine, model: unknown, media: InputMedia = emptyMedia(), prompt = "", pinned = false, discovery = false, mediaCheck?: RouteMediaCheck, executionOnly = false): Promise<{
    detail: WorkflowDetail;
    params: Record<string, unknown>;
    routeModel?: { id: string; name: string; scenario: "text" | "single" | "multi" };
    omni?: {
        workflow: string; matchedTriggers: string[]; reason: string; ms: number; model: string; error?: string;
        /** 参与本次匹配的候选数（已按参考图张数过滤） */
        candidates?: number;
        /** 其中没有触发词、注定命不中的候选数：非 0 时提示用户去补触发词，而不是以为「提示词写得不对」 */
        untrigged?: number;
        /** 因为参考图张数不够被排除的候选数 */
        excludedByImages?: number;
        /** 字面命中的强度（命中触发词总字数），越大越具体 */
        score?: number;
        /** 本次选路依据：大模型选流 / 置信度不足回退场景默认 */
        match?: "llm" | "default";
        /** 大模型自报的置信度（仅 high 才允许换掉场景默认工作流） */
        confidence?: RouteConfidence;
    };
}> {
    const raw = String(model ?? "").trim();
    if (!raw) throw new HttpError(400, "缺少 model");
    assertPublicModel(engine, raw);
    const name = raw.includes("::") ? raw.split("::").slice(1).join("::") : raw;

    const count = sceneCount(media);
    const modelRoute = resolveModel(engine, name, count);
    const modelEntry = !modelRoute.ok ? readRegistry(engine.settings).find(m=>m.name===name||m.alias===name) : undefined;
    // Omni doesn't need a default workflow to select an eligible candidate.
    const resolved = modelEntry?.omni?.enabled ? {ok:true as const, model:modelEntry, workflow:"", scenario:scenarioFromReferenceCount(count), params:modelEntry.params?.[scenarioFromReferenceCount(count)]??{}} : modelRoute;
    if (resolved.ok) {
        let workflow = resolved.workflow;
        const omni = resolved.model.omni;
        if (!omni?.enabled && isTelaTargetId(workflow)) {
            throw new HttpError(409, "该场景路由指向 Tela 版，仅支持视频接口", { code: "route_tela_preset" });
        }
        let omniInfo: Awaited<ReturnType<typeof resolveWorkflow>>["omni"];
        if (omni?.enabled) {
            if (executionOnly) {
                // Do not reinterpret the author's prompt or choose the default
                // by guessing what the absent LLM would have done.
                const {enabled, excluded} = await eligibleRoutes(engine, omni.candidates, media, mediaCheck);
                const candidates: string[] = [];
                for (const candidate of enabled) {
                    if (isTelaTargetId(candidate.workflow)) {
                        candidates.push(candidate.workflow); continue;
                    }
                    try {
                        const detail = await engine.workflows.get(candidate.workflow);
                        qualifyExecutionOnlyWorkflow(detail.workflow,detail.config);
                        candidates.push(candidate.workflow);
                    } catch { /* unverified candidates are not offered as fixed paths */ }
                }
                throw new ExecutionOnlyError("execution_only_llm_route_required",
                    "纯执行不能调用文字模型选择工作流；请显式指定固定工作流", "choose_fixed_workflow", {candidates,excluded});
            }
            // A workflow pin may never call a routing LLM, even to discover a mismatch.
            if (pinned) throw new HttpError(409, "动态模型路由无法固定工作流版本", { code: "workflow_revision_unavailable" });
            if (discovery) throw new HttpError(409, "动态模型须根据提交的素材和提示词分析，不能预先固定工作流", {code:"workflow_revision_unavailable"});
            // 场景默认工作流是大模型选路的基线：默认取自 omni.defaultByScenario，留空回落到模型场景路由。
            const requestedScenario = scenarioFromReferenceCount(count);
            const configuredDefault = omni.defaultByScenario?.[requestedScenario] || omni.defaultByScenario?.[resolved.scenario];
            const omniDefaultWorkflow = (configuredDefault && configuredDefault !== ROUTE_UNSUPPORTED ? configuredDefault : undefined)
                ?? (resolved.workflow || undefined);
            const routed = await routeOmniModel(engine,{prompt,scenario:requestedScenario,inputMedia:media,mediaCheck,candidates:omni.candidates,modelRef:omni.model,reasoningEffort:omni.reasoningEffort,routeRule:omni.routeRule,defaultWorkflow:omniDefaultWorkflow});
            if(!routed.workflow) throw new HttpError(422,routed.reason || routed.llm.error || "没有合适的工作流，未提交",{code:"omni_route_unresolved",inputMedia:media,excluded:routed.excluded});
            workflow=routed.workflow;
            omniInfo={workflow,matchedTriggers:routed.matchedTriggers,reason:routed.reason,ms:routed.llm.ms,model:routed.llm.model,match:routed.match??"llm",confidence:routed.confidence};
        }
        const routeModel = { id: resolved.model.id, name: resolved.model.name, scenario: resolved.scenario };
        if (isTelaTargetId(workflow)) {
            if (workflow === TELA_H3_MODEL || workflow === TELA_MAGI_MODEL) return { detail: { name: workflow, workflow: {}, config: { fields: [] } as unknown as WorkflowConfig },
                params: resolved.params, routeModel, ...(omniInfo ? { omni: omniInfo } : {}) };
            const preset = listTelaPresets(engine.settings).find(row => row.id === workflow);
            if (!preset) throw new HttpError(404, `Tela 预设不存在：${workflow}`, { code: "tela_preset_missing" });
            return { detail: { name: workflow, workflow: {}, config: { fields: [] } as unknown as WorkflowConfig },
                params: resolved.params, routeModel, ...(omniInfo ? { omni: omniInfo } : {}) };
        }
        try {
            const detail = await engine.workflows.get(workflow);
            return { detail, params: resolved.params, routeModel, ...(omniInfo ? { omni: omniInfo } : {}) };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/not found/i.test(message)) {
                throw new HttpError(404, `模型「${name}」绑定的工作流不存在：${resolved.workflow}（文件可能被改名或删除，请在引擎里重新绑定或删除该模型）`, { code: "workflow_missing" });
            }
            throw error;
        }
    }
    if (resolved.reason === "unsupported") {
        throw new HttpError(400, `模型「${name}」是图生图模型：这次请求没有带输入素材（${resolved.scenario} 场景），请提供参考图后再提交`, { code: "route_unsupported" });
    }
    // /v1/* 只接受已登记且对外暴露的模型，禁止按工作流文件名直调绕过目录与隐藏状态。
    // 工作流管理/直跑请走控制台 /api/workflows/:name/run，不作为模型名暴露。
    throw new HttpError(404, `模型不存在：${name}`, { code: "model_not_found" });
}

/**
 * 调试模式下只回假图，不该被「工作流没声明图片槽位」挡住：
 * 造型/图生图链路（影策的 /v1/images/edits）在 mock 下也要能走通，
 * 否则假数据永远只能覆盖文生图那一条。关掉 mock 仍按真实槽位严格路由。
 */
async function resolveWorkflowForRequest(engine: Engine, model: unknown, media: InputMedia, prompt = "", mediaCheck?: RouteMediaCheck, executionOnly = false): ReturnType<typeof resolveWorkflow> {
    try {
        return await resolveWorkflow(engine, model, media, prompt, false, false, mediaCheck, executionOnly);
    } catch (error) {
        const code = error instanceof HttpError ? String(error.extra.code ?? "") : "";
        if (executionOnly || !isMocked(engine) || code !== "route_unsupported" || !sceneCount(media)) throw error;
        return resolveWorkflow(engine, model, emptyMedia());
    }
}

/**
 * 模型名 + 参考图张数 → 实际执行目标（ComfyUI 工作流名或 Tela 模型/预设 ID）。
 * 让同一个模型可以按场景在 ComfyUI 版和 Tela 版之间切换，而不用改调用方的 model。
 */
/** /v1/* 只认对外暴露的登记模型；隐藏模型不得以 name/alias/工作流文件名被查到或执行。 */
function assertPublicModel(engine: Engine, raw: string) {
    const name = raw.includes("::") ? raw.split("::").slice(1).join("::") : raw;
    const entry = readRegistry(engine.settings).find(item => item.name === name || item.alias === name);
    if (entry && entry.exposed === false) throw new HttpError(404, `模型不存在：${raw}`, { code: "model_not_found" });
}

function telaTargetFromModelRoute(engine: Engine, model: unknown, referenceCount: number): string | null {
    const raw = String(model ?? "").trim();
    if (!raw) return null;
    if (isTelaTargetId(raw)) return raw;
    assertPublicModel(engine, raw);
    const name = raw.includes("::") ? raw.split("::").slice(1).join("::") : raw;
    const resolved = resolveModel(engine, name, referenceCount);
    if (!resolved.ok) return null;
    const target = resolved.workflow;
    return isTelaTargetId(target) ? target : null;
}

function routeSnapshot(engine: Engine, model: unknown, media: InputMedia, workflowId: string,
    detail?: WorkflowDetail, preset?: TelaPreset, resolved?: Awaited<ReturnType<typeof resolveWorkflow>>,
    directModel?: Awaited<ReturnType<typeof resolveWorkflow>>["routeModel"]): ExecutionRoute {
    const requestedModel = String(model ?? "").trim();
    const registered = resolved?.routeModel ?? directModel;
    const omni = resolved?.omni;
    const requestedScenario = scenarioFromReferenceCount(sceneCount(media));
    const tela = isTelaTargetId(workflowId);
    const driver = tela ? "tela" : detail?.config.runTarget === "cloud" ? "runninghub" : "comfyui";
    const route = readExecutionRoute({ version: 1, requestedModel, modelId: registered?.id, modelName: registered?.name,
        workflowId, workflowTitle: preset?.title || (tela ? (telaTargetFamily(workflowId) === "magi2" ? "Tela · MAGI-2" : "Tela · MiniMax H3") : detail?.config.title),
        sourceWorkflow: preset?.sourceWorkflow, engine: driver,
        nativeModel: tela ? engine.telaForTarget(workflowId)?.effectiveCheckpoint(preset?.checkpoint) : detail?.config.runTarget === "cloud" ? detail.config.runningHubProfileId : undefined,
        requestedScenario, scenario: registered?.scenario ?? requestedScenario, referenceCount: media.images, inputMedia: media,
        match: omni?.match ?? (registered ? "scene" : "direct"),
        ...(omni?.confidence ? { confidence: omni.confidence } : {}),
        matchedTriggers: omni?.matchedTriggers, reason: omni?.reason, resolverModel: omni?.model });
    if (!route) throw new HttpError(400, "无法记录执行工作流身份");
    return route;
}

/** Resolve a dynamic video model once. A scene default is a fallback, not a
 * shortcut around the model's enabled trigger rules. */
async function resolveVideoRoute(engine: Engine, model: string, media: InputMedia, prompt: string, pinned = false, discovery = false, mediaCheck?: RouteMediaCheck, executionOnly = false) {
    const name = model.includes("::") ? model.split("::").slice(1).join("::") : model;
    const count=sceneCount(media);
    const registered = resolveModel(engine, name, count);
    const dynamic = registered.ok ? registered.model.omni?.enabled : executionOnly && readRegistry(engine.settings).some(entry => (entry.name === name || entry.alias === name) && entry.omni?.enabled);
    const directTela = dynamic ? null : telaTargetFromModelRoute(engine, model, count);
    if (directTela) return { telaTarget: directTela, resolved: undefined, directModel: registered.ok
        ? { id: registered.model.id, name: registered.model.name, scenario: registered.scenario } : undefined };
    const resolved = pinned || discovery ? await resolveWorkflow(engine, model, media, prompt, pinned, discovery, mediaCheck, executionOnly)
        : await resolveWorkflowForRequest(engine, model, media, prompt, mediaCheck, executionOnly);
    const id = resolved.detail.name;
    return { telaTarget: isTelaTargetId(id) ? id : null, resolved };
}

/** 模型自带的参数覆盖只作为默认值：请求里显式给的值优先。 */
function mergeModelParams(params: Record<string, unknown>, values: Record<string, unknown>): Record<string, unknown> {
    return { ...params, ...values };
}

/** 参数报告 → 响应里的扩展字段（客户端可用来确认自定义参数到底进没进去）。 */
function paramReportFields(report: ParamReport, values?: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    if (report.used.length) out.params_used = report.used;
    if (report.ignored.length) out.params_ignored = report.ignored;
    if (report.standard_mapped.length) out.standard_mapped = report.standard_mapped;
    if (report.standard_unsupported.length) out.standard_unsupported = report.standard_unsupported;
    // 实验性能力标记：用过动态 LoRA 的请求会回这个字段，客户端/日志据此分辨。
    if (values && values.__loras !== undefined) out.experimental = ["dynamicLoras"];
    return out;
}

/** 引擎任务状态 → OpenAI 视频状态。 */
function openAIvideoStatus(status: string): string {
    switch (status) {
        case "succeeded":
            return "completed";
        case "running":
            return "in_progress";
        case "cancelled":
            return "failed";
        default:
            return status; // queued / failed 一致
    }
}

function videoFileName(filename: string | undefined, mimeType: string | undefined): string {
    if (filename) return filename;
    const ext = mimeType?.includes("webm") ? "webm" : mimeType?.includes("quicktime") ? "mov" : "mp4";
    return `video.${ext}`;
}

/** OpenAI message.content 可能是字符串，也可能是 [{type:"text",text:"…"}] 数组。 */
function contentToText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === "string") return part;
                if (part && typeof part === "object") {
                    const record = part as { text?: unknown; content?: unknown };
                    if (typeof record.text === "string") return record.text;
                    if (typeof record.content === "string") return record.content;
                }
                return "";
            })
            .join(" ");
    }
    return "";
}

function mediaOf(task: RuntimeTask, baseUrl: string) {
    const result = task.result as { media?: Array<{ url?: string; storageKey?: string; mimeType?: string; filename?: string }> } | null;
    const telaFrames = task.executor === "tela" ? Number(task.params?.frames) : NaN;
    const telaFps = task.executor === "tela" ? Number(task.params?.fps) : NaN;
    const durationMs = Number.isInteger(telaFrames) && telaFrames > 0 && telaFrames <= 4096 ? Math.round(telaFrames / (Number.isFinite(telaFps) && telaFps > 0 ? telaFps : 24) * 1000) : undefined;
    return (result?.media ?? []).map((item) => ({
        url: item.url ? absoluteMediaUrl(baseUrl, item.url) : "",
        storage_key: item.storageKey,
        mime_type: item.mimeType,
        filename: item.filename,
        ...(durationMs ? { duration_ms: durationMs } : {}),
    }));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type PreviewFrameLike = { dataUrl: string; mime?: string; step?: number; total?: number };

/** 与控制面 /api/tasks/:id 同一份实时预览：H3 bridge 内存帧优先，其次工作流 KJ 帧。 */
function livePreviewOf(engine: Engine, taskId: string): PreviewFrameLike | null {
    return engine.bridge.getLivePreview(taskId) || readWorkflowLivePreview(taskId) || null;
}

/** dataUrl → 字节，禁止把几 MB 的 base64 直接塞进轮询 JSON。 */
function decodePreviewFrame(frame: PreviewFrameLike): { bytes: Buffer; mime: string } | null {
    const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(frame.dataUrl);
    if (!match) return null;
    const mime = match[1] || frame.mime || "application/octet-stream";
    let bytes: Buffer;
    try {
        bytes = match[2] ? Buffer.from(match[3], "base64") : Buffer.from(decodeURIComponent(match[3]));
    } catch {
        return null;
    }
    if (!bytes.length || bytes.length > 32 * 1024 * 1024) return null;
    return { bytes, mime };
}

/** 轮询只给元数据与 URL，不给 base64（几 MB 的帧会把 1s 轮询撑爆）。 */
function previewRefOf(engine: Engine, task: RuntimeTask, baseUrl: string) {
    const url = `${baseUrl.replace(/\/$/, "")}/v1/videos/${encodeURIComponent(task.id)}/preview`;
    if (task.kind === TELA_TASK_KIND) return engine.telaForTask(task) && telaPreviewEnabled(task)
        ? { preview_url: url, preview: { mime: "image/png", source: "tela", url } } : null;
    const frame = livePreviewOf(engine, task.id);
    if (!frame) return null;
    return {
        preview_url: url,
        preview: {
            mime: frame.mime || /^data:([^;,]*)/.exec(frame.dataUrl)?.[1] || "application/octet-stream",
            ...(frame.step !== undefined ? { step: frame.step } : {}),
            ...(frame.total !== undefined ? { total: frame.total } : {}),
            ...("source" in frame ? { source: frame.source } : {}),
            url,
        },
    };
}

/** 已完成的视频给一张首帧封面（与控制台产物预览同一个 /media/:key/poster）。 */
function posterUrlOf(media: Array<{ storage_key?: string }>, baseUrl: string) {
    const key = String(media[0]?.storage_key ?? "");
    return key ? absoluteMediaUrl(baseUrl, `/media/${encodeURIComponent(key)}/poster`) : null;
}

/**
 * 模型详情：客户端（画布）不再需要自己转换工作流图或推断图片槽位，
 * 直接读这里的能力描述即可——这是「只走协议」的关键一步。
 */
/** 字段没声明默认值时，回落到工作流图里那个输入的字面量（节点实际用的值）。 */
function graphLiteralOf(workflow: Record<string, unknown>, node?: string, input?: string): unknown {
    if (!node || !input) return undefined;
    const target = workflow[node] as { inputs?: Record<string, unknown> } | undefined;
    const value = target?.inputs?.[input];
    return typeof value === "number" || typeof value === "string" || typeof value === "boolean" ? value : undefined;
}

export function modelDetailOf(detail: WorkflowDetail) {
    const raw = detail.workflow as Record<string, unknown>;
    const workflow = Array.isArray(raw.nodes) ? convertComfyWorkflowToApi(raw) : raw;
    const configured = detail.config?.fields ?? [];
    // 没有默认值的字段（例如 std_seed / std_steps / std_cfg）用图里的实际值兜底，
    // 否则客户端面板只能显示空格子，用户不知道这个模型当前是什么参数。
    const allFields = configured.map((field) => {
        if (field.default !== undefined && field.default !== null && field.default !== "") return field;
        const literal = graphLiteralOf(workflow, field.node, field.input);
        return literal === undefined ? field : { ...field, default: literal };
    });
    // 派生字段只是「标准参数 → 工作流输入」的内部注入落点，不是调用方能填的参数：
    // 宽高由 size 算、帧数由 seconds×fps 算，调用方只传 size/seconds 即可。
    // 因此从对外发现面（fields / parameter_spec / standard_aliases）隐藏它，
    // 但 roleCoverage 仍用 allFields 算——这样 size/seconds 等标准参数照样显示 supported。
    const fields = allFields.filter((field) => !(field as WorkflowField).derive);
    const media = workflowMediaInputs(workflow, allFields, detail.config?.outputNodes);
    const videoSize = nativeVideoSize({ ...detail, workflow });
    return {
        ...(videoSize ? { video_size: videoSize } : {}),
        // OpenAI 的 Model 对象必备字段（SDK 会校验）：object / created / owned_by
        object: "model" as const,
        created: 0,
        owned_by: "comfyui2api",
        id: detail.name,
        title: detail.config?.title ?? detail.name,
        fields,
        // 自定义参数的发现面：每个字段怎么寻址（id / 显示名 / 图里的 input / 节点.输入）
        parameter_spec: fields.map((field) => ({
            id: field.id,
            name: field.name ?? field.id,
            type: field.type,
            node: field.node ?? null,
            input: field.input ?? null,
            default: field.default ?? null,
            required: field.required ?? false,
            is_prompt: field.isPrompt ?? false,
            address: {
                field: field.id,
                name: field.name ?? field.id,
                input: field.input ?? null,
                node_input: field.node && field.input ? `${field.node}.${field.input}` : null,
            },
            ...("options" in field && field.options ? { options: field.options } : {}),
            ...("min" in field && field.min !== undefined ? { min: field.min } : {}),
            ...("max" in field && field.max !== undefined ? { max: field.max } : {}),
            ...("step" in field && field.step !== undefined ? { step: field.step } : {}),
        })),
        standard_aliases: standardAliasMap(fields),
        // 标准参数支持矩阵：哪些 OpenAI 参数这个模型能吃、落到哪个字段（给客户端/画布看）。
        // 用 allFields（含 derive 字段）算：派生字段虽对外隐藏，但它绑定/依赖的 standard role
        // （如 size/seconds）仍应显示 supported，否则调用方会以为这些参数不能传。
        standard_params: (() => {
            // 派生字段依赖的标准角色（duration/size/…）虽无直连字段，也要显示为 supported。
            // 注意 derive 表达式里的变量名 `size` 对应 STANDARD_ROLES 的 size_option/aspect_ratio，
            // 这两个角色的 openai_param 都是 size；duration/fps/frames/width/height 同名直接用。
            const deriveRoles = [...new Set(allFields.flatMap((field) => (field as WorkflowField).derive?.from ?? []))];
            const coverageRoles = deriveRoles.flatMap((role) => role === "size" ? ["size_option", "aspect_ratio"] : [role]);
            const coverage = roleCoverage(allFields, coverageRoles);
            return {
                supported: coverage.supported,
                missing: coverage.missing,
                roles: coverage.roles.filter((role) => role.bound || role.openai_param),
            };
        })(),
        output_nodes: detail.config?.outputNodes ?? [],
        run_target: detail.config?.runTarget ?? "local",
        image_input: { counts: media.imageCounts, field_ids: media.images },
        media_inputs: { images: media.images, videos: media.videos, audios: media.audios },
    };
}

/** 提交并把任务跑到终态：超时不取消任务，返回 504 + task_id 让调用方继续轮询。 */
export /**
 * LLM 前置解析（工作流开启后生效）：把用户输入编译成「优化提示词 + 字段值」。
 *
 * 合并顺序：LLM 参数 < 用户显式参数（用户写的更具体，不能被模型改掉）；
 * 提示词只在用户没显式指定提示词字段时才用优化版。失败只是不优化，不影响生成。
 */
async function applyLlmPrefetch(
    engine: Engine,
    detail: WorkflowDetail,
    values: Record<string, unknown>,
    request: Record<string, unknown>,
    inputMedia?: InputMedia,
): Promise<{ values: Record<string, unknown>; report: Record<string, unknown> | null }> {
    if (executionOnlyRequested(request.executionOnly)) {
        return { values: strictWorkflowValues(detail.workflow,detail.config,values,
            request.prompt ?? request.input, request.negative_prompt), report:null };
    }
    const llm = workflowLlmOf(engine, detail.config);
    // mock 的门在路由层，但解析在门之前：这里必须自己短路，否则调试模式仍打真实文字渠道、计费并拖慢返回。
    if (!llm.enabled || isMocked(engine)) return { values, report: null };
    const promptField = (detail.config?.fields ?? []).find((field) => field.isPrompt)
        ?? (detail.config?.fields ?? []).find((field) => field.type === "text");
    const original = typeof request.prompt === "string" ? request.prompt : typeof request.input === "string" ? request.input : "";
    const prompt = isMagi2Format(llm.promptFormat) && promptField && typeof values[promptField.id] === "string"
        ? values[promptField.id] as string : original;
    if (!prompt.trim()) return { values, report: null };

    const compiled = await compilePrompt(engine, {
        config: detail.config,
        llm,
        prompt,
        provided: values,
        workflow: detail.name,
        inputMedia,
    });
    const merged: Record<string, unknown> = { ...compiled.params, ...values };
    // 「优化提示词」是这个功能的全部意义：拿到就替换（request.prompt 就是喂给它的原料，
    // 不能拿它当「用户显式指定」的证据，字段 id 恰好也叫 prompt）。
    // 想保留原文的调用方显式传 keep_prompt: true。
    if (promptField && compiled.prompt && compiled.prompt !== prompt && request.keep_prompt !== true) {
        merged[promptField.id] = compiled.prompt;
    }
    const report: Record<string, unknown> = {
        model: compiled.llm?.model ?? llm.model ?? null,
        ms: compiled.llm?.ms ?? 0,
        cached: compiled.llm?.cached ?? false,
        prompt: compiled.prompt,
        params: compiled.params,
        ...(compiled.notes ? { notes: compiled.notes } : {}),
        ...(compiled.llm?.error ? { error: compiled.llm.error } : {}),
    };
    // 内部随任务带走：执行器会把它写进任务事件与生成日志（提示词原文/结果、参数、耗时）。
    // 下划线前缀保证不会命中任何工作流字段，也不会被注入到 ComfyUI 节点输入。
    merged.__llm = {
        ...report,
        promptBefore: prompt,
        promptAfter: request.keep_prompt === true ? prompt : compiled.prompt,
        parsedParams: compiled.params,
        at: new Date().toISOString(),
    };
    return { values: merged, report };
}

const llmReportOf = (report: Record<string, unknown> | null) => (report ? { llm: report } : {});

async function runAndWait(
    engine: Engine,
    detail: WorkflowDetail,
    values: Record<string, unknown>,
    timeoutMs: number,
    prepareComfy?: (notify?: ProvisionNotify) => Promise<string>,
    clientTaskId?: string,
) {
    const clientId = `comfyui2api-${crypto.randomUUID()}`;
    // clientTaskId 由幂等键给出时，执行器会先查同 id 的任务：已存在就接回它，不再新建。
    const { taskId } = await engine.executor.runBackground(detail.workflow, detail.config, values, clientId, prepareComfy, detail.name, clientTaskId);
    return waitForImageOrAudioTask(engine, taskId, timeoutMs);
}

async function waitForImageOrAudioTask(engine: Engine, taskId: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const task = engine.tasks.getSummary(taskId);
        if (!task) throw new HttpError(500, `任务丢失：${taskId}`);
        if (task.status === "succeeded") return task;
        if (task.status === "failed") throw new HttpError(502, task.error || "执行失败", { task_id: taskId });
        if (task.status === "cancelled") throw new HttpError(499, "任务已取消", { task_id: taskId });
        await sleep(250);
    }
    throw new HttpError(504, "等待执行结果超时；任务仍在运行，可用 task_id 轮询", { task_id: taskId });
}

const isLoopbackAddress = (address: string | undefined) => address === "127.0.0.1" || address === "::1";

function directLocalRequest(req: http.IncomingMessage, server: http.Server) {
    const listener = server.address();
    if (!listener || typeof listener === "string" || !isLoopbackAddress(listener.address)
        || !isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackAddress(req.socket.localAddress)) return false;
    if (Object.keys(req.headers).some(name => name === "forwarded" || name.startsWith("x-forwarded-")
        || name === "x-real-ip" || name === "via")) return false;
    const host = req.headers.host;
    if (!host || !["127.0.0.1", "localhost", "[::1]"].some(name =>
        host === name + ":" + listener.port || (listener.port === 80 && host === name))) return false;
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    return (origin === undefined || origin === "http://" + host) && (site === undefined || site === "same-origin");
}

export function createEngineServer(engine: Engine, options: EngineServerOptions = {}) {
    const localEngines = localEngineApi(engine);
    // 生成请求默认按需启动已配置的本机引擎（ComfyUI 未启动时先拉起再提交，不再悬到执行超时）；
    // 设 COMFYUI2API_LAUNCH_ON_DEMAND=0 关闭。启动授权仍要求 canStart。
    const onDemand = process.env.COMFYUI2API_LAUNCH_ON_DEMAND !== "0";
    const batches = imageBatches(engine.db);
    const plans = imagePlans(engine.db);
    const submissions = videoSubmissions(engine.db);
    const canvasBatches = canvasBatchJournal(engine.db);
    const batchAdmission = new CanvasBatchAdmission(engine.db);
    const joinImages = singleFlight<{ tasks: RuntimeTask[]; model: string; fields: Record<string, unknown> }>();
    const syncTimeoutMs = options.syncTimeoutMs ?? Number(process.env.COMFYUI2API_SYNC_TIMEOUT_MS ?? 600_000);
    // 幂等窗口：同参数的请求在这个时间内重投，接回原任务；超出就当新请求重跑。
    // 不能无限期复用——同参数隔久了再要一张是新的意图，不该拿到旧图。
    const imageIdempotencyWindowMs = options.imageIdempotencyWindowMs ?? 10 * 60_000;
    async function route(req: http.IncomingMessage, res: http.ServerResponse, releases: Array<() => void>) {
        const url = new URL(req.url ?? "/", baseUrlOf(req));
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const method = (req.method ?? "GET").toUpperCase();

        if (path === "/health") {
            const dist_mtime = distStamp();
            return send(res, 200, {
                ok: true,
                service: "comfyui2api",
                comfyui: engine.bridge.getUrl(),
                data_dir: engine.dirs.dataDir,
                started_at: new Date(STARTED_AT).toISOString(),
                dist_mtime: dist_mtime ? new Date(dist_mtime).toISOString() : null,
                // true = 磁盘上的 dist 比本进程新，说明这个进程还在跑旧代码，重启后前后端才对得上
                stale: dist_mtime > DIST_BASELINE + 1000,
                // ComfyUI 掉线观察窗口（runtime_settings > env > 默认，与 bridge 同一入口）
                comfy_offline_grace_ms: effectiveComfyOfflineGraceMs(engine.settings),
                comfy_offline_poll_ms: effectiveComfyOfflinePollMs(engine.settings),
                // 执行无进展超时（引擎侧判卡住的唯一权威，runtime_settings > env > 默认 30 分钟）
                comfy_stall_timeout_ms: effectiveProgressStallMs(engine.settings),
                // 统计页一次最多扫描的生成日志条数（runtime_settings > env > 默认）
                stats_max_scan_logs: effectiveStatsMaxScan(engine.settings),
                // 前置解析一次最多喂给模型的提示词字符数（env > 默认），超出才截断
                llm_max_input_chars: resolveMaxInputChars(process.env.COMFYUI2API_LLM_MAX_INPUT_CHARS),
                // 数据保留期：0 表示不清理（默认），非零表示删除该天数之前的日志/事件
                retention_log_days: retentionOf(engine.settings).logDays,
                retention_event_days: retentionOf(engine.settings).eventDays,
            });
        }

        // 前端页面/静态资源免鉴权（浏览器导航带不了头），页面里再填令牌调 /api、/v1。
        // 有 dist/web 就用它；没构建时退回内置单文件控制台。
        if (method === "GET" && !path.startsWith("/api") && !path.startsWith("/v1") && !path.startsWith("/media") && !path.startsWith("/health")) {
            if (serveWeb(res, path)) return;
            const html = Buffer.from(CONSOLE_HTML, "utf8");
            res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(html.length) });
            return res.end(html);
        }

        if (options.token) {
            const header = String(req.headers.authorization ?? "");
            const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : String(url.searchParams.get("token") ?? "");
            if (token !== options.token) throw new HttpError(401, "鉴权失败");
        }

        if (path === "/api/tasks" && method === "GET" && url.searchParams.get("activity") === "1") {
            // Single synchronous observation, so queued -> running cannot slip between two HTTP probes.
            const busy = localEngines.preparingMedia() || (["running", "queued"] as const).some(status =>
                engine.tasks.listSummaries({ status, limit: 1 }).length > 0);
            res.setHeader("Cache-Control", "no-store");
            return send(res, 200, { object: "engine.activity.v1", busy });
        }
        const pendingClient = new AbortController();
        // Capture at request entry, before reading a possibly slow multipart upload or
        // waiting for the other engine. A manual close cancels old requests, not new ones.
        const initialEpoch = { tela:localEngines.stopEpoch("tela"), comfyui:localEngines.stopEpoch("comfyui") };
        const leaseSignal=(driver:"tela"|"comfyui", target:string) => {
            let u:URL; try { u=new URL(target); } catch { return pendingClient.signal; }
            return u.protocol==="http:" && ["localhost","127.0.0.1"].includes(u.hostname)
                ? AbortSignal.any([pendingClient.signal,initialEpoch[driver]]) : pendingClient.signal;
        };
        const bindAdmissionWait = (id: string) => engine.bindAdmissionWait(id, () =>
            pendingClient.abort(new LaunchError(499, "任务已取消，已释放资源等待，未提交任务。", "local_engine_handoff_cancelled")));
        const disconnected = () => {
            if (!res.writableEnded) pendingClient.abort(new LaunchError(499, "客户端已取消等待，未提交任务。", "local_engine_handoff_cancelled"));
        };
        res.once("close", disconnected);
        releases.push(() => res.off("close", disconnected));
        if (req.destroyed && !req.complete || res.destroyed) disconnected();
        if (method === "POST" && (/^\/v1\/(?:images\/(?:generations|edits)|videos(?:\/(?:pinned|continuation|pinned-continuation))?|audio\/speech)$/.test(path)
            || /^\/api\/workflows\/.+\/run$/.test(path))) {
            const admission = localEngines.beginMediaSubmission();
            releases.push(admission);
            if (req.readableEnded) admission.classified();
            else req.once("end", admission.classified);
        }

        // 控制台上传媒体（运行面板的图/视频/音频选择器）：原始字节 + x-filename
        if (path === "/api/media" && method === "POST") {
            const filename = decodeURIComponent(String(req.headers["x-filename"] ?? "upload.bin"));
            const bytes = await readBody(req);
            if (!bytes.length) throw new HttpError(400, "文件为空");
            const stored = await engine.media.storeStream(Readable.from(bytes), {
                category: "input",
                ...(req.headers["content-type"] ? { mimeType: String(req.headers["content-type"]).split(";")[0] } : {}),
            });
            return send(res, 200, { storageKey: stored.storageKey, url: absoluteMediaUrl(baseUrlOf(req), engine.media.url(stored)), filename, mimeType: stored.mimeType, bytes: stored.bytes });
        }

        // 工作流管理面（人改库）：/api/*
        let cachedBody: Record<string, unknown> | null = null;
        const readJsonBody = async () => {
            if (cachedBody) return cachedBody;
            const raw = await readBody(req);
            if (!raw.length) { cachedBody = {}; return cachedBody; }
            try {
                const parsed = JSON.parse(raw.toString("utf8"));
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
                cachedBody = parsed as Record<string, unknown>;
                return cachedBody;
            } catch {
                throw new HttpError(400, "请求体必须是 JSON 对象");
            }
        };
        // /v1/* 请求里的 styleRecipeId 要按当前 engine 的设置查配方，先绑一次。
        bindStyleRecipeStore(engine.settings);
        const auth = String(req.headers.authorization ?? "");
        const bearer = !!options.token && /^bearer /i.test(auth) && auth.slice(7).trim() === options.token;
        const localAccess = !options.token && options.allowLocalEngineControl === true && directLocalRequest(req, server);
        const consoleRequest = req.headers["x-comfyui2api-local-engine"] === "1";
        const nativeRequest = req.headers.origin === undefined && req.headers["sec-fetch-site"] === undefined;
        // 本机无令牌直连的生成请求同样具备引擎切换控制权；管理面 /api/local-engines
        // 仍由下面的控制台头/令牌校验单独把关。
        // 本机无令牌直连的生成请求同样具备引擎切换控制权；管理面 /api/local-engines
        // 仍由下面的控制台头/令牌校验单独把关。
        // 本机无令牌直连的生成请求同样具备引擎切换控制权；管理面 /api/local-engines
        // 仍由下面的控制台头/令牌校验单独把关。
        const canStart = bearer || localAccess;
        if (path === "/api/local-engines" || path.startsWith("/api/local-engines/")) {
            if (options.token && !bearer) throw new HttpError(401, "启动入口需要控制台令牌");
            if (!options.token && !localAccess) throw new HttpError(403, "请从本机回环地址直连控制台，或由部署者配置控制台令牌", { code: "local_engine_server_token_missing" });
            if (!bearer && method !== "GET" && req.headers["x-comfyui2api-local-engine"] !== "1") {
                throw new HttpError(403, "请从本机控制台操作引擎", { code: "local_engine_control_header_required" });
            }
            const isConsole = /^\/api\/local-engines\/(comfyui|tela)\/(logs|terminal)$/.test(path);
            const localDesktop = isConsole && directLocalRequest(req, server) && consoleRequest;
            if (isConsole) res.setHeader("cache-control", "no-store");
            if (path.endsWith("/terminal") && !localDesktop) throw new HttpError(403, "请在网关所在电脑的回环地址打开本机终端");
            const result = await localEngines(method, path, readJsonBody, { onDemand: onDemand && canStart, generationEnabled: !isMocked(engine), signal: pendingClient.signal, localDesktop, logRevision: url.searchParams.get("revision"), redact: options.token ? [options.token] : [] });
            res.setHeader("Cache-Control", "no-store");
            return send(res, result.status, result.body);
        }
        if (path === "/api/canvas-video-batches" || path.startsWith("/api/canvas-video-batches/")) {
            if (!bearer && (!localAccess || method !== "GET" && (!nativeRequest || !consoleRequest))) throw new HttpError(403, "画布批次日志需要本机或令牌授权");
            res.setHeader("cache-control","no-store");
            try {
                if (path === "/api/canvas-video-batches" && method === "GET") {
                    const result=canvasBatches.list(20,batchAdmission.liveIds());
                    return send(res,200,{...result,admission:batchAdmission.status(),data:result.data.map(b=>({...b,admission:batchAdmission.state(b.id)}))});
                }
                const lease=/^\/api\/canvas-video-batches\/([^/]+)\/(lease|release)$/.exec(path);
                if(lease&&method==="POST"){
                    const id=decodeURIComponent(lease[1]);
                    if(canvasBatches.policy(id)!=="exclusive")throw new HttpError(409,"该批次未登记连续排队策略");
                    if(lease[2]==="lease")batchAdmission.renew(id);else batchAdmission.release(id);
                    return send(res,200,{ok:true,admission:batchAdmission.state(id)});
                }
                if(path==="/api/canvas-video-batches/admission"&&method==="GET")return send(res,200,batchAdmission.status());
                if (path === "/api/canvas-video-batches" && method === "POST") return send(res,200,canvasBatches.register(await readJsonBody()));
                const match=/^\/api\/canvas-video-batches\/([^/]+)(?:\/report)?$/.exec(path);
                if(match&&method==="GET"&&!path.endsWith("/report")) return send(res,200,canvasBatches.details(decodeURIComponent(match[1])));
                if(match&&method==="POST"&&path.endsWith("/report")) return send(res,200,canvasBatches.report(decodeURIComponent(match[1]),await readJsonBody()));
            } catch(error) { if(error instanceof CanvasBatchError) throw new HttpError(error.status,error.message);throw error; }
            throw new HttpError(404,"画布批次日志入口不存在");
        }
        let requestBatch:string|undefined;
        let admissionTurn:Promise<()=>void>|undefined;
        const joinBatchAdmission=(signal:AbortSignal,notify?:ProvisionNotify)=>admissionTurn??=(async()=>{
            const release=await batchAdmission.take(requestBatch,signal,()=>notify?.("engine_handoff_wait",{reason:"canvas_batch_queue"}));
            releases.push(release);return release;
        })();
        // A background API can return its own task ID before the provider has
        // accepted it. Keep the admission turn until the durable provider
        // receipt or terminal state, not until the HTTP response alone.
        const settleAdmission=async(id:string)=>{
            if(!admissionTurn)return;
            const deadline=Date.now()+120_000;
            const receipt=engine.db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND type='submitted' LIMIT 1");
            while(Date.now()<deadline && !pendingClient.signal.aborted){
                let state;
                try{state=engine.tasks.getState(id);if(!state||!["queued","running"].includes(state.status)||receipt.get(id))return;}catch{return;}
                await new Promise<void>(resolve=>setTimeout(resolve,100));
            }
            // The original request is still admitted; do not resubmit it.
            // Release dispatch turn so a vanished provider cannot lock the gateway forever.
        };
        const localTarget=(target:string)=>{try{const u=new URL(target);return ["127.0.0.1","localhost","[::1]"].includes(u.hostname)&&u.protocol==="http:";}catch{return false;}};
        let comfyAdmission: Promise<string> | undefined;
        let admissionFailure: unknown;
        const prepareComfy = (notify?: ProvisionNotify) => comfyAdmission ??= (async () => {
            const target = engine.bridge.getUrl();
            const signal=leaseSignal("comfyui",target); signal.throwIfAborted();
            if(localTarget(target))await joinBatchAdmission(AbortSignal.any([signal,...(notify?.signal?[notify.signal]:[])]),notify);
            releases.push(await localEngines.prepareGeneration("comfyui", target, canStart, onDemand, signal, notify));
            signal.throwIfAborted();

            return target;
        })().catch(error => { admissionFailure = error; throw error; });
        const apiResult = await handleControlApi(engine, method, path, url, readJsonBody, prepareComfy, canStart);
        if (apiResult) {
            if ("body" in apiResult) return send(res, apiResult.status, apiResult.body);
            res.writeHead(apiResult.status, {
                "content-type": apiResult.mimeType,
                "content-length": String(apiResult.raw.length),
                ...(apiResult.filename ? { "content-disposition": contentDispositionOf(apiResult.filename) } : {}),
            });
            return res.end(apiResult.raw);
        }

        if (path === "/v1/models" && method === "GET") {
            // 只列对外暴露的模型（模型层可以在控制台里关掉某一个）
            const models = (await buildModelViews(engine)).filter((model) => model.exposed);
            // model_type 是 NewAPI 风格的目录字段：外部客户端（影策的自定义渠道等）按它自动给
            // 每个模型分配协议（image→openai-image、video→newapi、audio→openai-audio、text→chat-completion），
            // 少一个字段整条渠道就只剩渠道级协议。capability 保持原样，老客户端不受影响。
            const withModelType = (item: Record<string, unknown>) => {
                const capability = String(item.capability ?? "");
                return capability ? { ...item, model_type: capability } : item;
            };
            const presets = listTelaPresets(engine.settings);
            const reserved = new Set(presets.map(preset => preset.id));
            if (engine.tela) reserved.add(TELA_H3_MODEL);
            if (engine.telaMagi) reserved.add(TELA_MAGI_MODEL);
            const data: unknown[] = models.map(model => publicModel(model) as Record<string, unknown>)
                .filter(model => !reserved.has(String(model.id))).map(withModelType);
            // 与控制台 `/api/models` 共用同一份目录来源，避免前端看不到 Tela 预设 / default-text。
            data.push(...publicCatalogExtras(engine).map(withModelType));
            return send(res, 200, { object: "list", data });
        }

        const modelMatch = /^\/v1\/models\/(.+)$/.exec(path);
        if (modelMatch && method === "GET") {
            const id = decodeURIComponent(modelMatch[1]);
            const bareId = id.includes("::") ? id.split("::").slice(1).join("::") : id;
            const registeredEntry = readRegistry(engine.settings).find(item => item.name === bareId || item.alias === bareId);
            const dynamicEntry = registeredEntry?.omni?.enabled ? registeredEntry : undefined;
            const preset = isTelaPresetId(id) ? listTelaPresets(engine.settings).find(row => row.id === id) : undefined;
            // 模型详情只认对外暴露的登记模型、Tela 预设与已暴露文本模型；
            // 不再按工作流文件名回落，隐藏的 ComfyUI H3 也不能借详情/计划接口绕过目录。
            const exposedModel = Boolean(registeredEntry && registeredEntry.exposed !== false);
            const bareTelaId = id === TELA_H3_MODEL || id === TELA_MAGI_MODEL;
            if (!exposedModel && !preset && !(bareTelaId && engine.telaForTarget(id))
                && !(registeredEntry && dynamicEntry) && !(textModelsExposed(engine) && resolveTextModel(engine, id))) {
                throw new HttpError(404, `模型不存在：${id}`, { code: "model_not_found" });
            }
            if (url.searchParams.get("executionOnly") === "1") {
                res.setHeader("cache-control","no-store");
                const rawCount = url.searchParams.get("reference_count") ?? "0";
                const count = Number(rawCount);
                if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(count)) throw new HttpError(400,"reference_count 必须是非负整数");
                const media = emptyMedia(count);
                const selection = await resolveVideoRoute(engine,id,media,"",false,true,undefined,true);
                const {telaTarget,resolved} = selection;
                const workflow = telaTarget ?? resolved!.detail.name;
                const {enabled,excluded} = await eligibleRoutes(engine,[{workflow,enabled:true,triggers:[]}],media);
                if (!enabled.length) throw new ExecutionOnlyError("execution_only_media_unsupported",
                    "所选工作流不支持本次已声明参考图数量或缺少模型配置","choose_fixed_workflow",{excluded},422);
                const execution_only = {allowed:true,textCalls:0,workflow,scope:"route_and_declared_media",textCallScope:"gateway",enginePluginBehavior:"not_audited"};
                if (telaTarget) {
                    const targetPreset = listTelaPresets(engine.settings).find(row=>row.id===telaTarget);
                    const targetFamily = telaTargetFamily(telaTarget);
                    return send(res,200,{...telaModelDetail(targetPreset, targetFamily),
                        workflow_revision:telaWorkflowRevision(targetPreset,engine.telaForTarget(telaTarget)?.serviceUrl(),isMocked(engine)),execution_only});
                }
                qualifyExecutionOnlyWorkflow(resolved!.detail.workflow,resolved!.detail.config);
                const revision=videoWorkflowRevision(resolved!,isMocked(engine),true);
                const queue=fixedLocalPromptQueue(revision,engine.bridge.getUrl(),resolved!.detail.name);
                return send(res,200,{...modelDetailOf(resolved!.detail),workflow_revision:revision,execution_only,...(queue?{fixed_local_prompt_queue:queue}:{})});
            }
            if (preset || bareTelaId && engine.telaForTarget(id)) {
                if (!engine.telaForTarget(id)) throw new HttpError(503, "未配置 Tela 服务", { code: "tela_unavailable" });
                return send(res, 200, telaModelDetail(preset, telaTargetFamily(id)));
            }
            if (url.searchParams.get("omni_reference_budget") === "1") {
                res.setHeader("cache-control", "no-store");
                if (!dynamicEntry) throw new HttpError(404, "没有动态候选容量证据", { code: "omni_reference_budget_unavailable" });
                return send(res, 200, { id: bareId, object: "model", capability: dynamicEntry.capability,
                    routing_mode: "llm", workflow_capability_provisional: true, requested_model: bareId, fields: [],
                    omni_reference_budget: await omniReferenceBudget(engine, dynamicEntry) });
            }
            if (url.searchParams.get("video_workflow_plan") === "1") {
                res.setHeader("cache-control", "no-store");
                const rawCount = url.searchParams.get("reference_count") ?? "0";
                const count = Number(rawCount);
                if (!/^\d+$/.test(rawCount) || !Number.isSafeInteger(count)) throw new HttpError(400, "reference_count 必须是非负整数");
                const { telaTarget, resolved } = await resolveVideoRoute(engine, id, emptyMedia(count), "", false, true);
                if (telaTarget) {
                    if (!engine.telaForTarget(telaTarget)) throw new HttpError(503, "未配置 Tela 服务", { code: "tela_unavailable" });
                    const targetPreset = isTelaPresetId(telaTarget)
                        ? listTelaPresets(engine.settings).find(row => row.id === telaTarget)
                        : undefined;
                    return send(res, 200, telaModelDetail(targetPreset, telaTargetFamily(telaTarget)));
                }
                // No prompt, no LLM, no media processing and no task. Discovery reflects
                // the same reference-count scenario as POST, not a catalog's first workflow.
                return send(res, 200, { ...modelDetailOf(resolved!.detail),
                    workflow_revision: videoWorkflowRevision(resolved!, isMocked(engine)) });
            }
            if (dynamicEntry) return send(res, 200, { id: bareId, object: "model", capability: dynamicEntry.capability,
                routing_mode: "llm", workflow_capability_provisional: true, requested_model: bareId, fields: [] });
            // 与 /v1/models 一致：不对外暴露时文字模型详情也不可达（显式 /v1/chat/completions 仍可用）。
            const textModel = textModelsExposed(engine) ? resolveTextModel(engine, id) : null;
            if (textModel) {
                return send(res, 200, {
                    id,
                    object: "model",
                    created: 0,
                    owned_by: "comfyui2api",
                    title: id,
                    capability: "text",
                    driver: "openai-chat",
                    channel: textModel.channelName,
                    upstream_model: textModel.upstreamModel,
                    reasoning_effort: textModel.reasoningEffort || null,
                    reasoning_off_style: textModel.reasoningOffStyle,
                    chat_endpoint: "/v1/chat/completions",
                    media_inputs: [],
                    routing: {},
                    workflows: [],
                    field_count: 0,
                });
            }
            // 模型详情必须与"带几张参考图"无关：图生图模型在 0 张图的场景里是 __unsupported__，
            // 但那只是路由限制，不是模型不存在。这里直接按模型登记的第一个工作流取详情。
            let detail: Awaited<ReturnType<typeof resolveWorkflow>>["detail"];
            let resolved: Awaited<ReturnType<typeof resolveWorkflow>> | undefined;
            let revision: string | null = null;
            try {
                resolved = await resolveWorkflow(engine, id, emptyMedia(), "", false, true);
                detail = resolved.detail;
                // Only advertise an executable zero-reference plan, never a catalog fallback.
                revision = videoWorkflowRevision(resolved, isMocked(engine));
            } catch (error) {
                const name = id.includes("::") ? id.split("::").slice(1).join("::") : id;
                const entry = readRegistry(engine.settings).find((item) => item.name === name || item.alias === name);
                if (!entry || !entry.workflows.length) throw error;
                // 模型路由指向 Tela 版时 resolveWorkflow 按设计抛「仅支持视频接口」；
                // 此处回落的第一个工作流可能是 Tela 预设 ID 而非 .json 文件，
                // 不能当工作流文件读取（会误报「工作流名称不合法」500）。
                const first = entry.workflows[0];
                if (isTelaTargetId(first)) {
                    if (!engine.telaForTarget(first)) throw new HttpError(503, "未配置 Tela 服务", { code: "tela_unavailable" });
                    const preset = isTelaPresetId(first)
                        ? listTelaPresets(engine.settings).find(row => row.id === first) : undefined;
                    return send(res, 200, telaModelDetail(preset, telaTargetFamily(first)));
                }
                detail = await engine.workflows.get(first);
            }
            // 解析结果可能是 Tela 预设（如全能模型路由到预设）：走 Tela 详情，带宽高字段。
            if (resolved && isTelaTargetId(resolved.detail.name) && engine.telaForTarget(resolved.detail.name)) {
                const name = resolved.detail.name;
                const preset = isTelaPresetId(name) ? listTelaPresets(engine.settings).find(row => row.id === name) : undefined;
                return send(res, 200, telaModelDetail(preset, telaTargetFamily(name)));
            }
            if (revision) res.setHeader("cache-control", "no-store");
            return send(res, 200, { ...modelDetailOf(detail), ...(revision ? { workflow_revision: revision } : {}) });
        }

        if ((path === "/v1/images/generations" || path === "/v1/images/edits") && method === "POST") {
            const { json, uploads, parts } = await parseRequest(req);
            const executionOnly=executionOnlyRequested(json.executionOnly);
            if(executionOnly) assertNoClientExecutionMetadata(json);
            const {media:inputMedia,entries} = await requestInputs(engine,json,uploads,parts);
            const key = req.headers["idempotency-key"];
            if (key !== undefined && (typeof key !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key))) {
                throw new HttpError(400, "Idempotency-Key 需要 1 至 128 位字母、数字或 _ . : -", { code: "invalid_idempotency_key" });
            }
            const imageStrictBody=executionOnly&&parts?{...json,__multipartOrder:parts.map(p=>[p.name,p.filename,p.mimeType,crypto.createHash("sha256").update(p.data).digest("hex")])}:json;
            const imageStrictDigest=executionOnly ? explicitImageIdentity("strict-image",path,imageStrictBody,uploads).signature:undefined;
            const explicit = key ? explicitImageIdentity(key, path, imageStrictBody, uploads) : undefined;

            const prepare = async () => {
                const resolved = await resolveWorkflowForRequest(engine, json.model, inputMedia, String(json.prompt ?? ""), executionOnly ? routeMediaCheck(json,entries,uploads,parts) : undefined, executionOnly);
                const detail = resolved.detail;
                if (executionOnly) await assertStrictMedia(engine,detail,inputMedia,routeMediaCheck(json,entries,uploads,parts));
                const mapped = fieldValuesForDetailed(detail.config, bindRequestedMedia(json,detail,entries), []);
                const prefetch = await applyLlmPrefetch(engine, detail, mergeModelParams(resolved.params, mapped.values), json);
                const values = prefetch.values;
                if(executionOnly) {
                    const evidence=readExecutionOnlyEvidence(values.__executionOnly)!;
                    values.__executionOnly={...evidence,requestSha256:imageStrictDigest};
                }
                // 全能模型的路由信息随任务带走：__ 前缀不会被注入 ComfyUI 节点。
                // 执行器把它写进生成日志的 model / params.omni，否则日志只剩索引后的工作流名。
                if (resolved.omni) {
                    values.__route = {
                        requestedModel: String(json.model ?? ""),
                        omni: resolved.omni,
                    };
                }
                values.__executionRoute = routeSnapshot(engine, json.model, inputMedia, detail.name, detail, undefined, resolved);
                return { detail, mapped, prefetch, values, fields: { ...paramReportFields(mapped.report, mapped.values), ...llmReportOf(prefetch.report) } };
            };
            // dry_run：只回映射结果不跑图。调自定义参数时先这么验，别拿显卡试错。
            if (json.dry_run === true || json.dry_run === "true") {
                const { detail, mapped, prefetch, values } = await prepare();
                return send(res, 200, {
                    object: "params_preview",
                    model: detail.name,
                    workflow: detail.workflow ? detail.name : detail.name,
                    values,
                    ...(executionOnly ? {execution_only:readExecutionOnlyEvidence(values.__executionOnly)}:{}),
                    ...paramReportFields(mapped.report, mapped.values),
                    ...llmReportOf(prefetch.report),
                });
            }
            // 调试模式：不提交 ComfyUI，直接回可用的假图（开关在控制台「调试」页 / PUT /api/debug）
            if (isMocked(engine)) {
                const { detail, mapped, values } = await prepare();
                await mockDelay(engine);
                const imageSize = mockImageSize(json as Record<string, unknown>);
                const wanted = Math.max(1, Math.min(4, Math.floor(Number(json.n ?? 1)) || 1));
                const data: Array<{ url?: string; b64_json?: string; revised_prompt: string | null }> = [];
                let bytes = 0;
                for (let index = 0; index < wanted; index += 1) {
                    const file = await mockMediaFile(engine, "image", `${detail.name}|${typeof json.prompt === "string" ? json.prompt : ""}|${index}`, imageSize);
                    bytes += file.bytes;
                    if (json.response_format === "b64_json") {
                        data.push({ b64_json: (await engine.media.read(file.storageKey)).toString("base64"), revised_prompt: typeof json.prompt === "string" ? json.prompt : null });
                    } else {
                        // 媒体 URL 一律绝对地址：客户端可能在 Node 里直接 fetch 这个地址（相对路径会 TypeError: Failed to parse URL）
                        data.push({ url: absoluteMediaUrl(baseUrlOf(req), engine.media.url(file)), revised_prompt: typeof json.prompt === "string" ? json.prompt : null });
                    }
                }
                const mockTaskId = `mock-${crypto.randomUUID()}`;
                recordMock(engine, { kind: "image", path, model: detail.name, taskId: mockTaskId, bytes, prompt: typeof json.prompt === "string" ? json.prompt : null }, `size=${imageSize.width}x${imageSize.height}`);
                const rawMockSeed = Number(json.seed);
                // mock 不经过执行器：-1 随机哨兵就地解掉，固定 seed 原样回传。
                const mockSeed = Number.isFinite(rawMockSeed) && rawMockSeed >= 0
                    ? Math.floor(rawMockSeed)
                    : Math.floor(Math.random() * 1125899906842624);
                return send(res, 200, {
                    created: Math.floor(Date.now() / 1000),
                    data,
                    task_id: mockTaskId,
                    mock: true,
                    ...(executionOnly ? {execution_only:{...readExecutionOnlyEvidence(values.__executionOnly),mock:true}}:{}),
                    seed: mockSeed,
                    ...paramReportFields(mapped.report, mapped.values),
                });
            }
            // OpenAI 的 n = 要几张图：一张图不够就再跑一次（同参数），上限 4 次避免一次请求打满显卡。
            const requested = Number(json.n ?? 1);
            const repeat = Number.isFinite(requested) && requested > 1 ? Math.min(Math.floor(requested), 4) : 1;
            if (Number.isFinite(requested) && requested > 4) {
                throw new HttpError(400, `n 最多 4（这个引擎按次跑图，请求 ${requested} 张会跑 ${requested} 次）`, { code: "n_too_large" });
            }
            let prepared = explicit ? undefined : await prepare();
            const identity = explicit ?? { key: imageIdempotencyKey(imageRequestFingerprint(prepared!.detail.name, prepared!.values, repeat)), signature: "" };
            let batch: ImageBatch;
            try { batch = batches.claim(identity.key, identity.signature, repeat, imageIdempotencyWindowMs); }
            catch (error) {
                if (error instanceof LegacyImageBatchUnknown) throw new HttpError(409, error.message, { code: "legacy_image_batch_unknown", task_id: identity.key });
                if (error instanceof ImageKeyConflict) throw new HttpError(409, error.message, { code: "idempotency_conflict" });
                throw error;
            }

            const run = async () => {
                let plan = explicit ? plans.get(batch.key) : undefined;
                if (explicit && !plan) {
                    prepared = await prepare();
                    plan = plans.bind(batch.key, { name: prepared.detail.name, revision: imagePlanDigest([prepared.detail.workflow, prepared.detail.config]),
                        inputsDigest: imagePlanDigest(prepared.values), executionRoute: readExecutionRoute(prepared.values.__executionRoute) });
                }
                let execution: Pick<Awaited<ReturnType<typeof prepare>>, "detail" | "values"> | undefined = prepared;
                const nextRound = async (id: string) => {
                    if (engine.tasks.getState(id)) {
                        const task = await waitForImageOrAudioTask(engine,id,syncTimeoutMs);
                        const evidence=readExecutionOnlyEvidence(task.params.executionOnly);
                        if(executionOnly && (!evidence || evidence.requestSha256!==imageStrictDigest)) throw new ExecutionOnlyError(
                            "execution_only_receipt_conflict","原图片任务缺少一致的纯执行回执","review_original_task");
                        return task;
                    }
                    if (batch.completed || engine.tasks.getTombstone?.(id))
                        throw new HttpError(410, "原批次的任务记录已不可用，不能安全重发", { code: "image_receipt_unavailable", task_id: id });
                    if (!execution) {
                        // After restart, an incomplete explicit batch may advance only if the retry's
                        // own fields reproduce the pinned inputs, without a second billed LLM call.
                        const detail = await engine.workflows.get(plan!.name).catch(() => null);
                        if (!detail) throw new HttpError(409, "原图片批次的工作流暂不可用，不能继续提交", { code: "image_plan_changed", task_id: batch.ids[0] });
                        const restored = executionOnly ? await prepare() : undefined;
                        if(restored && (restored.detail.name !== plan!.name || imagePlanDigest([restored.detail.workflow,restored.detail.config])!==plan!.revision))
                            throw new HttpError(409,"本次选择的工作流与原图片批次不同，未提交",{code:"image_plan_changed",task_id:batch.ids[0]});
                        const values = restored?.values ?? fieldValuesForDetailed(detail.config, json, uploads).values;
                        if (plan!.executionRoute) values.__executionRoute = plan!.executionRoute;
                        if (imagePlanDigest([detail.workflow, detail.config]) !== plan!.revision || imagePlanDigest(values) !== plan!.inputsDigest)
                            throw new HttpError(409, "无法从本次请求还原原批次的工作流参数，请先核对已完成的轮次", { code: "image_plan_changed", task_id: batch.ids[0] });
                        execution = { detail, values };
                    }
                    return runAndWait(engine, execution.detail, { ...execution.values, __requestedResolution: requestedResolution(json) }, syncTimeoutMs, prepareComfy, id);
                };
                const tasks: RuntimeTask[] = [];
                let produced = 0;
                for (const id of batch.ids) {
                    const task = await nextRound(id);
                    tasks.push(task);
                    produced += mediaOf(task, "").length;
                    if (produced >= repeat) break;
                }
                batches.complete(batch, tasks[0].createdAt);
                return { tasks, model: plan?.name ?? prepared!.detail.name, fields: prepared?.fields ?? { idempotent_replay: true } };
            };
            const { tasks, model: imageModel, fields: imageFields } = explicit ? await joinImages(batch.key, run) : await run();
            const media: ReturnType<typeof mediaOf> = tasks.flatMap((task) => mediaOf(task, baseUrlOf(req)));
            // OpenAI 的 n 是"要几张"：引擎一次执行产出多少就给多少（多出来的截断，不重复跑图）。
            const wanted = Number(json.n ?? media.length);
            const picked = Number.isFinite(wanted) && wanted > 0 ? media.slice(0, wanted) : media;
            const asBase64 = json.response_format === "b64_json";
            const data = [];
            for (const item of picked) {
                if (!asBase64) {
                    data.push({ url: item.url, revised_prompt: typeof json.prompt === "string" ? json.prompt : null });
                    continue;
                }
                const key = String(item.storage_key ?? "");
                const file = key ? engine.media.meta(key) : null;
                const bytes = key && file ? await engine.media.read(key) : null;
                if (!bytes) throw new HttpError(502, "产物不在媒体库，无法返回 b64_json");
                data.push({ b64_json: bytes.toString("base64"), revised_prompt: typeof json.prompt === "string" ? json.prompt : null });
            }
            // seed 回执取第一轮的 task.result（n>1 时再跑的轮次不覆盖）；-1 随机哨兵绝不外泄。
            const primary = tasks[0];
            const resultSeed = (primary.result as { seed?: unknown } | null)?.seed;
            const rawSeed = json.seed === undefined || json.seed === null ? NaN : Number(json.seed);
            const imageSeed = typeof resultSeed === "number" && Number.isFinite(resultSeed)
                ? resultSeed
                : (Number.isFinite(rawSeed) && rawSeed >= 0 ? Math.floor(rawSeed) : undefined);
            console.log(`[gateway] image model=${imageModel} task=${primary.id} n=${picked.length} seed=${imageSeed ?? "-"}`);
            return send(res, 200, {
                created: Math.floor(Date.now() / 1000),
                data,
                task_id: primary.id,
                ...(imageSeed !== undefined ? { seed: imageSeed } : {}),
                ...imageFields,
                ...(executionOnly ? {execution_only:readExecutionOnlyEvidence(primary.params.executionOnly)} : {}),
            });
        }

        if (path === "/v1/canvas-video-stream" && method === "GET") {
            res.setHeader("cache-control", "no-store");
            return send(res, 200, localEngines.canvasVideoStreamStatus());
        }

        const videoSubmission = /^\/v1\/video-submissions\/([a-f0-9-]{36})$/.exec(path);
        if (videoSubmission && method === "GET") {
            res.setHeader("cache-control", "no-store");
            const receipt = submissions.lookup(videoSubmission[1]);
            if (!receipt) throw new HttpError(404, "没有可核实的视频请求回执", { code: "video_submission_not_found" });
            return send(res, 200, receipt);
        }

        if ((path === "/v1/videos" || path === "/v1/videos/pinned" || path === "/v1/videos/continuation" || path === "/v1/videos/pinned-continuation") && method === "POST") {
            const parsed = await parseRequest(req);
            let { json } = parsed;
            const { uploads, parts } = parsed;
            const executionOnly=executionOnlyRequested(json.executionOnly);
            if(executionOnly) assertNoClientExecutionMetadata(json);
            const pinned = path === "/v1/videos/pinned" || path === "/v1/videos/pinned-continuation";
            const continuation = path.endsWith("-continuation") || path === "/v1/videos/continuation";
            if (!continuation && json.continuation !== undefined) throw new HttpError(400, "请使用专用续接提交接口");
            const model = typeof json.model === "string" ? json.model : "";
            const dryRun = json.dry_run === true || json.dry_run === "true";
            const requestId = req.headers["x-canvas-video-request-id"];
            if (requestId !== undefined && (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId))) {
                throw new HttpError(400, "无效的视频请求 ID", { code: "invalid_video_request_id" });
            }
            // Snapshot the consecutive-submission decision for this exact task before it
            // joins the stream, so task detail can show the auto format even on plain videos.
            const canvasVideoStreamEvidence = () => {
                if (!requestId || dryRun) return undefined;
                const stream = localEngines.canvasVideoStreamStatus();
                return { consecutive: stream.continuationMode === "latent", mode: stream.continuationMode, submissions: stream.submissions };
            };
            const streamEvidence = canvasVideoStreamEvidence();
            const noteCanvasSubmission = (telaContinuation = false) => { if (requestId && !dryRun) localEngines.noteCanvasVideoSubmission(requestId, telaContinuation); };
            const expectedRevision = pinned && typeof json.expected_workflow_revision === "string" ? json.expected_workflow_revision : null;
            // Explicit request identity includes the mode and authored input. Strict
            // callers may not borrow an earlier auto-mode receipt under the same ID.
            const strictRequestDigest = executionOnly ? explicitImageIdentity("strict-video",path,parts?{...json,__multipartOrder:parts.map(p=>[p.name,p.filename,p.mimeType,crypto.createHash("sha256").update(p.data).digest("hex")])}:json,uploads).signature : undefined;
            const batchId = req.headers["x-canvas-batch-id"], batchSegment = req.headers["x-canvas-batch-segment"];
            const queuePin=req.headers["x-canvas-fixed-local-queue"];
            if(queuePin!==undefined&&(typeof queuePin!=="string"||!/^v1:[a-f0-9]{64}$/.test(queuePin)||!pinned||!executionOnly||typeof requestId!=="string"||typeof batchId!=="string"))
                throw new HttpError(400,"固定本机队列预提交需要明确批次及纯执行版本");
            if (batchId !== undefined || batchSegment !== undefined) {
                if (!bearer && (!localAccess || !nativeRequest || !consoleRequest)) throw new HttpError(403,"画布批次归属需要本机或令牌授权");
                if (dryRun || typeof requestId !== "string" || typeof batchId !== "string" || typeof batchSegment !== "string") throw new HttpError(400,"无效的画布批次请求归属");
                try { canvasBatches.bind(batchId,batchSegment,requestId); if(canvasBatches.policy(batchId)==="exclusive")requestBatch=batchId; }
                catch(error) { if(error instanceof CanvasBatchError) throw new HttpError(error.status,error.message);throw error; }
            }
            const reservation = !dryRun && requestId ? submissions.reserve(requestId, model, expectedRevision, strictRequestDigest) : undefined;
            if (reservation && !reservation.fresh) {
                const prior = submissions.lookup(reservation.row.request_id);
                if ((reservation.row.execution_only_digest ?? undefined)!==strictRequestDigest) throw new ExecutionOnlyError(
                    "execution_only_receipt_conflict", "原视频请求与本次纯执行模式或输入不同，请先核对原任务", "review_original_task");
                if (prior?.outcome === "accepted" && prior.model === model && prior.workflow_revision === expectedRevision) {
                    const original = prior.task_id ? engine.tasks.getSummary(prior.task_id, true) : null;
                    const executionRoute = readExecutionRoute(original?.params.executionRoute);
                    const originalProof=readExecutionOnlyEvidence(original?.params.executionOnly);
                    if(executionOnly && (!originalProof || originalProof.requestSha256!==strictRequestDigest)) throw new ExecutionOnlyError(
                        "execution_only_receipt_conflict","原任务缺少一致的纯执行回执","review_original_task");
                    return send(res, 202, { id: prior.task_id, object: "video", model,
                        ...(executionRoute ? { execution_route: executionRoute } : {}),
                        ...(readExecutionOnlyEvidence(original?.params.executionOnly) ? {execution_only:readExecutionOnlyEvidence(original?.params.executionOnly)} : {}),
                        ...(expectedRevision ? { workflow_revision: expectedRevision } : {}) });
                }
                throw new HttpError(409, "该视频请求 ID 已登记，请查询原提交回执", { code: "video_request_already_registered" });
            }
            let invokingExecutor = false;
            try {
                let {media,entries} = await requestInputs(engine,json,uploads,parts);
                if (!parts) {
                    const normalized = normalizeMirroredVideoFields(json,entries);
                    if (normalized !== json) {
                        json = normalized;
                        ({media,entries} = await requestInputs(engine,json,uploads,parts));
                    }
                }
                const mediaCheck = routeMediaCheck(json, entries, uploads, parts);
                const selection = await resolveVideoRoute(engine, model, media, String(json.prompt ?? ""), pinned, false, mediaCheck, executionOnly);
                const { telaTarget } = selection;
                const preset = telaTarget && isTelaPresetId(telaTarget)
                    ? listTelaPresets(engine.settings).find(row => row.id === telaTarget)
                    : undefined;
                if(queuePin!==undefined&&(telaTarget||queuePin!==fixedLocalPromptQueue(videoWorkflowRevision(selection.resolved!,isMocked(engine),true),engine.bridge.getUrl(),selection.resolved!.detail.name)))
                    throw new HttpError(409,"原固定本机队列已变化，未提交",{code:"fixed_local_queue_changed"});
                if (telaTarget) {
                    let telaContinuation: ReturnType<typeof parseTelaVideoContinuation> | undefined;
                    if (continuation) {
                        try { telaContinuation = parseTelaVideoContinuation(json.continuation); }
                        catch (error) {
                            if (error instanceof TelaVideoContinuationError) throw new HttpError(400, error.message, { code: "invalid_tela_video_continuation" });
                            throw error;
                        }
                    }
                    const tela = engine.telaForTarget(telaTarget);
                    if (!tela) throw new HttpError(503, "未配置 Tela 服务", { code: "tela_unavailable" });
                    const family: TelaFamily = telaTargetFamily(telaTarget) ?? "h3";
                    // Freeze the exact resolved preset before provider admission.
                    const revision = pinned && executionOnly ? telaWorkflowRevision(preset, tela.serviceUrl(), isMocked(engine)) : null;
                    if (pinned && !revision) throw new HttpError(409, "Tela 固定版本要求纯执行、本地服务及完整预设", { code: "workflow_revision_unavailable" });
                    if (telaContinuation && (!pinned || !executionOnly || !preset)) throw new HttpError(409,
                        "Tela 原生视频续接要求已固定版本的本机完整预设与纯执行请求", { code: "workflow_revision_unavailable" });
                    if (pinned && (typeof json.expected_workflow_revision !== "string" || !/^v1:[a-f0-9]{64}$/.test(json.expected_workflow_revision)))
                        throw new HttpError(400, "缺少有效的 expected_workflow_revision", { code: "invalid_workflow_revision" });
                    if (pinned && revision !== json.expected_workflow_revision)
                        throw new HttpError(409, "Tela 预设版本已变化，未提交", { code: "workflow_revision_changed" });
                    if (pinned && (json.styleRecipeId || (json.params as Record<string, unknown> | undefined)?.styleRecipeId))
                        throw new HttpError(409, "当前工作流的外部配置无法固定", { code: "workflow_revision_unavailable" });
                    if (isTelaPresetId(telaTarget) && !preset) throw new HttpError(404, "Tela 预设不存在", { code: "tela_preset_missing" });

                    if (preset && preset.loras === undefined) throw new HttpError(409,
                        "此 Tela 预设没有已验证的 LoRA 栈，请从原工作流重新转换后再生成", { code: "tela_lora_reconversion_required" });
                    // Canvas dynamic routes and generic workflow callers carry model fields
                    // in fields. Once Tela is the verified destination, honor that explicit
                    // preview choice; the top-level native API still takes precedence,
                    // including false and null (inherit service).
                    const nestedFields = json.fields && typeof json.fields === "object" && !Array.isArray(json.fields)
                        ? json.fields as Record<string, unknown> : undefined;
                    const telaBody = json.preview === undefined && nestedFields && Object.hasOwn(nestedFields, "preview")
                        ? { ...json, preview: nestedFields.preview } : json;
                    let input: ReturnType<typeof telaInput>;
                    try { input = telaInput(withTelaPresetDefaults(telaBody, preset?.defaults), uploads, preset?.frameSlots, parts, mediaCheck.tela(preset?.frameSlots), family); }
                    catch (error) { if(error instanceof ExecutionOnlyError) throw error; throw new HttpError(400, error instanceof Error ? error.message : String(error)); }
                    let continuationSummary: TelaVideoContinuationSummary | undefined;
                    if (preset && !preset.checkpoint) throw new HttpError(409,
                        "此 Tela 工作流未绑定视频模型，请从原工作流重新转换并选择模型", { code: "tela_checkpoint_required" });
                    const boundMedia: InputMedia = { images: Array.isArray(input.refs) ? input.refs.length : 0,
                        videos: Array.isArray(input.videos) ? input.videos.length : 0,
                        audios: Array.isArray(input.audios) ? input.audios.length : 0,
                        firstFrame: input["first-frame"] ? 1 : 0, lastFrame: input["last-frame"] ? 1 : 0 };
                    // MAGI-2 前置解析不因 pinned / executionOnly 跳过：固定版本只锁 preset 配置，
                    // 不锁提示词编译；H3 保持原有纯执行原样提示词约束。
                    const prefetch = executionOnly && family !== "magi2"
                        ? { body: telaBody, report: null }
                        : await applyTelaLlm(engine, preset, telaBody, { input });
                    if (prefetch.report) {
                        // 与上方首次构建同参：预解析重写 body 后仍须保留 family（magi2 默认尺寸/报错文案依赖它）。
                        input = telaInput(withTelaPresetDefaults(prefetch.body, preset?.defaults), uploads, preset?.frameSlots, parts, mediaCheck.tela(preset?.frameSlots), family);
                    }
                    if (preset?.loras) input.options = telaLoraOptions(preset.loras);
                    if (telaContinuation) {
                        try {
                            input = applyTelaVideoContinuation(input as Record<string, unknown>, telaContinuation) as typeof input;
                            continuationSummary = (input as Record<string, unknown>).__canvasVideoContinuation as TelaVideoContinuationSummary;
                        } catch (error) {
                            if (error instanceof TelaVideoContinuationError) throw new HttpError(400, error.message, { code: "invalid_tela_video_continuation" });
                            throw error;
                        }
                    }
                    if (executionOnly && (typeof json.prompt!=="string" || (family !== "magi2" && input.prompt!==json.prompt)))
                        throw new ExecutionOnlyError("execution_only_prompt_missing","缺少原样提交的创作提示词","author_prompt",{},422);
                    const strictEvidence = executionOnly
                        ? strictTelaEvidence(family === "magi2" ? String(input.prompt) : json.prompt as string, typeof input["prompt-neg"]==="string" ? input["prompt-neg"]:undefined,strictRequestDigest)
                        : undefined;
                    const { refs, videos, audios } = input;
                    // Tela can map ordinary pictures onto first/last-frame anchors. Record the validated provider payload.
                    const executionRoute = routeSnapshot(engine, model, boundMedia, telaTarget, undefined, preset, selection.resolved, selection.directModel);
                    if (json.dry_run === true || json.dry_run === "true") {
                    return send(res, 200, { object: "params_preview", model, workflow: null, execution_route: executionRoute,
                            ...(revision ? { workflow_revision:revision } : {}),
                            ...(strictEvidence ? {execution_only:strictEvidence} : {}), ...llmReportOf(prefetch.report), values: {
                            size: input.size, seconds: input.seconds, frames: input.frames, ...(input.fps !== undefined ? { fps: input.fps } : {}), seed: input.seed, steps: input.steps, cfg: input.cfg, negative_prompt_present: typeof input["prompt-neg"] === "string", sampler: input.sampler, knots: input.knots, audio: input.audio, preview: input.preview, checkpoint: tela.effectiveCheckpoint(preset?.checkpoint), ...(preset?.loras ? { loras: preset.loras.filter(lora => lora.strength !== 0) } : {}),
                            references: Array.isArray(refs) ? refs.length : 0,
                            ...(Array.isArray(refs) && refs.some(ref => typeof ref === "object" && ref?.size !== undefined) ? { reference_image_sizes: refs.map(ref => typeof ref === "object" ? ref?.size ?? null : null) } : {}),
                            videos: Array.isArray(videos) ? videos.length : 0,
                            audios: Array.isArray(audios) ? audios.length : 0, first_frame: !!input["first-frame"], last_frame: !!input["last-frame"],
                            ...(continuationSummary ? { continuation: continuationSummary } : {}),
                        } });
                    }
                    const target = tela.serviceUrl();
                    // 调试模式：不拉起、不接触 Tela 引擎（零内存/显存占用），直接建任务并用假产物收尾。
                    if (isMocked(engine)) {
                        const mockInput = { prompt: typeof json.prompt === "string" ? (strictEvidence ? cleanText(json.prompt) : json.prompt) : null, mock: true };
                        const mockSpec = mockVideoSpec(input as Record<string, unknown>);
                        const mockInputParams = { ...(input as Record<string, unknown>) };
                        delete mockInputParams.options;
                        delete mockInputParams.__canvasVideoContinuation;
                        const mockParams = { ...(strictEvidence ? { size:input.size, seconds:input.seconds,frames:input.frames,seed:input.seed,checkpoint:tela.effectiveCheckpoint(preset?.checkpoint),refs:boundMedia.images,videos:boundMedia.videos,audios:boundMedia.audios } : mockInputParams), size: `${mockSpec.width}x${mockSpec.height}`, seconds: String(mockSpec.seconds), executionRoute,
                            ...(streamEvidence ? { canvasVideoStream: streamEvidence } : {}),
                            ...(continuationSummary ? { telaVideoContinuation: continuationSummary } : {}),
                            ...(strictEvidence ? {executionOnly:strictEvidence} : {}) };
                        invokingExecutor = true;
                        const mockTask = reservation ? engine.tasks.create(reservation.row.task_id, TELA_TASK_KIND, mockInput, mockParams)
                            : engine.tasks.create(TELA_TASK_KIND, mockInput, mockParams);
                        engine.tasks.update(mockTask.id, { model: telaTarget, executor: "tela" });
                        await mockDelay(engine);
                        const file = await mockMediaFile(engine, "video", `${telaTarget}|${typeof json.prompt === "string" ? json.prompt : ""}`, mockSpec);
                        engine.tasks.update(mockTask.id, {
                            status: "succeeded",
                            progress: 1,
                            result: { media: [{ url: absoluteMediaUrl(baseUrlOf(req), engine.media.url(file)), storageKey: file.storageKey, mimeType: file.mimeType, filename: `mock-video${file.mimeType === "video/mp4" ? ".mp4" : ".png"}`, width: file.width, height: file.height, durationMs: file.durationMs }], mock: true },
                        });
                        recordMock(engine, { kind: "video", path, model: telaTarget, taskId: mockTask.id, bytes: file.bytes, prompt: typeof json.prompt === "string" ? json.prompt : null }, `size=${mockSpec.width}x${mockSpec.height} seconds=${mockSpec.seconds}`);
                        noteCanvasSubmission(Boolean(telaContinuation));
                        return send(res, 200, { id: mockTask.id, object: "video", status: "queued", model, execution_route: executionRoute,
                            ...(strictEvidence ? {execution_only:strictEvidence} : {}),
                            seconds: String(mockSpec.seconds), size: `${mockSpec.width}x${mockSpec.height}`,
                            created_at: Math.floor(Date.now() / 1000), mock: true });
                    }
                    // 与 ComfyUI 一致：进入引擎准备阶段就先落一条可归属的任务行，让等待在日志列表可见；
                    // 纯资源拒绝（未走到启动阶段）仍不产生任务行。
                    const admissionId = reservation?.row.task_id ?? crypto.randomUUID();
                    releases.push(bindAdmissionWait(admissionId));
                    const provision = tela.provisionSink(input, model, preset?.checkpoint, admissionId, requestedResolution(json), executionRoute, strictEvidence, prefetch.report ?? undefined);
                    const notify: ProvisionNotify = provision.notify;
                    const launchCheckpoint = tela.effectiveCheckpoint(preset?.checkpoint);
                    if (launchCheckpoint) notify.launchModel = {checkpoints:[launchCheckpoint]};
                    let task: RuntimeTask;
                    let telaTurn: (() => void) | undefined;
                    try {
                        if (localTarget(target)) await joinBatchAdmission(AbortSignal.any([leaseSignal("tela",target),...(notify.signal?[notify.signal]:[])]),notify);
                        const signal = leaseSignal("tela", target);
                        signal.throwIfAborted();
                        if (canStart) notify?.("engine_handoff_wait", { driver: "tela", reason: "tela_gpu_serial" });
                        // 同一 GPU 上所有 Tela 家族按持久化任务 FIFO 串行，切换参数时不打断在途任务。
                        telaTurn = await localEngines.takeTelaSubmissionTurn(signal, notify);
                        // Both H3 and MAGI-2 share one Tela endpoint (:8765). local-engines
                        // restarts the managed process with the family's launch arguments
                        // when switching families; takeTelaSubmissionTurn already serialized
                        // the queue so no job is running during the switch.
                        releases.push(await localEngines.prepareGeneration("tela", target, canStart, onDemand, signal, notify, family));
                        signal.throwIfAborted();
                        invokingExecutor = true;
                        task = provision.submit();
                    } catch (error) {
                        provision.fail(error);
                        admissionFailure = error;
                        throw error;
                    } finally {
                        telaTurn?.();
                    }
                    if (streamEvidence) engine.tasks.update(task.id, { params: { canvasVideoStream: streamEvidence } });
                    noteCanvasSubmission(Boolean(telaContinuation));
                    send(res, 200, { id: task.id, object: "video", status: "queued", model, execution_route: executionRoute,
                        ...(revision ? { workflow_revision:revision } : {}),
                        ...(strictEvidence ? {execution_only:strictEvidence} : {}),
                        ...llmReportOf(prefetch.report), seconds: task.params.seconds ?? null, size: task.params.size, created_at: Math.floor(Date.parse(task.createdAt) / 1000) });
                    await settleAdmission(task.id);return;
                }
                if (pinned && (typeof json.expected_workflow_revision !== "string" || !/^v1:[a-f0-9]{64}$/.test(json.expected_workflow_revision))) {
                    throw new HttpError(400, "缺少有效的 expected_workflow_revision", { code: "invalid_workflow_revision" });
                }
                const resolved = selection.resolved!;
                // Validate exactly the objects passed to the executor below, before any
                // provider I/O. A race after this point cannot swap the named graph.
                const mock = isMocked(engine);
                const revision = pinned ? videoWorkflowRevision(resolved, mock, executionOnly) : null;
                if ((pinned && !revision) || ((pinned || executionOnly) && (json.styleRecipeId || (json.params as Record<string, unknown> | undefined)?.styleRecipeId))) {
                    throw new HttpError(409, "当前工作流的外部配置无法固定", { code: "workflow_revision_unavailable" });
                }
                if (pinned && revision !== json.expected_workflow_revision) {
                    throw new HttpError(409, "工作流版本已变化，未提交", { code: "workflow_revision_changed" });
                }
                let continuationFields: Record<string, unknown> = {};
                if (continuation) {
                    if (mock && !dryRun) throw new HttpError(400, "模拟模式不能证明真实续接");
                    try { continuationFields = continuationValues(engine, resolved.detail, json.continuation, videoWorkflowRevision(resolved, mock, executionOnly), { consecutive: localEngines.canvasVideoStreamContinuationMode() === "latent" }); }
                    catch (error) { if (error instanceof ContinuationRequestError) throw new HttpError(400, error.message, { code: "invalid_video_continuation" }); throw error; }
                }
                if (executionOnly) await assertStrictMedia(engine,resolved.detail,media,mediaCheck);
                const mapped = mapVideoWorkflow(resolved.detail, bindRequestedMedia(json,resolved.detail,entries), [], resolved.params);
                const detail = mapped.detail;
                const executionRoute = routeSnapshot(engine, model, media, detail.name, detail, undefined, resolved);
                const clientId = `comfyui2api-${crypto.randomUUID()}`;
                const defaults = mergeModelParams(resolved.params, mapped.values);
                const prefetch = executionOnly ? { values: strictWorkflowValues(detail.workflow,detail.config,defaults,json.prompt,json.negative_prompt,strictRequestDigest), report:null }
                    : pinned ? { values: defaults, report: null } : await applyLlmPrefetch(engine, detail, defaults, json, media);
                const strictEvidence = readExecutionOnlyEvidence(prefetch.values.__executionOnly);
                if (json.dry_run === true || json.dry_run === "true") {
                    // 视频/音频模型也要能看到选路结果：否则「到底路由到文戏还是武戏」只能靠真跑一次才知道。
                    const values: Record<string, unknown> = { ...prefetch.values };
                    if (resolved.omni) values.__route = { requestedModel: String(json.model ?? ""), omni: resolved.omni };
                    return send(res, 200, {
                        object: "params_preview", model: detail.name, workflow: detail.name, execution_route: executionRoute, values,
                        ...(strictEvidence ? {execution_only:strictEvidence} : {}),
                        ...(continuation ? { continuation: { requested: true, execution_verified: false } } : {}),
                        ...(revision ? { workflow_revision: revision } : {}),
                        ...paramReportFields(mapped.report, mapped.values), ...llmReportOf(prefetch.report),
                    });
                }
                // 调试模式：仍走完整的引擎准备（含按需拉起与事件链），只跳过真实 GPU 推理、用假产物收尾，
                // 这样 mock 能把「离线→自动拉起→就绪→生成」整条链路测过去。GET /v1/videos/{id} 与 /content 照常可读。
                if (mock) {
                    const mockInput = { prompt: typeof json.prompt === "string" ? (strictEvidence ? cleanText(json.prompt) : json.prompt) : null, mock: true };
                    const effectiveParams = mergeModelParams(resolved.params, mapped.values) as Record<string, unknown>;
                    // 工作流已经把 size/duration 映射成具体宽高与秒数：优先按生效参数出假产物，
                    // 避免原始请求里的比例/档位再被解析一遍得到另一套尺寸。
                    const rawRequest = json as Record<string, unknown>;
                    const specSource: Record<string, unknown> = { ...effectiveParams, ...rawRequest };
                    if (Number(effectiveParams.width) > 0 && Number(effectiveParams.height) > 0) {
                        for (const key of ["size", "ratio", "aspect_ratio", "resolution", "image_size", "imageResolution", "image_resolution"]) delete specSource[key];
                        specSource.width = effectiveParams.width;
                        specSource.height = effectiveParams.height;
                    }
                    const mockSpec = mockVideoSpec(specSource);
                    const mockParams = { ...effectiveParams, size: `${mockSpec.width}x${mockSpec.height}`, seconds: String(mockSpec.seconds), executionRoute, provisionPhase: "waiting",
                        ...(strictEvidence ? {executionOnly:strictEvidence} : {}) };
                    invokingExecutor = true;
                    // 与真实工作流任务同口径记录 kind/model/executor：任务列表的「任务/工作流」读 model，
                    // 「平台」缺 executor 时会退化成 kind，mock 任务不能只剩一个 "video"。
                    const mockTask = reservation ? engine.tasks.create(reservation.row.task_id, "workflow", mockInput, mockParams)
                        : engine.tasks.create("workflow", mockInput, mockParams);
                    engine.tasks.update(mockTask.id, { model: detail.name, executor: "comfyui" });
                    releases.push(bindAdmissionWait(mockTask.id));
                    // 拉起事件写进本任务行，保证「触发自动启动」是任务日志第一条；与真跑 provisionSink 一致。
                    const provisionController = new AbortController();
                    const finishProvision = registerProvision(engine.tasks, mockTask.id, provisionController);
                    const notify: ProvisionNotify = Object.assign((event: string, detail?: Record<string, unknown>) => {
                        try { if (!provisionController.signal.aborted) engine.tasks.addEvent(mockTask.id, event, detail ?? {}); } catch { /* 日志失败不阻断 */ }
                    }, { signal: provisionController.signal });
                    try {
                        notify.launchModel = workflowLaunchModel(detail.workflow, detail.config.fields || [], effectiveParams);
                        await prepareComfy(notify);
                        provisionController.signal.throwIfAborted();
                        pendingClient.signal.throwIfAborted();
                        engine.tasks.update(mockTask.id,{params:{provisionPhase:"admitted"}});
                    } catch (error) {
                        if (engine.tasks.get(mockTask.id)?.status !== "cancelled")
                            engine.tasks.update(mockTask.id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
                        throw error;
                    } finally { finishProvision(); }
                    // 干跑：mock 不能只把链路走通就报成功。按真实提交同一套准备流程（字段默认值、媒体上传、
                    // 参数注入、裁剪、提交前校验）建出最终图，再对照 ComfyUI object_info 核对节点/必填/下拉值。
                    const mockPromptId = `mock-${crypto.randomUUID()}`;
                    const mockStartedAt = Date.now();
                    let mockLog: { id?: string; params?: Record<string, unknown> } = {};
                    engine.tasks.update(mockTask.id, { status: "running" });
                    try {
                        const dryRun = await engine.executor.dryRun(detail.workflow, detail.config, { ...prefetch.values, __executionRoute: executionRoute }, clientId, undefined, detail.name, mockTask);
                        mockLog = { id: dryRun.logId, params: dryRun.logParams };
                        if (engine.tasks.get(mockTask.id)?.status === "cancelled") throw new HttpError(499, "任务已取消");
                        engine.tasks.addEvent(mockTask.id, "mock_dry_run", { nodes: dryRun.nodes, inputs: dryRun.inputs, outputs: dryRun.outputs, mock: true });
                        engine.tasks.addEvent(mockTask.id, "submitted", { promptId: mockPromptId, outputNodes: dryRun.outputs, comfyUrl: engine.bridge.getUrl(), mock: true });
                        engine.tasks.addEvent(mockTask.id, "execution_started", { promptId: mockPromptId, queuedForMs: 0, mock: true });
                        pendingClient.signal.throwIfAborted();
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        if (mockLog.id) {
                            try { engine.persistence.updateGenerationLog(mockLog.id, { status: "failed", error: message, finishedAt: new Date().toISOString(), durationMs: Date.now() - mockStartedAt, params: { ...(mockLog.params ?? {}), timing: { llmMs: 0, generationMs: Date.now() - mockStartedAt, totalMs: Date.now() - mockStartedAt, finishedAt: new Date().toISOString() } } }); }
                            catch { /* 日志失败不掩盖原始错误 */ }
                        }
                        engine.tasks.addEvent(mockTask.id, "error", { error: message, mock: true });
                        if (engine.tasks.get(mockTask.id)?.status !== "cancelled") engine.tasks.update(mockTask.id, { status: "failed", error: message });
                        throw error;
                    }
                    await mockDelay(engine);
                    if (engine.tasks.get(mockTask.id)?.status === "cancelled") throw new HttpError(499, "任务已取消");
                    const file = await mockMediaFile(engine, "video", `${detail.name}|${typeof json.prompt === "string" ? json.prompt : ""}`, mockSpec);
                    const mockMediaUrl = absoluteMediaUrl(baseUrlOf(req), engine.media.url(file));
                    const mockFilename = `mock-video${file.mimeType === "video/mp4" ? ".mp4" : ".png"}`;
                    if (engine.tasks.get(mockTask.id)?.status === "cancelled") throw new HttpError(499, "任务已取消");
                    engine.tasks.update(mockTask.id, {
                        status: "succeeded",
                        progress: 1,
                        result: { media: [{ url: mockMediaUrl, storageKey: file.storageKey, mimeType: file.mimeType, filename: mockFilename, width: file.width, height: file.height, durationMs: file.durationMs }], mock: true },
                    });
                    if (mockLog.id) {
                        const finishedAt = new Date().toISOString(), durationMs = Date.now() - mockStartedAt;
                        try {
                            engine.persistence.updateGenerationLog(mockLog.id, {
                                status: "success", finishedAt, durationMs,
                                outputs: [{ url: mockMediaUrl, storageKey: file.storageKey, mimeType: file.mimeType, name: mockFilename }],
                                params: { ...(mockLog.params ?? {}), timing: { llmMs: 0, generationMs: durationMs, totalMs: durationMs, finishedAt } },
                            });
                        } catch { /* 日志失败不掩盖产物 */ }
                    }
                    recordMock(engine, { kind: "video", path, model: detail.name, taskId: mockTask.id, bytes: file.bytes, prompt: typeof json.prompt === "string" ? json.prompt : null }, `size=${mockSpec.width}x${mockSpec.height} seconds=${mockSpec.seconds}`);
                    if (streamEvidence) engine.tasks.update(mockTask.id, { params: { canvasVideoStream: streamEvidence } });
                    noteCanvasSubmission();
                    return send(res, 202, {
                        id: mockTask.id, object: "video", status: "queued", model: detail.name, execution_route: executionRoute,
                        ...(strictEvidence ? {execution_only:strictEvidence} : {}),
                        seconds: String(mockSpec.seconds),
                        size: `${mockSpec.width}x${mockSpec.height}`,
                        created_at: Math.floor(Date.now() / 1000),
                        mock: true,
                        ...(revision ? { workflow_revision: revision } : {}),
                        ...paramReportFields(mapped.report, mapped.values),
                    });
                }
                // 真跑也要带路由信息：dry_run 分支注入了 __route，真跑却直接传 prefetch.values，
                // 实测视频日志的 model 与 params.omni 全空——日志页看不到选路依据，统计看板也统计不到。
                if (resolved.omni) {
                    (prefetch.values as Record<string, unknown>).__route = {
                        requestedModel: String(json.model ?? ""),
                        omni: resolved.omni,
                    };
                }
                invokingExecutor = true;
                const admissionId = reservation?.row.task_id ?? crypto.randomUUID();
                releases.push(bindAdmissionWait(admissionId));
                // The exact endpoint is rechecked immediately before resource
                // preparation as well. A settings edit cannot redirect lookahead.
                const preparePinnedQueue=queuePin===undefined?prepareComfy:(notify?:ProvisionNotify)=>{
                    if(queuePin!==fixedLocalPromptQueue(revision,engine.bridge.getUrl(),detail.name)){
                        admissionFailure=new HttpError(409,"原固定本机队列已变化，未提交",{code:"fixed_local_queue_changed"});
                        throw admissionFailure;
                    }
                    return prepareComfy(notify);
                };
                const { taskId } = await engine.executor.runBackground(detail.workflow, detail.config,
                    { ...prefetch.values, ...continuationFields, __executionRoute: executionRoute, __requestedResolution: requestedResolution(json) }, clientId, preparePinnedQueue, detail.name, admissionId);
                if (streamEvidence) { try { engine.tasks.update(taskId, { params: { canvasVideoStream: streamEvidence } }); } catch { /* 任务已归档或存根；证据缺失不阻断提交 */ } }
                noteCanvasSubmission();
                send(res, 202, {
                    id: taskId, object: "video", status: "queued", model: detail.name, execution_route: executionRoute,
                    ...(strictEvidence ? {execution_only:strictEvidence} : {}),
                    ...(revision ? { workflow_revision: revision } : {}),
                    ...llmReportOf(prefetch.report),
                    seconds: typeof json.seconds === "string" || typeof json.seconds === "number" ? String(json.seconds) : null,
                    size: typeof json.size === "string" ? json.size : null,
                    created_at: Math.floor(Date.now() / 1000),
                    ...paramReportFields(mapped.report, mapped.values),
                });
                await settleAdmission(taskId);return;
            } catch (error) {
                // Only this reservation's pre-execution failure can prove that
                // generation did not start. A missing task after entering an
                // executor never makes a reservation safe to replay.
                if (reservation && (!invokingExecutor || (admissionFailure !== undefined && error === admissionFailure) || (error instanceof LaunchError && error.code === "local_engine_start_failed"))) {
                    submissions.rejectBeforeExecution(reservation.row.request_id);
                }
                throw error;
            }
        }

        // 视频实时预览：返回当前帧的原始字节，客户端可直接 <img>/<video src>，不必解析轮询里的 base64。
        const videoPreviewMatch = /^\/v1\/videos\/([^/]+)\/preview$/.exec(path);
        if (videoPreviewMatch && method === "GET") {
            // A queued job may become previewable at the next poll; never cache a temporary 404.
            res.setHeader("cache-control", "no-store");
            const id = decodeURIComponent(videoPreviewMatch[1]);
            const task = engine.tasks.getSummary(id, true);
            if (!task) throw new HttpError(404, "任务不存在", { code: "video_not_found" });
            let decoded: { bytes: Buffer; mime: string; headers?: Record<string, string> } | null;
            if (task.kind === TELA_TASK_KIND) {
                decoded = await engine.telaForTask(task)?.livePreview(task).catch(() => {
                    throw new HttpError(502, "Tela 预览暂不可读取", { code: "preview_unavailable" });
                }) ?? null;
            } else {
                const frame = livePreviewOf(engine, id);
                decoded = frame ? decodePreviewFrame(frame) : null;
                if (frame && !decoded) throw new HttpError(502, "预览帧格式非法", { code: "preview_invalid" });
            }
            if (!decoded) throw new HttpError(404, "当前没有可用的预览帧", { code: "preview_not_ready" });
            const origin = String(req.headers.origin ?? "");
            res.writeHead(200, {
                "content-type": decoded.mime,
                "content-length": String(decoded.bytes.length),
                "cache-control": "no-store",
                ...decoded.headers,
                ...(decoded.headers ? { "access-control-expose-headers": "X-Tela-Preview-Step, X-Tela-Preview-Steps, X-Tela-Preview-Seq" } : {}),
                ...(origin ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" } : {}),
            });
            return res.end(decoded.bytes);
        }

        const videoMatch = /^\/v1\/videos\/([^/]+)(\/content)?$/.exec(path);
        if (videoMatch && (method === "GET" || (method === "HEAD" && videoMatch[2]))) {
            const task = engine.tasks.getSummary(decodeURIComponent(videoMatch[1]), !videoMatch[2]);
            if (!task) throw new HttpError(404, "任务不存在", { code: "video_not_found" });
            const media = mediaOf(task, baseUrlOf(req));

            // 下载字节：OpenAI 的 GET /v1/videos/{id}/content
            if (videoMatch[2]) {
                if (task.status !== "succeeded") throw new HttpError(409, `视频还没完成（${task.status}）`, { code: "video_not_ready" });
                const first = media[0];
                const key = String(first?.storage_key ?? "");
                const file = key ? engine.media.meta(key) : null;
                if (!file || !await serveArchivedMedia(req, res, file, {
                    contentDisposition: contentDispositionOf(videoFileName(first?.filename, file.mimeType)),
                    // This URL is a task's current output; unlike a storage key it
                    // may be removed by history cleanup. Do not cache it for a year.
                    cacheControl: "private, no-cache",
                })) throw new HttpError(404, "视频产物不存在", { code: "video_not_found" });
                return;
            }

            return send(res, 200, {
                id: task.id,
                object: "video",
                // OpenAI 视频 API 的词表是 queued / in_progress / completed / failed，
                // 引擎内部是 succeeded/running/cancelled，必须映射，否则客户端永远等不到完成
                status: openAIvideoStatus(task.status),
                progress: task.progress,
                model: task.model,
                ...(readExecutionRoute(task.params.executionRoute) ? { execution_route: readExecutionRoute(task.params.executionRoute) } : {}),
                ...(readExecutionOnlyEvidence(task.params.executionOnly) ? {execution_only:readExecutionOnlyEvidence(task.params.executionOnly)} : {}),
                error: task.error && ["failed", "cancelled"].includes(task.status) ? { code: hasCompletedArchiveEvidence(engine.db,task.id) ? "generation_archive_pending" : videoFailureCode(task), message: task.error } : null,
                seconds: typeof task.params?.seconds === "string" || typeof task.params?.seconds === "number" ? String(task.params.seconds) : null,
                size: typeof task.params?.size === "string" ? task.params.size : null,
                created_at: Math.floor(new Date(task.createdAt).getTime() / 1000),
                completed_at: task.status === "succeeded" ? Math.floor(new Date(task.updatedAt ?? task.createdAt).getTime() / 1000) : null,
                urls: media.map((item) => item.url),
                media,
                ...(previewRefOf(engine, task, baseUrlOf(req)) ?? {}),
                ...(task.status === "succeeded" && posterUrlOf(media, baseUrlOf(req)) ? { poster_url: posterUrlOf(media, baseUrlOf(req)) } : {}),
            });
        }

        // 文字模型：OpenAI 兼容上游原样转发（流式直通）。引擎不解析内容，只做鉴权/路由/记账。
        if (path === "/v1/chat/completions" && method === "POST") {
            const { json } = await parseRequest(req);
            if (executionOnlyRequested(json.executionOnly)) throw new ExecutionOnlyError("execution_only_text_forbidden",
                "纯执行请求不能调用文字模型","author_prompt");
            const requested = typeof json.model === "string" ? json.model.trim() : "";
            if (!requested) throw new HttpError(400, "缺少 model 字段", { code: "model_required" });
            const messages = Array.isArray(json.messages) ? (json.messages as Array<{ role?: unknown; content?: unknown }>) : [];
            const lastUser = [...messages].reverse().find((item) => item?.role === "user");
            const promptText = contentToText(lastUser?.content);
            const stream = json.stream === true;

            if (isMocked(engine)) {
                await mockDelay(engine);
                const reply = `【调试模式】收到 ${messages.length} 条消息。回声：${promptText.slice(0, 120) || "（无内容）"}`;
                const mockId = `chatcmpl-mock-${crypto.randomUUID()}`;
                recordMock(engine, { kind: "text", path, model: requested, taskId: mockId, bytes: Buffer.byteLength(reply), prompt: promptText });
                if (!stream) {
                    return send(res, 200, {
                        id: mockId, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: requested,
                        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
                        usage: { prompt_tokens: promptText.length, completion_tokens: reply.length, total_tokens: promptText.length + reply.length },
                        mock: true,
                    });
                }
                res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-mock": "1" });
                const head = { id: mockId, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: requested };
                res.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`);
                for (const piece of reply.match(/[\s\S]{1,8}/g) ?? []) {
                    res.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
                }
                res.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
                res.write("data: [DONE]\n\n");
                return res.end();
            }

            const target = resolveTextModel(engine, requested);
            if (!target) {
                throw new HttpError(404, `文字模型不存在：${requested}（在控制台「文字模型」里接入 OpenAI 兼容渠道）`, { code: "model_not_found" });
            }
            const channel = channelById(engine, target.channelId);
            if (!channel) throw new HttpError(409, "渠道已被删除，请重新接入", { code: "channel_missing" });

            // 思考等级：客户端自己带了就听客户端的；没带才用渠道/模型级默认。
            // 思考等级：客户端自己写了「关闭」就按渠道写法改写；带了别的就听客户端；都没带才用默认
            const effort = target.reasoningEffort;
            const body = applyReasoningEffort({ ...json, model: target.upstreamModel }, effort, channel.reasoningOffStyle);
            const task = engine.tasks.create(
                "chat",
                { prompt: promptText, stream },
                { model: requested, channel: channel.name, upstream_model: target.upstreamModel, ...(effort ? { reasoning_effort: effort } : {}) },
            );
            let upstream: Response;
            try {
                upstream = await forwardChat(channel, body, { timeoutMs: stream ? 600_000 : 180_000 });
            } catch (error) {
                const message = (error as Error).message;
                engine.tasks.update(task.id, { status: "failed", model: requested, error: `上游不可达：${message}` });
                throw new HttpError(502, `上游不可达（${channel.name}）：${message}`, { code: "upstream_unreachable" });
            }

            if (!upstream.ok) {
                const detail = (await upstream.text()).slice(0, 400);
                engine.tasks.update(task.id, { status: "failed", model: requested, error: `上游 ${upstream.status}：${detail}` });
                // 上游的鉴权失败不能原样回给客户端，否则画布会以为自己 key 错了
                const status = upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status;
                throw new HttpError(status, `上游 ${channel.name} 返回 ${upstream.status}：${detail}`, { code: "upstream_error" });
            }

            const channelHeader = encodeURIComponent(channel.name);
            if (stream) {
                res.writeHead(200, {
                    "content-type": upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
                    "cache-control": "no-cache",
                    connection: "keep-alive",
                    "x-channel": channelHeader,
                    "x-task-id": task.id,
                });
                if (!upstream.body) {
                    res.end();
                    engine.tasks.update(task.id, { status: "succeeded", model: requested, result: { stream: true, bytes: 0 } });
                    return;
                }
                let bytes = 0;
                const reader = upstream.body.getReader();
                try {
                    for (;;) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value) {
                            bytes += value.byteLength;
                            res.write(Buffer.from(value));
                        }
                    }
                } catch (error) {
                    engine.tasks.update(task.id, { status: "failed", model: requested, error: `流式转发中断：${(error as Error).message}` });
                    res.end();
                    return;
                }
                res.end();
                engine.tasks.update(task.id, { status: "succeeded", model: requested, result: { stream: true, bytes } });
                return;
            }

            const text = await upstream.text();
            res.writeHead(200, {
                "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
                "content-length": String(Buffer.byteLength(text)),
                "x-channel": channelHeader,
                "x-task-id": task.id,
            });
            res.end(text);
            let usage: unknown = null;
            let preview = "";
            try {
                const parsed = JSON.parse(text) as { usage?: unknown; choices?: Array<{ message?: { content?: unknown } }> };
                usage = parsed.usage ?? null;
                preview = contentToText(parsed.choices?.[0]?.message?.content).slice(0, 200);
            } catch {
                preview = text.slice(0, 200);
            }
            engine.tasks.update(task.id, { status: "succeeded", model: requested, result: { usage, preview, bytes: Buffer.byteLength(text), channel: channel.name } });
            return;
        }

        if (path === "/v1/audio/speech" && method === "POST") {
            const { json, uploads, parts } = await parseRequest(req);
            const executionOnly=executionOnlyRequested(json.executionOnly);
            if(executionOnly) assertNoClientExecutionMetadata(json);
            const {media,entries} = await requestInputs(engine,json,uploads,parts);

            const resolved = await resolveWorkflowForRequest(engine, json.model, media, String(json.prompt ?? ""), executionOnly ? routeMediaCheck(json,entries,uploads,parts) : undefined, executionOnly);
            const detail = resolved.detail;
            if (executionOnly) await assertStrictMedia(engine,detail,media,routeMediaCheck(json,entries,uploads,parts));
            const mapped = fieldValuesForDetailed(detail.config, bindRequestedMedia(json,detail,entries), []);
            const prefetch = await applyLlmPrefetch(engine, detail, mergeModelParams(resolved.params, mapped.values), json);
            prefetch.values.__executionRoute = routeSnapshot(engine, json.model, media, detail.name, detail, undefined, resolved);
            if (json.dry_run === true || json.dry_run === "true") {
                // 视频/音频模型也要能看到选路结果：否则「到底路由到文戏还是武戏」只能靠真跑一次才知道。
                const values: Record<string, unknown> = { ...prefetch.values };
                if (resolved.omni) values.__route = { requestedModel: String(json.model ?? ""), omni: resolved.omni };
                return send(res, 200, {
                    object: "params_preview", model: detail.name, workflow: detail.name, values,
                    ...(executionOnly ? {execution_only:readExecutionOnlyEvidence(values.__executionOnly)}:{}),
                    ...paramReportFields(mapped.report, mapped.values), ...llmReportOf(prefetch.report),
                });
            }
            if (isMocked(engine)) {
                await mockDelay(engine);
                const rawAudioSeconds = json.seconds ?? json.duration;
                const audioSeconds = rawAudioSeconds === undefined || rawAudioSeconds === null || rawAudioSeconds === "" ? NaN : Number(rawAudioSeconds);
                const file = await mockMediaFile(engine, "audio", `${detail.name}|${String(json.input ?? "")}`, Number.isFinite(audioSeconds) && audioSeconds > 0 ? { seconds: audioSeconds } : undefined);
                const bytes = await engine.media.read(file.storageKey);
                const mockTaskId = `mock-${crypto.randomUUID()}`;
                recordMock(engine, { kind: "audio", path, model: detail.name, taskId: mockTaskId, bytes: bytes.length, prompt: typeof json.input === "string" ? json.input : null });
                res.writeHead(200, {
                    "content-type": file.mimeType,
                    "content-length": String(bytes.length),
                    "x-task-id": mockTaskId,
                    "x-mock": "1",
                    "x-params-used": String(mapped.report.used.length),
                    "x-params-ignored": String(mapped.report.ignored.length),
                });
                return res.end(bytes);
            }
            // 同视频：真跑必须把 __route 带进 values，否则音频日志缺 model / omni。
            if (resolved.omni) {
                (prefetch.values as Record<string, unknown>).__route = {
                    requestedModel: String(json.model ?? ""),
                    omni: resolved.omni,
                };
            }
            const task = await runAndWait(engine, detail, prefetch.values, syncTimeoutMs, prepareComfy);
            const first = mediaOf(task, baseUrlOf(req))[0];
            if (!first?.url) throw new HttpError(502, "执行完成但没有音频产物");
            const storageKey = String(first.storage_key ?? "");
            const file = storageKey ? engine.media.meta(storageKey) : null;
            if (!file) throw new HttpError(502, "音频产物不在媒体库");
            const bytes = await engine.media.read(storageKey);
            res.writeHead(200, {
                "content-type": file.mimeType,
                "content-length": String(bytes.length),
                "x-task-id": task.id,
                "x-params-used": String(mapped.report.used.length),
                "x-params-ignored": String(mapped.report.ignored.length),
            });
            return res.end(bytes);
        }

        if (path === "/v1/events" && method === "GET") {
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
            const bus = engine.bus as unknown as { replay?: (after?: string) => unknown[]; subscribe: (fn: (event: unknown) => void) => () => void };
            for (const event of bus.replay?.(url.searchParams.get("after") ?? undefined) ?? []) {
                res.write(`data: ${JSON.stringify(event)}\n\n`);
            }
            const unsubscribe = bus.subscribe((event) => res.write(`data: ${JSON.stringify(event)}\n\n`));
            const timer = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
            timer.unref?.();
            req.on("close", () => { clearInterval(timer); unsubscribe(); });
            return;
        }

        const taskMatch = /^\/v1\/tasks\/([^/]+)(\/cancel)?$/.exec(path);
        if (taskMatch) {
            const id = decodeURIComponent(taskMatch[1]);
            if (taskMatch[2] && method === "POST") {
                const task = engine.tasks.getSummary(id);
                if (!task) throw new HttpError(404, "任务不存在");
                // Canvas may lose the response after Tela deleted the job. Replaying that intent
                // must not issue a second DELETE (a later completed record could otherwise be removed).
                const existingIntent = req.headers["x-canvas-cancel-once"] === "1" && task.kind === TELA_TASK_KIND && engine.telaForTask(task)?.cancellation(id);
                const cancelled = existingIntent ? task : (await engine.requestCancelTask(id, canStart)) ?? task;
                return send(res, 200, { id: cancelled.id, status: cancelled.status,
                    ...(task.kind === TELA_TASK_KIND && { remoteCancellation: engine.telaForTask(task)?.cancellation(id) }) });
            }
            if (method === "GET") {
                const task = engine.tasks.getSummary(id);
                if (!task) throw new HttpError(404, "任务不存在");
                return send(res, 200, {
                    id: task.id, object: "task", status: task.status, progress: task.progress,
                    ...(task.kind === TELA_TASK_KIND && { remoteCancellation: engine.telaForTask(task)?.cancellation(id) }),
                    model: task.model, error: task.error, media: mediaOf(task, baseUrlOf(req)),
                    created_at: task.createdAt, updated_at: task.updatedAt,
                });
            }
        }

        const mediaMatch = /^\/media\/(.+)$/.exec(path);
        // 产物要能被别的本地前端（如影策）在浏览器里直接 fetch：/media 只读、无鉴权副作用，
        // 按请求 Origin 回显 CORS；控制面（/api、/v1）不放跨源，避免任意网页读本机任务与工作流。
        if (mediaMatch && method === "OPTIONS") {
            res.setHeader("access-control-allow-origin", String(req.headers.origin ?? "*"));
            res.setHeader("access-control-allow-methods", "GET, HEAD, OPTIONS");
            res.setHeader("access-control-allow-headers", String(req.headers["access-control-request-headers"] ?? "*"));
            res.setHeader("access-control-max-age", "600");
            res.setHeader("vary", "Origin");
            res.writeHead(204);
            return res.end();
        }
        if (mediaMatch && (method === "GET" || method === "HEAD")) {
            const raw = decodeURIComponent(mediaMatch[1]);
            // /media/<key>/poster：视频产物首帧 PNG（控制台日志页的产物预览用）。
            if (raw.endsWith("/poster")) {
                const storageKey = raw.slice(0, -"/poster".length);
                const poster = await videoPoster(engine, storageKey);
                if (!poster) throw new HttpError(404, "该媒体没有可用的首帧封面");
                const origin = String(req.headers.origin ?? "");
                res.writeHead(200, {
                    "content-type": "image/png",
                    "content-length": String(poster.length),
                    "cache-control": "private, max-age=31536000, immutable",
                    ...(origin ? { "access-control-allow-origin": origin, "access-control-allow-credentials": "true", vary: "Origin" } : {}),
                });
                return res.end(method === "HEAD" ? undefined : poster);
            }
            const file = engine.media.meta(raw);
            if (!file || !await serveArchivedMedia(req, res, file)) throw new HttpError(404, "媒体不存在");
            return;
        }

        throw new HttpError(404, `没有这个接口：${method} ${path}`);
    }

    const server = http.createServer((req, res) => {
        const releases: Array<() => void> = [];
        route(req, res, releases).finally(() => { for (const release of releases) release(); }).catch((error) => {
            const status = error instanceof HttpError || error instanceof LaunchError || error instanceof ExecutionOnlyError || error instanceof CanvasBatchError ? error.status : 500;
            // 传输层原因（ECONNRESET / ECONNREFUSED / 头超时）藏在 error.cause 里，
            // 只回 error.message 会得到一句无从下手的「fetch failed」。
            const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
            const causeText = cause ? String(cause.code ?? cause.message ?? "") : "";
            const payload = {
                error: {
                    message: error instanceof Error ? error.message : String(error),
                    type: error instanceof HttpError || error instanceof ExecutionOnlyError ? "invalid_request_error" : "server_error",
                    ...(causeText ? { cause: causeText } : {}),
                    ...(error instanceof HttpError || error instanceof ExecutionOnlyError ? error.extra : error instanceof LaunchError ? { code: error.code } : {}),
                },
            };
            if (!res.headersSent) send(res, status, payload);
            else res.end();
        });
    });
    // Node 默认 keepAliveTimeout 只有 5s：GPU 跑满时事件循环会卡住几秒，
    // 复用中的连接会被服务端关掉，客户端拿到 ECONNABORTED(10053)。
    // 画布前端每秒轮询任务，这条必须放宽。
    server.once("close",()=>batchAdmission.close());
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    return server;
}

function send(res: http.ServerResponse, status: number, body: unknown) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(text)) });
    res.end(text);
}
