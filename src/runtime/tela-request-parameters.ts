import { record, safeSettings } from "./generation-settings.js";

// Whitelist wire names, not their dashboard aliases. Never include data URIs, files, URLs,
// headers or base64 payloads, even when reading old/imported SQLite snapshots.
const keys = ["prompt", "prompt-neg", "size", "seconds", "frames", "seed", "steps", "cfg", "sampler",
    "knots", "audio", "model", "options", "preview"] as const;
export function telaRequestParameters(value: unknown): Record<string, unknown> {
    const row = record(value);
    return safeSettings(Object.fromEntries(keys.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]])), true);
}

export type TelaRefOptions = { size?: string; window?: string; prompt_only?: boolean };
export function telaRefOptions(raw: unknown): TelaRefOptions | undefined {
    const { size, window, prompt_only } = record(raw);
    const safe: TelaRefOptions = {};
    if (typeof size === "string" && size.length <= 64 && /^(?:match|max|[0-9]+x[0-9]+|(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)mp)$/i.test(size)) safe.size = size;
    if (typeof window === "string" && window.length <= 512 && /^[w0-9.,\s-]+$/i.test(window)) safe.window = window;
    if (typeof prompt_only === "boolean") safe.prompt_only = prompt_only;
    return Object.keys(safe).length ? safe : undefined;
}
