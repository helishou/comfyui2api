import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeTelaKnots } from "./tela-options.js";

export type TelaScheduleSource = "request" | "launch" | "preset";
export type TelaSchedule = { steps: number; source: TelaScheduleSource };

const stepsFromKnots = (raw: unknown): number | undefined => {
    const knots = normalizeTelaKnots(raw);
    return knots ? knots.split(",").length - 1 : undefined;
};
const stepCount = (raw: unknown): number | undefined => {
    const n = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= 100 ? n : undefined;
};
const argValues = (args: readonly string[], flag: string) => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
        if (args[i] === flag && args[i + 1] !== undefined) out.push(args[++i]);
        else if (args[i].startsWith(flag + "=")) out.push(args[i].slice(flag.length + 1));
    }
    return out;
};
const presetSteps = (file: string): number | undefined => {
    try {
        for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
            const match = /^\s*(knots|steps)\s*=\s*(.+?)\s*$/i.exec(line);
            if (!match) continue;
            const steps = match[1].toLowerCase() === "knots" ? stepsFromKnots(match[2]) : stepCount(match[2]);
            if (steps) return steps;
        }
    } catch { /* Trusted deployment preset may be absent or unreadable. */ }
};
function launchSchedule(env: NodeJS.ProcessEnv): TelaSchedule | undefined {
    let args: unknown;
    try { args = JSON.parse(env.COMFYUI2API_LAUNCH_TELA_ARGS || "[]"); } catch { return; }
    if (!Array.isArray(args) || args.some(v => typeof v !== "string")) return;
    const list = args as string[];
    const knots = argValues(list, "--knots").at(-1);
    const steps = argValues(list, "--steps").at(-1);
    if (knots !== undefined) { const n = stepsFromKnots(knots); if (n) return { steps: n, source: "launch" }; }
    if (steps !== undefined) { const n = stepCount(steps); if (n) return { steps: n, source: "launch" }; }
    const models = argValues(list, "--models").at(-1);
    const exe = env.COMFYUI2API_LAUNCH_TELA_EXE?.trim();
    const roots = [
        exe && path.isAbsolute(exe) ? path.join(path.dirname(exe), "..", "presets") : undefined,
        exe && path.isAbsolute(exe) ? path.join(path.dirname(exe), "presets") : undefined,
        models && path.isAbsolute(models) ? path.join(path.dirname(models), "presets") : undefined,
        models && path.isAbsolute(models) ? path.join(models, "presets") : undefined,
    ].filter((v): v is string => Boolean(v));
    const preset = argValues(list, "--preset").at(-1);
    const name = preset ? preset.endsWith(".txt") ? preset : `${preset}.txt` : "default.txt";
    for (const root of roots) {
        const n = presetSteps(path.isAbsolute(name) ? name : path.join(root, name));
        if (n) return { steps: n, source: "preset" };
    }
    return undefined;
}

/** Resolve the effective sampling step count for recording only. Never alters the
 * submitted Tela request, so an auto-resolved preset keeps its exact sigma schedule.
 * Only trusted deployment launch args and preset files are read. */
export function resolveTelaSchedule(input: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): TelaSchedule | undefined {
    if (input.steps !== undefined) { const n = stepCount(input.steps); if (n) return { steps: n, source: "request" }; }
    if (input.knots !== undefined) { const n = stepsFromKnots(input.knots); if (n) return { steps: n, source: "request" }; }
    return launchSchedule(env);
}
