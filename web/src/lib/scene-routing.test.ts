import { test } from "node:test";
import assert from "node:assert/strict";
import { initialSceneRoutes, scenarioChoices, UNSUPPORTED_ROUTE } from "./scene-routing.js";
import type { InputScenario, ModelCapability } from "../api.js";

const wf = (name: string, imageInputCounts?: number[], capability: ModelCapability = "video") =>
    ({ name, title: "重名", imageInputCounts, capability });
const all = [
    wf("no", [0]), wf("one", [1]), wf("two", [2]), wf("gaps", [0, 3, 5, 6]), wf("any", [0, 1, 2]),
    wf("picture", [0, 1, 2], "image"), wf("text-like", [0], "workflow"), wf("unknown"), wf("none", []),
];
const candidates = (scenario: InputScenario, cap: ModelCapability = "video") =>
    scenarioChoices(all, scenario, cap).options.filter(o => o.value !== UNSUPPORTED_ROUTE && !o.disabled);

test("each scene filters exact supported counts and the selected model output; multi states its finite capacity", () => {
    assert.deepEqual(candidates("text").map(o => o.value), ["no", "gaps", "any", "text-like"]);
    assert.deepEqual(candidates("single").map(o => o.value), ["one", "any"]);
    assert.deepEqual(candidates("multi").map(o => o.value), ["two", "gaps", "any"]);
    assert.match(candidates("multi")[1].label, /3、5–6 张/);
    assert.deepEqual(candidates("multi", "image").map(o => o.value), ["picture"]);
    assert.equal(scenarioChoices(all, "text", "video").unknownInputs, 1);
});

test("unrecognized outputs remain visibly unverified for text models, never guessed from file names", () => {
    assert.deepEqual(candidates("text", "text").map(o => o.value), ["text-like"]);
    assert.match(candidates("text", "text")[0].label, /输出待核实/);
    assert.equal(scenarioChoices(all, "text", "text").compatible, 0);
    assert.equal(scenarioChoices(all, "text", "text").unknownOutputs, 1);
    assert.equal(scenarioChoices(all, "single", "text").options.length, 1);
});

test("unavailable legacy bindings remain visible without becoming new choices; clearing always encodes unsupported", () => {
    for (const [name, reason] of [["removed", /不在库/], ["unknown", /能力未知/], ["picture", /输出类型/], ["two", /仅支持 2 张/], ["none", /没有可用/]] as const) {
        const result = scenarioChoices(all, "text", "video", name);
        assert.match(result.legacy ?? "", reason);
        assert.equal(result.options.find(o => o.value === name)?.disabled, true);
        assert.equal(result.options[0].value, UNSUPPORTED_ROUTE);
        assert.equal(result.options.filter(o => o.value === name).length, 1);
    }
    assert.equal(scenarioChoices(all, "text", "video", "no").legacy, undefined);
    assert.equal(scenarioChoices([], "single", "video", UNSUPPORTED_ROUTE).legacy, undefined);
});

test("new manual models start with compatible selected routes instead of assigning the first to all scenes", () => {
    assert.deepEqual(initialSceneRoutes([all[1], all[5], all[0], all[2]]), { text: "no", single: "one", multi: "two" });
    assert.deepEqual(initialSceneRoutes([all[1]]), { text: UNSUPPORTED_ROUTE, single: "one", multi: UNSUPPORTED_ROUTE });
    assert.deepEqual(initialSceneRoutes([all[7]]), { text: UNSUPPORTED_ROUTE, single: UNSUPPORTED_ROUTE, multi: UNSUPPORTED_ROUTE });
});
