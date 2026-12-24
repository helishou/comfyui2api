import assert from "node:assert/strict";
import test from "node:test";

import { applyDynamicLoras, DYNAMIC_LORA_DEFAULT_STRENGTH, parseDynamicLoras } from "./dynamic-lora.js";
import { findLoraChain } from "./lora-chain.js";

type G = Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>;

const baseGraph = (): G => ({
    nf_model: { class_type: "UNETLoader", inputs: { unet_name: "h3.safetensors" } },
    nf_attn: { class_type: "MiniMaxH3MemoryEfficientSageAttentionPatch", inputs: { model: ["nf_model", 0] } },
    nf_sample: { class_type: "SamplerCustomAdvanced", inputs: { model: ["nf_attn", 0] } },
});

test("parseDynamicLoras 解析名称/强度并兼容别名", () => {
    const parsed = parseDynamicLoras([
        { name: "A.safetensors", strength: 0.75 },
        { lora_name: "B.safetensors", strength_model: 1.35 },
        { file: "C.safetensors", weight: "0.6" },
    ]);
    assert.deepEqual(parsed.loras, [
        { name: "A.safetensors", strength: 0.75 },
        { name: "B.safetensors", strength: 1.35 },
        { name: "C.safetensors", strength: 0.6 },
    ]);
    assert.deepEqual(parsed.warnings, []);
});

test("parseDynamicLoras 坏项跳过、强度跑飞收敛到合法区间", () => {
    const parsed = parseDynamicLoras([
        { name: "", strength: 0.5 },
        { strength: 0.5 },
        { name: "X.safetensors", strength: "abc" },
        { name: "Y.safetensors", strength: -3 },
        { name: "Z.safetensors", strength: 9 },
        "not-an-object",
    ]);
    assert.deepEqual(parsed.loras, [
        { name: "X.safetensors", strength: DYNAMIC_LORA_DEFAULT_STRENGTH },
        { name: "Y.safetensors", strength: 0 },
        { name: "Z.safetensors", strength: 2 },
    ]);
    assert.equal(parsed.warnings.length, 6);
});

test("parseDynamicLoras 接受 JSON 字符串并限制条数", () => {
    const raw = JSON.stringify(Array.from({ length: 20 }, (_, index) => ({ name: `L${index}`, strength: 0.5 })));
    const parsed = parseDynamicLoras(raw);
    assert.equal(parsed.loras.length, 12);
    assert.ok(parsed.warnings.some((item) => item.includes("最多 12 个")));
    assert.deepEqual(parseDynamicLoras("not json").loras, []);
    assert.deepEqual(parseDynamicLoras(undefined).loras, []);
});

test("applyDynamicLoras 从零补链并接回下游，不改入参", () => {
    const graph = baseGraph();
    const loras = [
        { name: "A.safetensors", strength: 0.8 },
        { name: "B.safetensors", strength: 1.35 },
    ];
    const applied = applyDynamicLoras(graph, loras);
    assert.deepEqual(applied.applied, loras);
    assert.deepEqual(applied.nodeIds, ["dyn_lora_1", "dyn_lora_2"]);
    assert.deepEqual(applied.appendedTo, []);
    assert.deepEqual(applied.existingLoraIds, []);
    assert.deepEqual(findLoraChain(applied.workflow as never), [
        { id: "dyn_lora_1", name: "A.safetensors", strength: 0.8 },
        { id: "dyn_lora_2", name: "B.safetensors", strength: 1.35 },
    ]);
    assert.deepEqual((applied.workflow.nf_attn as { inputs: Record<string, unknown> }).inputs!.model, ["dyn_lora_2", 0]);
    assert.equal(graph.dyn_lora_1, undefined);
});

