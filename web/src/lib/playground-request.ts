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

/** Tela presets are routing targets, not standalone /v1/models catalog rows.
 * Determine the same explicit scene route as POST (including single→multi
 * fallback). Ordinary/mixed models must not start preview work on ComfyUI. */
type TelaRouteModel = { driver?: string; routing?: { text?: string | null; single?: string | null; multi?: string | null }; id?: string };
export function playgroundTelaFamily(model: TelaRouteModel | undefined, referenceCount: number, detailFamily?: "h3" | "magi2"): "h3" | "magi2" | undefined {
    if (!model) return;
    const routing = model.routing;
    let target = referenceCount === 0 ? routing?.text : referenceCount === 1 ? routing?.single : routing?.multi;
    if (referenceCount === 1 && target === "__unsupported__") target = routing?.multi;
    if (typeof target === "string" && (target === "tela-magi2" || target.startsWith("tela-magi2-preset-"))) return "magi2";
    if (typeof target === "string" && (target === "tela-h3" || target.startsWith("tela-h3-preset-"))) return "h3";
    if (model.driver === "tela") return detailFamily ?? (model.id?.startsWith("tela-magi2") ? "magi2" : "h3");
}
export function playgroundTelaRoute(model: TelaRouteModel | undefined, referenceCount: number): boolean {
    return playgroundTelaFamily(model, referenceCount) !== undefined;
}
