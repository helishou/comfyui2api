import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import type { Engine } from "./engine.js";
import { compilePrompt, workflowLlmOf } from "./llm.js";
import { isMocked } from "./debug-mode.js";
import { executionOnlyRequested } from "../workflows/execution-only.js";
import { telaInput, type TelaFamily } from "../runtime/tela-h3.js";
import { telaSamplerChoices } from "../runtime/tela-options.js";
import { withTelaPresetDefaults, telaPresetFamily, type TelaPreset } from "../workflows/tela-preset.js";
import { emptyMedia, type InputMedia } from "../runtime/input-media.js";
import { isMagi2Format } from "./magi2-prompts.js";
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
    field("audio", "音频模式", "dropdown", { options: ["generate", "none"] }),
];
const groups = [["size", "width", "height"], ["seconds", "frames"], ["steps", "knots"], ["negative_prompt", "prompt_neg", "prompt-neg"]];
const supplied = (body: Record<string, unknown>, key: string) => {
    const group = groups.find(group => group.includes(key)) ?? [key];
    return group.some(k => Object.hasOwn(body, k) && body[k] !== undefined);
};

/** Only native scalar inputs are offered to the compiler. Never send media,
 * credentials, original ComfyUI node IDs, or model/LoRA controls to it. */
export function telaLlmMedia(input: Record<string, unknown>): InputMedia {
    return { images: Array.isArray(input.refs) ? input.refs.length : 0,
        videos: Array.isArray(input.videos) ? input.videos.length : 0,
        audios: Array.isArray(input.audios) ? input.audios.length : 0,
        firstFrame: input["first-frame"] ? 1 : 0, lastFrame: input["last-frame"] ? 1 : 0 };
}
export function resolveTelaPromptFormat(preset: TelaPreset, media: InputMedia) {
    if ((preset.family ?? telaPresetFamily(preset.id)) !== "magi2") return preset.llm?.promptFormat;
    if (isMagi2Format(preset.llm?.promptFormat)) return preset.llm.promptFormat;
    return media.images || media.videos || media.audios ? "magi2-r2v"
        : media.firstFrame || media.lastFrame ? "magi2-i2v" : "magi2-t2v";
}

export async function applyTelaLlm(engine: Engine, preset: TelaPreset | undefined, body: Record<string, unknown>,
    options: { input?: Record<string, unknown>; media?: InputMedia; noCache?: boolean } = {}) {
    const family = preset ? (preset.family ?? telaPresetFamily(preset.id) ?? "h3") : "h3";
    // MAGI-2 工作流不做纯执行跳过：无论是否带 executionOnly，都执行官方格式前置解析并留回执。
    if (!preset?.llm?.enabled || (family !== "magi2" && executionOnlyRequested(body.executionOnly)) || isMocked(engine))
        return { body, report: null };
    const validated = options.input ?? telaInput(withTelaPresetDefaults(body, preset.defaults), [], [], undefined, {}, family);
    const media = options.media ?? (options.input ? telaLlmMedia(validated) : emptyMedia());
    const promptFormat = resolveTelaPromptFormat(preset, media);
    const fields = [...nativeFields, field("sampler", "采样器", "dropdown", { options: [...telaSamplerChoices(family)] }),
        ...(family === "magi2" ? [field("fps", "帧率", "number", { min: 1, max: 120 })] : [])];
    const config: WorkflowConfig = { title: preset.title, backend: "tela", operation: "video", description: "", fields, llm: { ...preset.llm, promptFormat } };
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    const fixed: Record<string, unknown> = withTelaPresetDefaults(body, preset.defaults);
    const provided = Object.fromEntries(fields.filter(f => supplied(fixed, f.id) && f.id !== "prompt").flatMap(f => {
        const keys = groups.find(group => group.includes(f.id)) ?? [f.id];
        return keys.filter(k => typeof fixed[k] === "string" || typeof fixed[k] === "number" || typeof fixed[k] === "boolean").map(k => [k, fixed[k]]);
    }));
    // MAGI captions must use the final resolved native geometry, timing and
    // reference roles (including first/last-frame consumption), not raw fields.
    if (isMagi2Format(promptFormat)) for (const key of ["size", "seconds", "frames", "fps"] as const) {
        if (validated[key] !== undefined) provided[key] = validated[key];
    }
    if (isMagi2Format(promptFormat) && family === "magi2" && provided.fps === undefined) provided.fps = 12.5;
    const compiled = await compilePrompt(engine, { config, llm: workflowLlmOf(engine, config), prompt, provided, workflow: preset.id, inputMedia: media, noCache: options.noCache });
    const next = { ...body };
    if (compiled.prompt && body.keep_prompt !== true) next.prompt = compiled.prompt;
    const accepted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(compiled.params)) {
        if (key === "prompt" || supplied(fixed, key) || supplied(accepted, key)) continue;
        // Validate each suggestion in a complete native request, with mutually
        // exclusive preset defaults removed the same way as an explicit request.
        const candidate = { ...next, [key]: value };
        try {
            telaInput(withTelaPresetDefaults(candidate, preset.defaults), [], [], undefined, {}, family);
            next[key] = value;
            accepted[key] = value;
        } catch { /* Invalid suggestions cannot block an otherwise valid request. */ }
    }
    const report = {
        ...(promptFormat ? { promptFormat } : {}),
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
