import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionRoute } from "../api.js";
import { executionRouteDestinations } from "./execution-route-location.js";

const route = (values: Partial<ExecutionRoute> = {}): ExecutionRoute => ({
    version: 1, requestedModel: "model", workflowId: "custom/原工作流.json", engine: "comfyui",
    scenario: "multi", requestedScenario: "multi", referenceCount: 4, match: "direct", ...values,
});
const preset = "tela-h3-preset-f459dfee6de546d0d6344481";
const path = "/library?engine=tela&preset=" + preset;

test("direct Tela preset uses its exact detail for both links, never source workflow title", () => {
    assert.deepEqual(executionRouteDestinations(route({
        requestedModel: preset, workflowId: preset, sourceWorkflow: "custom/旧源流.json",
        engine: "tela", workflowTitle: "海螺H3", match: "direct",
    })), { model: path, workflow: path });
});

test("registered models including omni and scene routing retain their model ID over names and aliases", () => {
    for (const match of ["llm", "scene"] as const) {
        const result = executionRouteDestinations(route({
            requestedModel: "old alias", modelName: "同名", modelId: "m-retired&token=ignored",
            engine: "tela", workflowId: preset, match,
        }));
        assert.equal(result.workflow, path);
        const url = new URL(result.model!, "https://engine.test");
        assert.equal(url.pathname, "/models");
        assert.deepEqual([...url.searchParams], [["model", "m-retired&token=ignored"]]);
    }
});

test("ComfyUI / RunningHub navigate to exact filename, preserving unicode, query and slash encoding", () => {
    for (const engine of ["comfyui", "runninghub"] as const) {
        const id = "custom/原流 #百分比%.json";
        const result = executionRouteDestinations(route({ engine, workflowId: id }));
        assert.equal(result.model, "/w/" + encodeURIComponent(id));
        assert.equal(result.workflow, result.model);
    }
});

test("native Tela is shown in its own details, not remapped onto a preset or other model", () => {
    const result = executionRouteDestinations(route({ requestedModel: "tela-h3", workflowId: "tela-h3", engine: "tela" }));
    assert.deepEqual(result, { model: "/models?native=tela-h3", workflow: "/models?native=tela-h3" });
});

test("historical unproven model is not guessed or linked to the subflow", () => {
    const result = executionRouteDestinations(route({ requestedModel: "old name", match: "scene" }));
    assert.equal(result.model, undefined);
    assert.ok(result.workflow);
    assert.deepEqual(executionRouteDestinations(route({ workflowId: "https://unknown.example/other.json" })), { model: undefined, workflow: undefined });
});
