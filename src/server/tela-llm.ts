import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import type { Engine } from "./engine.js";
import { compilePrompt, workflowLlmOf } from "./llm.js";
import { isMocked } from "./debug-mode.js";
import { executionOnlyRequested } from "../workflows/execution-only.js";
import { telaH3Input } from "../runtime/tela-h3.js";
import { TELA_SAMPLERS } from "../runtime/tela-options.js";
import { withTelaPresetDefaults, type TelaPreset } from "../workflows/tela-preset.js";
import { cleanText, safeSettings } from "../runtime/generation-settings.js";

const field = (id: string, name: string, type: WorkflowField["type"], rest: Partial<WorkflowField> = {}): WorkflowField =>
    ({ id, node: "tela", input: id, name, type, ...rest });
const nativeFields: WorkflowField[] = [
    field("prompt", "提示词", "text", { isPrompt: true, role: "prompt" }),
    field("negative_prompt", "负面提示词", "text", { role: "negative_prompt" }),
    field("size", "尺寸（32 的倍数）", "text"),
    field("seconds", "时长（秒）", "number", { min: 0.01, max: 120 }),
    field("frames", "帧数", "number", { min: 5, max: 1024 }),
    field("steps", "采样步数", "number", { min: 1, max: 100 }),
    field("cfg", "CFG", "number", { min: 0, max: 100 }),
    field("sampler", "采样器", "dropdown", { options: [...TELA_SAMPLERS] }),
    field("audio", "音频模式", "dropdown", { options: ["generate", "none"] }),
];
const groups = [["size", "width", "height"], ["seconds", "frames"], ["steps", "knots"], ["negative_prompt", "prompt_neg", "prompt-neg"]];
const supplied = (body: Record<string, unknown>, key: string) => {
    const group = groups.find(group => group.includes(key)) ?? [key];
    return group.some(k => Object.hasOwn(body, k) && body[k] !== undefined);
};

/** Only native scalar inputs are offered to the compiler. Never send media,
 * credentials, original ComfyUI node IDs, or model/LoRA controls to it. */
export async function applyTelaLlm(engine: Engine, preset: TelaPreset | undefined, body: Record<string, unknown>) {
    if (!preset?.llm?.enabled || executionOnlyRequested(body.executionOnly) || isMocked(engine))
        return { body, report: null };
    const config: WorkflowConfig = { title: preset.title, backend: "tela", operation: "video", description: "", fields: nativeFields, llm: preset.llm };
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    const fixed: Record<string, unknown> = withTelaPresetDefaults(body, preset.defaults);
    const provided = Object.fromEntries(nativeFields.filter(f => supplied(fixed, f.id) && f.id !== "prompt").flatMap(f => {
        const keys = groups.find(group => group.includes(f.id)) ?? [f.id];
        return keys.filter(k => typeof fixed[k] === "string" || typeof fixed[k] === "number" || typeof fixed[k] === "boolean").map(k => [k, fixed[k]]);
    }));
    const compiled = await compilePrompt(engine, { config, llm: workflowLlmOf(engine, config), prompt, provided, workflow: preset.id });
    const next = { ...body };
    if (compiled.prompt && body.keep_prompt !== true) next.prompt = compiled.prompt;
    const accepted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(compiled.params)) {
        if (key === "prompt" || supplied(fixed, key) || supplied(accepted, key)) continue;
        // Validate each suggestion in a complete native request, with mutually
        // exclusive preset defaults removed the same way as an explicit request.
        const candidate = { ...next, [key]: value };
        try {
            telaH3Input(withTelaPresetDefaults(candidate, preset.defaults), [], [], undefined, {});
            next[key] = value;
            accepted[key] = value;
        } catch { /* Invalid suggestions cannot block an otherwise valid request. */ }
    }
    const report = {
        model: cleanText(compiled.llm?.model ?? preset.llm.model ?? ""),
        ms: compiled.llm?.ms ?? 0,
        cached: compiled.llm?.cached ?? false,
        prompt: cleanText(String(next.prompt ?? "")),
        promptBefore: cleanText(prompt),
        promptAfter: cleanText(String(next.prompt ?? "")),
        params: safeSettings(accepted),
        parsedParams: safeSettings(accepted),
        ...(compiled.notes ? { notes: cleanText(compiled.notes) } : {}),
        ...(compiled.llm?.error ? { error: cleanText(compiled.llm.error) } : {}),
        at: new Date().toISOString(),
    };
    return { body: next, report };
}
