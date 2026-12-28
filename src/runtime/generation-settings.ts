const SETTING = /^(?:prompt|negative(?:Prompt|_prompt)|seed|noise_?seed|steps|inference_?steps|num_?inference_?steps|cfg(?:_?scale)?|guidance(?:_?scale)?|denoise|sampler(?:_?name)?|scheduler|model|checkpoint|size|resolution|width|height|aspect_?ratio|quality|seconds|duration(?:_?ms)?|fps|frame_?rate|frames|num_?frames|count|batch_?size|reference_?count|video_?reference_?count|audio_?reference_?count|first_?frame|last_?frame|audio_?mode|knots|preview|style|style_?template|mode|preset|output_?format|background|strength|temperature|top_?[pk]|lora(?:s|_?strength)?|video_?vae|audio_?vae|text_?encoder|web_?search|speed|long_?edge|layout)$/i;
const PRIVATE_KEY = /api[\s_.-]*key|access.?key|token|secret|password|passwd|authorization|auth|cookie|session|bearer|headers?|credentials?|signature|private.?key|url|path|base64|密钥|口令|密码|令牌|凭据|密碼|憑據/i;
const OPAQUE_FIELD = /^f_/i;
const OMITTED = "[已隐藏]";
export function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function parseRecord(json: string | null | undefined): Record<string, unknown> {
    try { return record(JSON.parse(json ?? "{}")); } catch { return {}; }
}

export function cleanText(value: string): string {
    if (/^\s*(?:data:|\[inline-media:|(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|tmp|var)\/))/i.test(value)) return OMITTED;
    return value
        .replace(/(?:https?|wss?|ftp|file):\/\/\S+/gi, OMITTED)
        .replace(/\bdata:[^\s"\x27<>]+/gi, OMITTED)
        .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, OMITTED)
        .replace(/\b(?:sk[-_][\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, OMITTED)
        .replace(/((?:api[\s_.-]*key|access.?token|client.?secret|password|auth(?:orization)?|cookie|token|secret|密码|令牌|密钥)\s*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1' + OMITTED)
        .slice(0, 12000);
}

function settingValue(value: unknown, depth = 0): unknown {
    if (typeof value === "string") return cleanText(value);
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (Array.isArray(value) && depth < 2) {
        return value.slice(0, 100).map(item => settingValue(item, depth + 1)).filter(item => item !== undefined);
    }
    return undefined;
}

export function safeSettings(value: unknown, custom = false): Record<string, unknown> {
    return Object.fromEntries(Object.entries(record(value))
        .filter(([key]) => !PRIVATE_KEY.test(key) && (custom ? !OPAQUE_FIELD.test(key) && key.length <= 128 : SETTING.test(key)))
        .slice(0, 150)
        .map(([key, raw]) => [cleanText(key), settingValue(raw)])
        .filter(([key, raw]) => key !== OMITTED && raw !== undefined));
}

