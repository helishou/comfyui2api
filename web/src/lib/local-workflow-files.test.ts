import assert from "node:assert/strict";
import test from "node:test";

import { filterLocalWorkflowFiles, localWorkflowKey, type LocalWorkflowFile } from "./local-workflow-files.js";

const file = (instance: string, relativePath: string): LocalWorkflowFile => ({
    instance, relativePath, name: relativePath.split("/").at(-1)!, ui: true, bytes: 4096, modifiedAt: 0,
});

test("search spans the full inventory and disambiguates identical paths across instances", () => {
    const path = "归档/EP10/重绘.json";
    const first = file("GPU-1", path);
    const second = file("GPU-2", path);
    const inventory = [...Array.from({ length: 120 }, (_, i) => file("CPU", `other/${i}.json`)), first, second];
    assert.deepEqual(filterLocalWorkflowFiles(inventory, "重绘"), [first, second]);
    const found = filterLocalWorkflowFiles(inventory, " ep10\\重绘   gpu-2 ");
    assert.equal(found.length, 1);
    assert.equal(found[0], second, "the exact API record, not normalized display text, is passed to import");
    assert.deepEqual([found[0].instance, found[0].relativePath], ["GPU-2", path]);
});

test("search retains original order, supports Unicode-equivalent names and an empty query", () => {
    const files = [file("beta", "Café/scene.JSON"), file("beta", "scene2.json")];
    assert.equal(filterLocalWorkflowFiles(files, "  "), files);
    assert.deepEqual(filterLocalWorkflowFiles(files, "CAFE\u0301"), [files[0]]);
    assert.deepEqual(filterLocalWorkflowFiles(files, "SCENE beta"), files);
    assert.deepEqual(filterLocalWorkflowFiles(files, "no such file"), []);
});

test("file keys use the instance and the entire unmodified relative path", () => {
    assert.notEqual(localWorkflowKey(file("a::b", "c")), localWorkflowKey(file("a", "b::c")));
    assert.notEqual(localWorkflowKey(file("gpu", "x/file.json")), localWorkflowKey(file("gpu", "y/file.json")));
    assert.notEqual(localWorkflowKey(file("gpu1", "f.json")), localWorkflowKey(file("gpu2", "f.json")));
});
