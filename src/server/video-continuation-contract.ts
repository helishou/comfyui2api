import type { Engine } from "./engine.js";
import type { WorkflowDetail } from "../workflows/store.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { detectH3AvHooks, findV15Generator } from "../workflows/latent-continuation.js";
import { createHash } from "node:crypto";

export class ContinuationRequestError extends Error {}

/** The gateway owns the namespace. No client-supplied filesystem paths or latent IDs. */
export function continuationValues(engine: Engine, detail: WorkflowDetail, raw: unknown, revision: string | null) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ContinuationRequestError("续接请求必须是对象");
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).some(k => !["save_latent", "source_task_id", "source_video", "mode"].includes(k))
        || typeof value.save_latent !== "boolean" || !["video", "latent"].includes(String(value.mode))) {
        throw new ContinuationRequestError("无效的续接请求参数");
    }
    const sourceId = value.source_task_id;
    const video = value.source_video;
    if (sourceId !== undefined && (typeof sourceId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(sourceId)))
        throw new ContinuationRequestError("无效的原引擎任务标识");
    if (video !== undefined && (typeof video !== "string" || !/^data:video\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/i.test(video)))
        throw new ContinuationRequestError("续接视频须提供视频 data URL");
    if (!value.save_latent && !video) throw new ContinuationRequestError("续接缺少上一段已归档视频");
    if (sourceId && !video) throw new ContinuationRequestError("续接必须同时提供选中的原视频，供核验与回退");
    if ((detail.config.runTarget ?? "local") !== "local") throw new ContinuationRequestError("当前只支持本机 ComfyUI 续接");
    const graph = Array.isArray(detail.workflow.nodes) ? convertComfyWorkflowToApi(detail.workflow) : detail.workflow;
    const latentCapable = Boolean(findV15Generator(graph) || detectH3AvHooks(graph));
    // The workflow revision covers configuration and graph, but not checkpoint contents.
    // A missing or changed revision must never reuse an unverified latent.
    let latentSource: string | undefined;
    if (sourceId && value.mode === "latent" && latentCapable && revision) {
        const source = engine.tasks.get(sourceId as string);
        const context = source?.params.engineContinuation as { revision?: unknown; workflow?: unknown; saved?: unknown } | undefined;
        const media = Array.isArray(source?.result?.media) ? source.result.media as Array<{ storageKey?: string; mimeType?: string }> : [];
        const hash = createHash("sha256").update(Buffer.from(String(video).split(",")[1], "base64")).digest("hex");
        if (source?.status === "succeeded" && source.executor === "comfyui" && context?.saved === true
            && context.workflow === detail.name && context.revision === revision
            && media.some(m => m.mimeType?.startsWith("video/") && m.storageKey && engine.media.meta(m.storageKey)?.sha256 === hash)) {
            latentSource = String(sourceId);
        }
    }
    return {
        resume_prev: Boolean(video), ...(video ? { prev_video: video } : { prev_video: null }),
        latent_save: value.save_latent === true && latentCapable,
        latent_prev_task: latentSource ?? "",
        __engineContinuation: { workflow: detail.name, revision, saveRequested: value.save_latent, sourceTaskId: sourceId, latentSource,
            requestedMode: value.mode },
    };
}
