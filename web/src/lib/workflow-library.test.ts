import assert from "node:assert/strict";
import test from "node:test";

import type { TelaPreset, WorkflowSummary } from "../api.js";
import {
    filterWorkflowLibrary, selectedEntries, telaPresetAvailability, telaSourceLabel, workflowLibraryTotals,
} from "./workflow-library.js";

const first: WorkflowSummary = { name: "a/shared.json", title: "同名工作流", capability: "video", config: null };
const sameTitle: WorkflowSummary = { name: "b/shared.json", title: "同名工作流", capability: "image", config: null };
const makePreset = (id: string, sourceWorkflow: string): TelaPreset => ({
    id, sourceWorkflow, title: "旧标题 · Tela", defaults: {}, loras: [], checkpoint: "installed",
    createdAt: "", updatedAt: "",
});
const preset = makePreset("tela-h3-preset-001", first.name);
const orphan = makePreset("tela-h3-preset-002", "deleted.json");
const query = { engine: "all", capability: "all", keyword: "" } as const;

test("default shows each saved preset as a separate row next to its exact source and retains orphans", () => {
    const rows = filterWorkflowLibrary([first, sameTitle], [preset, orphan], query);
    assert.deepEqual(rows.map(row => [row.kind, row.source?.name, row.kind === "preset" ? row.preset.id : undefined]), [
        ["source", first.name, undefined], ["preset", first.name, preset.id], ["source", sameTitle.name, undefined], ["preset", undefined, orphan.id],
    ]);
    assert.deepEqual(workflowLibraryTotals(rows), { originals: 2, presets: 2 });
});

test("engine and media capability are independent filters", () => {
    const sources = [first, sameTitle];
    const presets = [preset, orphan, makePreset("other", sameTitle.name)];
    const video = filterWorkflowLibrary(sources, presets, { ...query, capability: "video" });
    assert.deepEqual(workflowLibraryTotals(video), { originals: 1, presets: 3 });
    const image = filterWorkflowLibrary(sources, presets, { ...query, capability: "image" });
    assert.deepEqual(workflowLibraryTotals(image), { originals: 1, presets: 0 });
    assert.equal(filterWorkflowLibrary(sources, presets, { ...query, engine: "tela" }).length, 3);
    assert.equal(filterWorkflowLibrary(sources, presets, { ...query, engine: "comfyui" }).length, 2);
    const unclassified = { ...first, capability: undefined };
    assert.equal(filterWorkflowLibrary([unclassified], [], { ...query, capability: "workflow" }).length, 1);
});

test("original names, current titles, preset titles and exact/partial model IDs can be found", () => {
    for (const word of ["a/shared", "同名", "旧标题", "PRESET-001", preset.id]) {
        const rows = filterWorkflowLibrary([first], [preset], { ...query, keyword: word });
        assert.equal(rows.filter(row => row.kind === "preset" && row.preset.id === preset.id).length, 1);
    }
    const rows = filterWorkflowLibrary([first, sameTitle], [preset, orphan], { ...query, keyword: "preset-001" });
    assert.deepEqual(rows.map(row => row.kind), ["preset"]);
});

test("bulk selection keeps both originals and Tela presets", () => {
    const rows = filterWorkflowLibrary([first], [preset, orphan], query);
    assert.deepEqual(selectedEntries(rows, [`source:${first.name}`, `preset:${orphan.id}`, "source:hidden.json"]).map(row => row.key),
        [`source:${first.name}`, `preset:${orphan.id}`]);
    assert.deepEqual(selectedEntries(rows, [`preset:${orphan.id}`]).map(row => row.key), [`preset:${orphan.id}`]);
});

test("source lookup states and execution readiness remain separate", () => {
    assert.equal(telaSourceLabel(undefined, "pending"), "正在检查原工作流");
    assert.equal(telaSourceLabel(undefined, "error"), "原工作流状态未知");
    assert.equal(telaSourceLabel(undefined, "ready"), "原工作流已移除");
    assert.equal(telaPresetAvailability(orphan, true), undefined);
    assert.equal(telaPresetAvailability(orphan, false), "未配置 Tela 服务");
    assert.equal(telaPresetAvailability({ ...preset, loras: undefined }, true), "需重新转换");
    assert.equal(telaPresetAvailability({ ...preset, checkpoint: undefined }, true), "待绑定模型");
});
