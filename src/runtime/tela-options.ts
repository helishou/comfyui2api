export const TELA_SAMPLERS = ["lcm", "euler", "piflow", "res_2s", "euler_ancestral", "res_multistep", "dpmpp_2m", "dpmpp_2m_sde", "er_sde", "dpmpp_3m_sde"] as const;
/** Shared request/Playground size grammar; never silently round dimensions. */
export function isTelaSize(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{1,3}x[1-9]\d{1,3}$/.test(value)
        && value.split("x").every(part => Number(part) % 32 === 0);
}
export type TelaFrame = "first_frame" | "last_frame";
export function normalizeTelaKnots(raw: unknown): string | undefined {
    if (typeof raw !== "string" || raw.length > 4096) return;
    const parts = raw.split(",").map(s => s.trim());
    if (parts.length < 2 || parts.length > 101 || !parts.every(s => /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(s))) return;
    const values = parts.map(Number), asFloat = values.map(Math.fround);
    if (values[0] !== 1 || values.at(-1) !== 0 || !asFloat.every((n,i) => n >= 0 && n <= 1 && (!i || n < asFloat[i-1]))) return;
    return values.join(",");
}
