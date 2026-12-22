/** A missing node is actionable only when it was confirmed by the selected runner. */
export const MISSING_REQUIRED_NODE = "comfy_missing_required_node";

export class MissingRequiredNodeError extends Error {
    readonly code = MISSING_REQUIRED_NODE;
    constructor(nodeClass: string, nodeId: string, rejected = false) {
        super(`${rejected ? "ComfyUI /prompt failed: HTTP 400: " : ""}Prompt outputs failed validation: 所选 ComfyUI 未提供必需节点 ${nodeClass} (${nodeId})`);
        this.name = "MissingRequiredNodeError";
    }
}

/** Keep any prior submission receipts, progress and partial results. */
export function comfyFailurePatch(error: unknown, result: () => Record<string, unknown> | null | undefined) {
    return error instanceof MissingRequiredNodeError
        ? { result: { ...result(), comfyFailure: { code: error.code, message: error.message } } } : {};
}

export function videoFailureCode(task: { status: string; error: string | null; result: Record<string, unknown> | null }) {
    if (task.status === "failed" && task.result?.telaObservationArchived === true) return "tela_observation_archived";
    const failure = task.result?.comfyFailure as { code?: unknown; message?: unknown } | undefined;
    return task.status === "failed" && failure?.code === MISSING_REQUIRED_NODE && failure.message === task.error
        ? MISSING_REQUIRED_NODE : "generation_failed";
}
