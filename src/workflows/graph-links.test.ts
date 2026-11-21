import assert from "node:assert/strict";
import test from "node:test";

import { applyGraphLinkEdit, linkableInputs, listGraphLinks } from "./graph-links.js";

const apiGraph = () => ({
    "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
    "2": { class_type: "KSampler", inputs: { model: ["3", 0], seed: 1, positive: ["4", 0] } },
    "3": { class_type: "CheckpointLoader", inputs: { ckpt_name: "x.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: "hi" } },
});

test("API 图：列出连线、可连输入、删除与新增", () => {
    const g = apiGraph();
    const links = listGraphLinks(g);
    assert.ok(links.some((l) => l.from === "3" && l.to === "2" && l.inputName === "model"));
    assert.ok(links.some((l) => l.from === "4" && l.to === "2" && l.inputName === "positive"));

    // model 已经是连线、seed 是数字常量 → 只有连线槽算可连
    assert.ok(linkableInputs(g, "2").includes("model"));
    assert.ok(linkableInputs(g, "2").includes("positive"));
    assert.equal(linkableInputs(g, "2").includes("seed"), false);

    // 删 model 连线（槽保留为 null，值不再是 [id,slot]）
    assert.equal(applyGraphLinkEdit(g, { op: "remove", from: "3", to: "2", inputName: "model" }).changed, true);
    assert.equal((g["2"].inputs as Record<string, unknown>).model, null);
    assert.equal(listGraphLinks(g).some((l) => l.from === "3"), false);

    // 加回来
    assert.equal(applyGraphLinkEdit(g, { op: "add", from: "3", to: "2", inputName: "model" }).changed, true);
    assert.deepEqual((g["2"].inputs as Record<string, unknown>).model, ["3", 0]);
});

test("API 图：目标槽不存在 / 自连 / 空槽 一律拒绝且不改图", () => {
    const g = apiGraph();
    assert.equal(applyGraphLinkEdit(g, { op: "add", from: "1", to: "2", inputName: "nope" }).changed, false);
    assert.equal(applyGraphLinkEdit(g, { op: "add", from: "2", to: "2", inputName: "seed" }).changed, false);
    assert.equal(applyGraphLinkEdit(g, { op: "add", from: "1", to: "2" }).error?.includes("输入槽"), true);
    assert.deepEqual(g["2"].inputs, apiGraph()["2"].inputs);
});

test("UI 图：links[] 与节点 inputs[].link 同步增删", () => {
    const g = {
        nodes: [
            { id: 1, type: "A", inputs: [] },
            { id: 2, type: "B", inputs: [{ name: "model", type: "MODEL", link: 7, slot_index: 0 }] },
        ],
        links: [[7, 1, 0, 2, 0, "MODEL"]],
    };
    const links = listGraphLinks(g);
    assert.deepEqual(links, [{ key: "link:7", from: "1", to: "2", inputName: "model" }]);
    assert.deepEqual(linkableInputs(g, "2"), ["model"]);

    assert.equal(applyGraphLinkEdit(g, { op: "remove", from: "1", to: "2", inputName: "model" }).changed, true);
    assert.equal((g.links as unknown[]).length, 0);
    assert.equal((g.nodes[1].inputs as Array<Record<string, unknown>>)[0].link, null);

    assert.equal(applyGraphLinkEdit(g, { op: "add", from: "1", to: "2", inputName: "model" }).changed, true);
    assert.equal((g.links as unknown[]).length, 1);
    const added = (g.links as Array<unknown[]>)[0];
    assert.equal((g.nodes[1].inputs as Array<Record<string, unknown>>)[0].link, added[0]);
    assert.ok(Number(added[0]) > 0);

    // 已连的槽不许重复加
    assert.equal(applyGraphLinkEdit(g, { op: "add", from: "1", to: "2", inputName: "model" }).changed, false);
});
