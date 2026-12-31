import { createHash } from "node:crypto";
import type { WorkflowDetail } from "../workflows/store.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";

/** Only literal, local workflow definitions can be pinned without contacting another
 * system. A pin identifies source/config/model defaults, not external model weights. */
export function videoWorkflowRevision(resolved: { detail: WorkflowDetail; params: Record<string, unknown>; omni?: unknown }, mock: boolean, executionOnly = false): string | null {
    const { detail, params } = resolved;
    if (mock || resolved.omni || (!executionOnly && detail.config.llm?.enabled) || (detail.config.runTarget ?? "local") !== "local") return null;
    const { title, description, miniCards, ...config } = detail.config;
    const graph = Array.isArray(detail.workflow.nodes) ? convertComfyWorkflowToApi(detail.workflow) : detail.workflow;
    const canonical = JSON.stringify({ workflow: detail.name, graph, config, params }, (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
            : value);
    return "v1:" + createHash("sha256").update(canonical).digest("hex");
}


/** Native Tela presets are fixed local execution definitions. This pins the
 * gateway's explicit model, ordered LoRAs and settings, not external weights. */
export function telaWorkflowRevision(preset: import("../workflows/tela-preset.js").TelaPreset | undefined, serviceUrl: string | undefined, mock: boolean): string | null {
    if (mock || !preset?.checkpoint || preset.loras === undefined || !serviceUrl) return null;
    const endpoint = new URL(serviceUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) || !["http:", "https:"].includes(endpoint.protocol)) return null;
    const canonical = JSON.stringify({ driver: "tela", endpoint: endpoint.href, id: preset.id,
        checkpoint: preset.checkpoint, defaults: preset.defaults, frameSlots: preset.frameSlots ?? [], loras: preset.loras }, (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
            : value);
    return "v1:" + createHash("sha256").update(canonical).digest("hex");
}
