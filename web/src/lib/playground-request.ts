export function playgroundBody(
    base: Record<string, unknown>,
    advanced: string,
    options: { cap: string; validateOnly?: boolean; forceValidation?: boolean; telaPreview?: boolean },
): Record<string, unknown> {
    let body = { ...base };
    if (options.cap === "video" && options.telaPreview) body.preview = true;
    if (advanced.trim()) {
        let extra: unknown;
        try { extra = JSON.parse(advanced); }
        catch { throw new Error("原始 JSON 解析失败"); }
        if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("原始 JSON 必须是对象");
        // Spread creates own properties, even if a raw key is named "__proto__".
        body = { ...body, ...extra };
    }
    // A confirmed validation request cannot be turned back into generation by advanced JSON.
    if (options.cap !== "text" && (options.validateOnly || options.forceValidation)) body.dry_run = true;
    return body;
}

export function playgroundRequest(
    body: Record<string, unknown>,
    files: ReadonlyArray<readonly [string, File]>,
    prompt: string,
    headers: Record<string, string>,
): RequestInit {
    if (!files.length) return { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
    const form = new FormData();
    for (const [key, value] of Object.entries(body)) {
        if (key === "messages") form.append("prompt", prompt);
        else if (key === "params" || key === "overrides" || key === "fields") form.append(key, JSON.stringify(value));
        else form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    for (const [slot, file] of files) form.append(slot, file);
    return { method: "POST", headers, body: form };
}
