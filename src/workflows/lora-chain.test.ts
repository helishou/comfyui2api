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

const nativeGraph = () => ({
    nf_v17: {
        class_type: "NanFengH3MultiReferenceGeneratorV17",
        inputs: {
            "模型": "H3\\南风H3.safetensors",
            "启用LoRA": false,
            "LoRA1": "未选择", "LoRA1强度": 1, "LoRA1启用": false,
            "LoRA2": "未选择", "LoRA2强度": 0.8, "LoRA2启用": false,
            "LoRA3": "未选择", "LoRA3强度": 5, "LoRA3启用": false,
        },
    },
    nf_output: { class_type: "NanFengSaveVideoV3", inputs: { images: ["nf_v17", 0] } },
}) as Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>;

test("内置槽位节点：setLoraChain 写进 LoRA1~LoRA3 输入，不插 LoraLoader 节点", () => {
    const g = nativeGraph();
    const out = setLoraChain(g, [
        { name: "dmad_minimax_h3_8step_full_critic_comfyui.safetensors", strength: 1 },
        { name: "B.safetensors", strength: 0.8 },
    ]);
    assert.equal(Object.keys(out).length, 2, "不新增节点");
    const inputs = out.nf_v17.inputs!;
    assert.equal(inputs["LoRA1"], "dmad_minimax_h3_8step_full_critic_comfyui.safetensors");
    assert.equal(inputs["LoRA1强度"], 1);
    assert.equal(inputs["LoRA1启用"], true);
    assert.equal(inputs["LoRA2"], "B.safetensors");
    assert.equal(inputs["LoRA2强度"], 0.8);
    assert.equal(inputs["LoRA2启用"], true);
    assert.equal(inputs["LoRA3"], "未选择");
    assert.equal(inputs["LoRA3启用"], false);
    assert.equal(inputs["启用LoRA"], true);
    // 不改入参
    assert.equal(g.nf_v17.inputs!["LoRA1"], "未选择");
});

test("内置槽位节点：findLoraChain 只读已选文件，setLoraChain 清空退回占位", () => {
    const g = nativeGraph();
    assert.deepEqual(findLoraChain(g), []);
    const filled = setLoraChain(g, [{ name: "A.safetensors", strength: 0.6 }]);
    assert.deepEqual(findLoraChain(filled), [{ id: "nf_v17", name: "A.safetensors", strength: 0.6 }]);
    const cleared = setLoraChain(filled, []);
    assert.equal(cleared.nf_v17.inputs!["LoRA1"], "未选择");
    assert.equal(cleared.nf_v17.inputs!["LoRA1启用"], false);
    assert.equal(cleared.nf_v17.inputs!["启用LoRA"], false);
    assert.deepEqual(findLoraChain(cleared), []);
});

test("内置槽位节点：超过槽位上限报错", () => {
    const g = nativeGraph();
    assert.throws(
        () => setLoraChain(g, [1, 2, 3, 4].map((i) => ({ name: `L${i}.safetensors`, strength: 1 }))),
        /内置 LoRA 槽位只有 3 个/,
    );
});
