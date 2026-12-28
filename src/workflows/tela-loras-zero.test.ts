import assert from "node:assert/strict";
import test from "node:test";
import { readTelaLoraStack, telaLoraOptions } from "./tela-loras.js";
test("zero LoRA is saved and reloadable but never emitted upstream; empty active stack clears defaults",()=>{
    const all=[{file:"off.safetensors",strength:0},{file:"first.safetensors",strength:0.5},{file:"second.safetensors",strength:-0.2}];
    assert.deepEqual(readTelaLoraStack(all),all);
    assert.deepEqual(telaLoraOptions(all),["lora=none","lora=first.safetensors:0.5:branch","lora=second.safetensors:-0.2:branch"]);
    assert.deepEqual(telaLoraOptions([all[0]]),["lora=none"]);
    assert.equal(readTelaLoraStack([{file:"../file.safetensors",strength:0}]),undefined);
    assert.equal(readTelaLoraStack([{file:"item.safetensors",strength:Infinity}]),undefined);
    assert.equal(readTelaLoraStack([all[0],{...all[0],strength:1}]),undefined);
});
