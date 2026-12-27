import { convertComfyWorkflowToApi } from "./comfyui-workflow-conversion.js";

/**
 * 读取字段绑定的节点输入在工作流里写死的字面量值（留空默认值时真正生效的值）。
 * 兼容 API 图与 ComfyUI UI 图；连线、多节点字段、媒体值一律不返回，避免误当常量覆写。
 */
export function workflowInputValue(
    workflow: Record<string, unknown> | null | undefined,
    field: { node?: string; input?: string },
): string | number | boolean | undefined {
    const nodeId = String(field.node ?? "").trim();
    const inputName = String(field.input ?? "").trim();
    if (!nodeId || !inputName || nodeId.includes(",") || !workflow) return undefined;
    let graph: Record<string, unknown> = workflow;
    if (Array.isArray(workflow.nodes)) {
        try { graph = convertComfyWorkflowToApi(workflow); }
        catch { return undefined; }
    }
    const node = graph[nodeId] as { inputs?: Record<string, unknown> } | null | undefined;
    const value = node?.inputs?.[inputName];
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined;
}
