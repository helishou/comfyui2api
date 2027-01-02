const DEFAULT_BUDGET = "auto";

function budget(value: string | undefined, name: string): string {
    const normalized = value?.trim().toLowerCase() || DEFAULT_BUDGET;
    if (!/^(?:auto|[1-9]\d*(?:\.\d+)?(?:gb|mb))$/.test(normalized)) {
        throw new Error(`${name} 必须是 auto 或带单位的正数预算`);
    }
    return normalized;
}

export function sharedTelaBudgets(env: NodeJS.ProcessEnv = process.env) {
    return {
        vramBudget: budget(env.COMFYUI2API_TELA_VRAM_BUDGET, "Tela 显存预算"),
        ramBudget: budget(env.COMFYUI2API_TELA_RAM_BUDGET, "Tela 内存预算"),
    };
}

export function sharedTelaBudgetArgs(env: NodeJS.ProcessEnv = process.env): string[] {
    const budgets = sharedTelaBudgets(env);
    return ["--vram-budget", budgets.vramBudget, "--ram-budget", budgets.ramBudget];
}

/** Override per-launch legacy budget flags so H3 and MAGI always share one budget. */
export function withSharedTelaBudgetArgs(args: string[], env: NodeJS.ProcessEnv = process.env): string[] {
    const filtered: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--vram-budget" || arg === "--ram-budget") { i++; continue; }
        if (arg.startsWith("--vram-budget=") || arg.startsWith("--ram-budget=")) continue;
        filtered.push(arg);
    }
    return [...filtered, ...sharedTelaBudgetArgs(env)];
}
