/** Media output classes recognized by the executor's pre-submit graph validator. */
export function isWorkflowMediaOutput(node: unknown): boolean {
    const type = (node as { class_type?: unknown } | null)?.class_type;
    return typeof type === "string" && (/^(?:Save|Preview)(?:Image|Video|Audio)/.test(type) || type === "VHS_VideoCombine" || /^NanFengSaveVideo/.test(type));
}
