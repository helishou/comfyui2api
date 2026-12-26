import { readInputMedia, type InputMedia } from "./input-media.js";
import { cleanText } from "./generation-settings.js";

/** A task-owned record of the route actually chosen before submission. Never
 * resolve a historical task against today's mutable model or preset catalog. */
export type ExecutionRoute = {
    version: 1;
    requestedModel: string;
    modelId?: string;
    modelName?: string;
    workflowId: string;
    workflowTitle?: string;
    sourceWorkflow?: string;
    engine: "comfyui" | "tela" | "runninghub";
    nativeModel?: string;
    /** From the verified provider receipt, when it reports the loaded model. */
    observedModel?: string;
    scenario: "text" | "single" | "multi";
    requestedScenario: "text" | "single" | "multi";
    referenceCount: number;
    inputMedia?: InputMedia;
    match: "llm" | "direct" | "scene" | "literal" | "soft" | "rule" | "default";
    /** 大模型自报的选路置信度（仅 high 才允许换掉场景默认工作流） */
    confidence?: "high" | "medium" | "low";
    matchedTriggers?: string[];
    reason?: string;
    resolverModel?: string;
};

const str = (value: unknown, limit = 512): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
const oneOf = <T extends string>(value: unknown, values: readonly T[]): value is T =>
    typeof value === "string" && (values as readonly string[]).includes(value);
const scenes = ["text", "single", "multi"] as const;
const matches = ["llm", "direct", "scene", "literal", "soft", "rule", "default"] as const;
const confidences = ["high", "medium", "low"] as const;
const engines = ["comfyui", "tela", "runninghub"] as const;

/** Project only the bounded identity fields; never leak invocation payloads. */
export function readExecutionRoute(value: unknown): ExecutionRoute | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const input = value as Record<string, unknown>;
    const requestedModel = str(input.requestedModel), workflowId = str(input.workflowId);
    if (input.version !== 1 || !requestedModel || !workflowId || !oneOf(input.engine, engines)
        || !oneOf(input.scenario, scenes) || !oneOf(input.requestedScenario, scenes)
        || !oneOf(input.match, matches) || !Number.isSafeInteger(input.referenceCount)
        || Number(input.referenceCount) < 0) return;
    const route: ExecutionRoute = {
        version: 1, requestedModel, workflowId, engine: input.engine, scenario: input.scenario,
        requestedScenario: input.requestedScenario, referenceCount: Number(input.referenceCount), match: input.match,
    };
    const media = readInputMedia(input.inputMedia);
    if (media) route.inputMedia = media;
    if (oneOf(input.confidence, confidences)) route.confidence = input.confidence;
    for (const key of ["modelId", "modelName", "workflowTitle", "sourceWorkflow", "nativeModel", "observedModel", "reason", "resolverModel"] as const) {
        const text = str(input[key]);
        if (text) route[key] = key === "reason" ? cleanText(text) : text;
    }
    if (Array.isArray(input.matchedTriggers)) route.matchedTriggers = input.matchedTriggers.slice(0, 16)
        .flatMap(trigger => { const text = str(trigger, 100); return text ? [cleanText(text)] : []; });
    return route;
}