test("applyDynamicLoras 保留原有 LoRA 链，按顺序追加到链尾", () => {
    const graph = baseGraph();
    graph.lora_old = { class_type: "LoraLoaderModelOnly", inputs: { model: ["nf_model", 0], lora_name: "OLD", strength_model: 1 } };
    (graph.nf_attn.inputs as Record<string, unknown>).model = ["lora_old", 0];
    const applied = applyDynamicLoras(graph, [
        { name: "NEW1.safetensors", strength: 0.7 },
        { name: "NEW2.safetensors", strength: 0.6 },
    ]);
    // 原节点原样保留，权重不变
    assert.equal(applied.workflow.lora_old.class_type, "LoraLoaderModelOnly");
    assert.deepEqual((applied.workflow.lora_old as { inputs: Record<string, unknown> }).inputs, { model: ["nf_model", 0], lora_name: "OLD", strength_model: 1 });
    assert.deepEqual(applied.existingLoraIds, ["lora_old"]);
    assert.deepEqual(applied.appendedTo, ["lora_old"]);
    assert.deepEqual(applied.nodeIds, ["dyn_lora_1", "dyn_lora_2"]);
    // 链顺序：原 LoRA → 新 LoRA1 → 新 LoRA2 → 原下游
    assert.deepEqual(findLoraChain(applied.workflow as never), [
        { id: "lora_old", name: "OLD", strength: 1 },
        { id: "dyn_lora_1", name: "NEW1.safetensors", strength: 0.7 },
        { id: "dyn_lora_2", name: "NEW2.safetensors", strength: 0.6 },
    ]);
    assert.deepEqual((applied.workflow.nf_attn as { inputs: Record<string, unknown> }).inputs!.model, ["dyn_lora_2", 0]);
    assert.equal(graph.dyn_lora_1, undefined);
});

test("applyDynamicLoras 空列表原样返回，id 冲突时换前缀", () => {
    const graph = baseGraph();
    assert.equal(applyDynamicLoras(graph, []).workflow, graph);
    graph.dyn_lora_1 = { class_type: "Note", inputs: {} };
    const applied = applyDynamicLoras(graph, [{ name: "A", strength: 0.8 }]);
    assert.deepEqual(applied.nodeIds, ["_dyn_lora_1"]);
    assert.equal(applied.workflow.dyn_lora_1.class_type, "Note");
});

test("applyDynamicLoras 内置槽位节点：追加进节点 LoRA 输入，不插节点", () => {
    const graph: G = {
        nf_v17: {
            class_type: "NanFengH3MultiReferenceGeneratorV17",
            inputs: {
                "启用LoRA": false,
                "LoRA1": "OLD.safetensors", "LoRA1强度": 1, "LoRA1启用": true,
                "LoRA2": "未选择", "LoRA2强度": 0.8, "LoRA2启用": false,
            },
        },
        nf_output: { class_type: "NanFengSaveVideoV3", inputs: { images: ["nf_v17", 0] } },
    };
    const applied = applyDynamicLoras(graph, [
        { name: "NEW.safetensors", strength: 0.7 },
        { name: "OVERFLOW.safetensors", strength: 0.5 },
    ]);
    assert.deepEqual(applied.applied, [{ name: "NEW.safetensors", strength: 0.7 }], "只剩一个空槽位，第二个不放");
    assert.deepEqual(applied.nodeIds, []);
    assert.deepEqual(applied.appendedTo, ["nf_v17"]);
    assert.deepEqual(applied.existingLoraIds, ["nf_v17"]);
    const inputs = (applied.workflow.nf_v17 as { inputs: Record<string, unknown> }).inputs!;
    assert.equal(inputs["LoRA1"], "OLD.safetensors");
    assert.equal(inputs["LoRA2"], "NEW.safetensors");
    assert.equal(inputs["LoRA2强度"], 0.7);
    assert.equal(inputs["LoRA2启用"], true);
    assert.equal(inputs["启用LoRA"], true);
    assert.equal(Object.keys(applied.workflow).length, 2, "不新增节点");
});
