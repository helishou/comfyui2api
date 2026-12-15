import assert from "node:assert/strict";
import test from "node:test";

import { applyGraphLinkEdit, applyGraphNodeValueEdit, linkableInputs, listGraphLinks, listGraphNodeValues } from "./graph-links.js";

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

const widgets = (names: string[]) => names.map((name) => ({ name, widget: { name }, link: null }));

test("节点直改值：API 图列出标量、连线槽不给控件、写回 inputs", () => {
    const g = apiGraph();
    const values = listGraphNodeValues(g, { "2": { sampler_name: ["euler", "ddim"] } });
    assert.deepEqual(values["2"].map((v) => v.name), ["seed"], "model/positive 是连线槽，不出现");
    assert.deepEqual(values["4"][0], { name: "text", kind: "text", value: "hi" });

    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "2", inputName: "seed", value: 42 }).changed, true);
    assert.equal((g["2"].inputs as Record<string, unknown>).seed, 42);

    // 连线槽不能改成标量、不存在的输入拒绝且不改图
    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "2", inputName: "model", value: "x" }).changed, false);
    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "2", inputName: "nope", value: 1 }).changed, false);
    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "2", inputName: "seed", value: [1, 2] }).changed, false);
    assert.deepEqual((g["2"].inputs as Record<string, unknown>).model, ["3", 0]);
});

test("节点直改值：UI 图按 widget 顺序定位（含 seed 占位跳过），写回 widgets_values", () => {
    const g = {
        nodes: [
            { id: 24, type: "SamplerCustom", inputs: widgets(["add_noise", "noise_seed", "cfg"]), widgets_values: [true, 7, "randomize", 1] },
            { id: 57, type: "Foo", inputs: [{ name: "text", widget: { name: "text" }, link: 3 }, ...widgets(["seed"])], widgets_values: ["hello", 9, "fixed"] },
        ],
        links: [[3, 1, 0, 57, 0, "STRING"]],
    };
    const values = listGraphNodeValues(g);
    assert.deepEqual(values["24"].map((v) => [v.name, v.kind, v.value]), [
        ["add_noise", "boolean", true],
        ["noise_seed", "number", 7],
        ["cfg", "number", 1],
    ]);
    // text 已连线 → 只剩 seed；seed 后面的 "fixed" 是 control_after_generate 占位，不入列
    assert.deepEqual(values["57"].map((v) => [v.name, v.value]), [["seed", 9]]);

    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "24", inputName: "cfg", value: 2.5 }).changed, true);
    assert.deepEqual((g.nodes[0] as { widgets_values: unknown[] }).widgets_values, [true, 7, "randomize", 2.5]);
    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "57", inputName: "text", value: "x" }).changed, false, "已连线槽拒绝写回");
    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "57", inputName: "seed", value: 11 }).changed, true);
    assert.deepEqual((g.nodes[1] as { widgets_values: unknown[] }).widgets_values, ["hello", 11, "fixed"]);
});

test("节点直改值：UI 图 widgets_values_named 同名键优先且原样写回命名对象", () => {
    const g = {
        nodes: [{
            id: 400, type: "LoraLoaderModelOnly",
            inputs: widgets(["lora_name", "strength_model"]),
            widgets_values: ["a.safetensors", 0.35],
            widgets_values_named: { lora_name: "b.safetensors", strength_model: 0.5 },
        }],
        links: [],
    };
    const values = listGraphNodeValues(g);
    assert.deepEqual(values["400"].map((v) => [v.name, v.value]), [["lora_name", "b.safetensors"], ["strength_model", 0.5]]);
    assert.equal(applyGraphNodeValueEdit(g, { nodeId: "400", inputName: "strength_model", value: 0.8 }).changed, true);
    assert.equal((g.nodes[0].widgets_values_named as Record<string, unknown>).strength_model, 0.8);
    assert.deepEqual(g.nodes[0].widgets_values, ["a.safetensors", 0.35], "命名值优先路径不改数组");
});
