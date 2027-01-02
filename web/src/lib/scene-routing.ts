import type { InputScenario, ModelCapability, WorkflowSummary } from "../api.js";

// Omitting a route key means "use the primary workflow", not "disable this route".
export const UNSUPPORTED_ROUTE = "__unsupported__";
type Candidate = Pick<WorkflowSummary, "name" | "title" | "capability" | "imageInputCounts">;
type Option = { value: string; label: string; disabled?: boolean };

export function shortWorkflowName(name: string) {
    return name.replace(/^custom\//, "").replace(/\.json$/i, "");
}

export function workflowLabel(item: Pick<Candidate, "name" | "title">) {
    // Tela 预设 ID 是不透明哈希，下拉里只显示预设标题，不把哈希拼进标签。
    if (/^tela-(?:h3|magi2)-preset-/.test(item.name)) return item.title || item.name;
    const short = shortWorkflowName(item.name);
    return item.title && item.title !== item.name && item.title !== short ? `${item.title} · ${short}` : short;
}

function matchesCount(count: number, scenario: InputScenario) {
    return Number.isInteger(count) && (scenario === "text" ? count === 0 : scenario === "single" ? count === 1 : count >= 2);
}

function countLabel(counts: number[]) {
    const sorted = [...new Set(counts)].sort((a, b) => a - b);
    const ranges: string[] = [];
    for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i];
        let end = start;
        while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i];
        ranges.push(start === end ? String(start) : `${start}–${end}`);
    }
    return ranges.join("、");
}

/** Keep unknown output kinds (e.g. ShowText is classified as generic) available only
 * when the image-count contract actually matches, with an explicit uncertainty label. */
export function scenarioChoices(workflows: Candidate[], scenario: InputScenario, capability?: ModelCapability, current?: string | null) {
    const options: Option[] = [{ value: UNSUPPORTED_ROUTE, label: "不设置工作流" }];
    const unverified: Option[] = [];
    let unknownInputs = 0;
    let legacy: string | undefined;
    const specificOutput = !!capability && capability !== "workflow";
    for (const item of workflows) {
        const label = workflowLabel(item);
        const counts = item.imageInputCounts;
        const unknownOutput = !item.capability || item.capability === "workflow";
        let reason: string | undefined;
        if (specificOutput && !unknownOutput && item.capability !== capability) {
            reason = "输出类型与模型不符";
        } else if (!Array.isArray(counts)) {
            reason = "参考图能力未知";
            unknownInputs++;
        } else if (!counts.some(n => matchesCount(n, scenario))) {
            reason = counts.length ? `仅支持 ${countLabel(counts)} 张参考图` : "没有可用的参考图张数";
        }
        if (reason) {
            if (item.name === current) legacy = reason;
            continue;
        }
        const note = scenario === "multi" ? ` · 可用 ${countLabel(counts!.filter(n => matchesCount(n, scenario)))} 张` : "";
        const option = { value: item.name, label: label + note };
        if (specificOutput && unknownOutput) unverified.push({ ...option, label: option.label + " · 输出待核实" });
        else options.push(option);
    }
    const compatible = options.length - 1;
    options.push(...unverified);
    if (current && current !== UNSUPPORTED_ROUTE && !options.some(option => option.value === current)) {
        const item = workflows.find(w => w.name === current);
        legacy ??= "工作流已不在库中";
        options.push({ value: current, label: (item ? workflowLabel(item) : current) + " · 原配置", disabled: true });
    }
    return { options, compatible, unknownOutputs: unverified.length, unknownInputs, legacy };
}

/** A new model should not start with three identical routes unless all three really fit. */
export function initialSceneRoutes(selected: Candidate[]): Record<InputScenario, string> {
    const cap = selected[0]?.capability;
    const first = (scenario: InputScenario) => {
        const choices = scenarioChoices(selected, scenario, cap);
        return choices.compatible ? choices.options[1].value : UNSUPPORTED_ROUTE;
    };
    return { text: first("text"), single: first("single"), multi: first("multi") };
}
