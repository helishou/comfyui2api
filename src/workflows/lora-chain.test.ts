import assert from "node:assert/strict";
import test from "node:test";

import { findLoraChain, setLoraChain, type LoraSlot } from "./lora-chain.js";

const baseGraph = () => ({
    nf_model: { class_type: "UNETLoader", inputs: { unet_name: "h3.safetensors" } },
    nf_attn: { class_type: "MiniMaxH3MemoryEfficientSageAttentionPatch", inputs: { model: ["nf_model", 0] } },
    nf_sample: { class_type: "SamplerCustomAdvanced", inputs: { model: ["nf_attn", 0] } },
}) as Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>;

test("findLoraChain 读出链顺序/文件/权重", () => {
    const g = baseGraph();
    g.lora_1 = { class_type: "LoraLoaderModelOnly", inputs: { model: ["nf_model", 0], lora_name: "A.safetensors", strength_model: 1 } };
    g.lora_2 = { class_type: "LoraLoaderModelOnly", inputs: { model: ["lora_1", 0], lora_name: "B.safetensors", strength_model: 1.35 } };
    g.nf_attn.inputs!.model = ["lora_2", 0];
    assert.deepEqual(findLoraChain(g), [
        { id: "lora_1", name: "A.safetensors", strength: 1 },
        { id: "lora_2", name: "B.safetensors", strength: 1.35 },
    ]);
});

test("setLoraChain 从零插入两级 LoRA 并接回下游", () => {
    const g = baseGraph();
    const slots: LoraSlot[] = [
        { name: "DANCE.safetensors", strength: 1 },
        { name: "卡点.safetensors", strength: 1.35 },
    ];
    const out = setLoraChain(g, slots);
    assert.equal(out.lora_mgr_1.class_type, "LoraLoaderModelOnly");
    assert.deepEqual(out.lora_mgr_1.inputs!.model, ["nf_model", 0]);
    assert.equal(out.lora_mgr_1.inputs!.lora_name, "DANCE.safetensors");
    assert.deepEqual(out.lora_mgr_2.inputs!.model, ["lora_mgr_1", 0]);
    assert.equal(out.lora_mgr_2.inputs!.strength_model, 1.35);
    assert.deepEqual(out.nf_attn.inputs!.model, ["lora_mgr_2", 0]);
    // 不改入参
    assert.equal(g.lora_mgr_1, undefined);
});

test("setLoraChain 改已有链的权重不新增节点数", () => {
    const g = baseGraph();
    g.lora_old = { class_type: "LoraLoaderModelOnly", inputs: { model: ["nf_model", 0], lora_name: "X.safetensors", strength_model: 1 } };
    g.nf_attn.inputs!.model = ["lora_old", 0];
    const out = setLoraChain(g, [{ name: "X.safetensors", strength: 0.8 }]);
    assert.equal(Object.keys(out).filter((id) => id.startsWith("lora_")).length, 1);
    assert.equal(out.lora_mgr_1.inputs!.strength_model, 0.8);
    assert.deepEqual(out.nf_attn.inputs!.model, ["lora_mgr_1", 0]);
});

test("setLoraChain 空槽位删除全部 LoRA 并接回源", () => {
    const g = baseGraph();
    g.lora_old = { class_type: "LoraLoaderModelOnly", inputs: { model: ["nf_model", 0], lora_name: "X.safetensors", strength_model: 1 } };
    g.nf_attn.inputs!.model = ["lora_old", 0];
    const out = setLoraChain(g, []);
    assert.equal(out.lora_old, undefined);
    assert.deepEqual(out.nf_attn.inputs!.model, ["nf_model", 0]);
});

test("setLoraChain 多下游消费者都接到链末端", () => {
    const g = baseGraph();
    g.nf_extra = { class_type: "PreviewAny", inputs: { model: ["nf_model", 0] } };
    const out = setLoraChain(g, [{ name: "A.safetensors", strength: 1 }]);
    assert.deepEqual(out.nf_attn.inputs!.model, ["lora_mgr_1", 0]);
    assert.deepEqual(out.nf_extra.inputs!.model, ["lora_mgr_1", 0]);
});
