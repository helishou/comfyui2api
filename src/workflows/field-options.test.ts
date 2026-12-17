import assert from "node:assert/strict";
import test from "node:test";
import { readFieldOptions } from "./field-options.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EnginePersistence } from "../contracts.js";
import { setEngineDirs } from "../dirs.js";
import { WorkflowStore } from "./store.js";

test("restores legacy strings; unknown option shapes cannot crash a renderer", () => {
    assert.deepEqual(readFieldOptions(" alpha, beta, , gamma "), ["alpha", "beta", "gamma"]);
    assert.deepEqual(readFieldOptions("only-one"), ["only-one"]);
    for (const value of [undefined, null, {}, { length: 1 }, false, 3, "", '{"a":1}', "[invalid"]) {
        assert.deepEqual(readFieldOptions(value), []);
    }
});

test("retains order, numeric COMBO values, empty sentinels and exact strings", () => {
    const choices = ["", 0, "0", "a, b", " with spaces "];
    const mixed = [...choices, NaN, Infinity, null, {}, [], false];
    assert.deepEqual(readFieldOptions(mixed), choices);
    assert.deepEqual(readFieldOptions(readFieldOptions(mixed)), choices);
    assert.equal(mixed.length, 11);
});

test("WorkflowStore tolerates older sidecars and persists normalized options only on save", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comfy-field-options-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    setEngineDirs({ dataDir: dir, mediaDir: dir, workflowsDir: dir, mediaToolsDir: "" });
    const name = "fixture.json";
    const sidecar = path.join(dir, name + ".config.json");
    const old = JSON.stringify({
        title: "fixture", backend: "", operation: "", description: "",
        fields: [
            { id: "model", node: "1", input: "model", type: "dropdown", options: "alpha, beta" },
            { id: "sampler", node: "2", input: "sampler", type: "dropdown", options: { bad: true } },
            { id: "steps", node: "3", input: "steps", type: "dropdown", options: [0, 2] },
        ],
    });
    let storedFields: string | undefined;
    const store = new WorkflowStore({
        getWorkflowConfig: () => undefined,
        upsertWorkflowConfig: (_name: string, row: { fieldsJson: string }) => { storedFields = row.fieldsJson; },
    } as unknown as EnginePersistence);
    await fs.writeFile(path.join(dir, name), "{}");
    await fs.writeFile(sidecar, old);
    const read = store.getConfig(name)!;
    assert.deepEqual(read.fields.map((field) => field.options), [["alpha", "beta"], [], [0, 2]]);
    assert.equal(await fs.readFile(sidecar, "utf8"), old);
    assert.equal(storedFields, undefined);
    await store.saveConfig(name, JSON.parse(old));
    assert.deepEqual(JSON.parse(storedFields!).map((field: { options: unknown }) => field.options), [["alpha", "beta"], [], [0, 2]]);
    assert.deepEqual(store.getConfig(name), read);
});
