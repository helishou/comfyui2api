import type { ModelCapability, TelaPreset, WorkflowSummary } from "../api.js";

export type LibraryEngine = "all" | "comfyui" | "tela";
export type LibraryCapability = "all" | ModelCapability;
export type SourceListState = "pending" | "ready" | "error";
export type LibraryEntry =
    | { kind: "source"; key: string; source: WorkflowSummary; preset?: TelaPreset }
    | { kind: "preset"; key: string; preset: TelaPreset; source?: WorkflowSummary };

export function sourceCapability(source: WorkflowSummary): ModelCapability {
    return source.capability ?? "workflow";
}

export function filterWorkflowLibrary(
    sources: WorkflowSummary[],
    presets: TelaPreset[],
    { engine, capability, keyword }: { engine: LibraryEngine; capability: LibraryCapability; keyword: string },
): LibraryEntry[] {
    const query = keyword.trim().toLowerCase();
    const matches = (...values: Array<string | undefined>) => !query || values.some(value => value?.toLowerCase().includes(query));
    const matchesCap = (value: ModelCapability) => capability === "all" || capability === value;
    const matchesSource = (source: WorkflowSummary) => matches(source.name, source.title);
    const matchesPreset = (preset: TelaPreset, source?: WorkflowSummary) =>
        engine !== "comfyui" && matchesCap("video") && matches(preset.id, preset.title, preset.sourceWorkflow, source?.title);
    const sourceByName = new Map(sources.map(source => [source.name, source]));
    // The existing API guarantees one snapshot per exact source name. Never join on the display title.
    const presetBySource = new Map(presets.map(preset => [preset.sourceWorkflow, preset]));
    const folded = new Set<string>();
    const entries: LibraryEntry[] = [];

    if (engine !== "tela") {
        for (const source of sources) {
            if (!matchesCap(sourceCapability(source)) || !matchesSource(source)) continue;
            const preset = presetBySource.get(source.name);
            const attached = preset && matchesPreset(preset, source) ? preset : undefined;
            if (attached) folded.add(attached.id);
            entries.push({ kind: "source", key: `source:${source.name}`, source, preset: attached });
        }
    }

    for (const preset of presets) {
        if (folded.has(preset.id)) continue;
        const source = sourceByName.get(preset.sourceWorkflow);
        if (matchesPreset(preset, source)) entries.push({ kind: "preset", key: `preset:${preset.id}`, preset, source });
    }

    return entries;
}

export function workflowLibraryTotals(entries: LibraryEntry[]) {
    let originals = 0;
    let presets = 0;
    for (const row of entries) {
        if (row.kind === "source") originals += 1;
        if (row.preset) presets += 1;
    }
    return { originals, presets };
}

export function selectedOriginals(entries: LibraryEntry[], selected: readonly string[]) {
    const keys = new Set(selected);
    return entries.flatMap(row => row.kind === "source" && keys.has(row.key) ? [row.source.name] : []);
}

export function telaSourceLabel(source: WorkflowSummary | undefined, sourceState: SourceListState) {
    if (source) return "原工作流";
    return sourceState === "ready" ? "原工作流已移除"
        : sourceState === "error" ? "原工作流状态未知" : "正在检查原工作流";
}

export function telaPresetAvailability(preset: TelaPreset, enabled: boolean) {
    if (!enabled) return "未配置 Tela 服务";
    // An explicitly empty LoRA stack is valid; absent means the preset predates verified conversion.
    if (preset.loras === undefined) return "需重新转换";
    if (!preset.checkpoint) return "待绑定模型";
    return undefined;
}
