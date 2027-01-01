import type { Engine } from "./engine.js";
import type { WorkflowDetail } from "../workflows/store.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { detectH3AvHooks, findV15Generator } from "../workflows/latent-continuation.js";
import {findV17VideoGenerator} from "../workflows/video-fallback.js";
import { createHash } from "node:crypto";

export class ContinuationRequestError extends Error {}

export type ContinuationMode = "video" | "latent" | "auto";

/** The gateway owns the namespace. No client-supplied filesystem paths or latent IDs.
 *  `mode:"auto"` follows the canvas consecutive-submission stream: consecutive => latent,
 *  isolated => video. Latent mode may omit `source_video` because the gateway verifies
 *  the selected predecessor from its own archived media via `source_task_id`. */
export function continuationValues(
    engine: Engine, detail: WorkflowDetail, raw: unknown, revision: string | null,
    options: { consecutive?: boolean } = {},
) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ContinuationRequestError("续接请求必须是对象");
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).some(k => !["save_latent", "source_task_id", "source_video", "source_sha256", "mode"].includes(k))
        || typeof value.save_latent !== "boolean" || !["video", "latent", "auto"].includes(String(value.mode ?? "auto"))) {
        throw new ContinuationRequestError("无效的续接请求参数");
    }
    const requestedMode = String(value.mode ?? "auto") as ContinuationMode;
    const mode: "video" | "latent" = requestedMode === "auto" ? (options.consecutive ? "latent" : "video") : requestedMode;
    const sourceId = value.source_task_id;
    const video = value.source_video;
    const declaredSha = value.source_sha256;
    if (sourceId !== undefined && (typeof sourceId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sourceId)))
        throw new ContinuationRequestError("无效的原引擎任务标识");
    if (video !== undefined && (typeof video !== "string" || !/^data:video\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/i.test(video)))
        throw new ContinuationRequestError("续接视频须提供视频 data URL");
    if (declaredSha !== undefined && (typeof declaredSha !== "string" || !/^[a-f0-9]{64}$/i.test(declaredSha)))
        throw new ContinuationRequestError("续接视频 SHA-256 无效");
    const exportOnly = value.save_latent === true && sourceId === undefined && video === undefined;
    if (!exportOnly && mode === "video" && !video) throw new ContinuationRequestError("视频续接缺少上一段已归档视频");
    if (!exportOnly && mode === "latent" && !sourceId) throw new ContinuationRequestError("潜空间续接缺少原引擎任务标识");
    if (sourceId && mode === "video" && !video) throw new ContinuationRequestError("续接必须同时提供选中的原视频，供核验与回退");
    if ((detail.config.runTarget ?? "local") !== "local") throw new ContinuationRequestError("当前只支持本机 ComfyUI 续接");
    const graph = Array.isArray(detail.workflow.nodes) ? convertComfyWorkflowToApi(detail.workflow) : detail.workflow;
    const latentCapable = Boolean(findV15Generator(graph) || detectH3AvHooks(graph));
    const latentCapability=latentCapable?"supported":findV17VideoGenerator(graph)?"v17_unverified":"unsupported";
    if(!exportOnly&&mode==="latent"&&!video&&!latentCapable)
        throw new ContinuationRequestError("当前工作流的原生 latent 目录或节点契约未验证，不能载入潜变量；请提供上一段已归档视频");
    // The workflow revision covers configuration and graph, but not checkpoint contents.
    // A missing or changed revision must never reuse an unverified latent.
    let latentSource: string | undefined;
    if (mode === "latent" && sourceId && latentCapable && revision) {
        const source = engine.tasks.get(sourceId as string);
        const context = source?.params.engineContinuation as { revision?: unknown; workflow?: unknown; saved?: unknown } | undefined;
        const media = Array.isArray(source?.result?.media) ? source.result.media as Array<{ storageKey?: string; mimeType?: string }> : [];
        const archived = media.find(m => m.mimeType?.startsWith("video/") && m.storageKey
            && engine.media.meta(m.storageKey)?.sha256)?.storageKey;
        const archivedSha = archived ? engine.media.meta(archived)?.sha256 : undefined;
        const suppliedSha = video ? createHash("sha256").update(Buffer.from(String(video).split(",")[1], "base64")).digest("hex") : undefined;
        if (source?.status === "succeeded" && source.executor === "comfyui" && context?.saved === true
            && context.workflow === detail.name && context.revision === revision && archivedSha
            && (!suppliedSha || suppliedSha === archivedSha)
            && (!declaredSha || String(declaredSha).toLowerCase() === archivedSha)) {
            latentSource = String(sourceId);
        }
    }
    if (!exportOnly && mode === "latent" && !video && (!declaredSha || !latentSource)) throw new ContinuationRequestError("潜空间续接无法核验原任务与已保存的 latent，请改用视频续接");
    return {
        resume_prev: Boolean(video), ...(video ? { prev_video: video } : { prev_video: null }),
        latent_save: value.save_latent === true && latentCapable,
        latent_prev_task: latentSource ?? "",
        __engineContinuation: { workflow: detail.name, revision, saveRequested: value.save_latent, sourceTaskId: sourceId, latentSource,
            requestedMode, resolvedMode: mode, latentCapability, consecutive: options.consecutive === true },
    };
}
