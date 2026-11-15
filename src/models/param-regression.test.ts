import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { capturePromptSnapshot } from "./param-harness.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(fs.readFileSync(path.join(HERE, "testdata", "model-param-snapshot.json"), "utf8")) as Record<string, unknown>;

function graphOf(snapshot: Record<string, unknown>, scenario: string): Record<string, { inputs?: Record<string, unknown> }> {
    const entries = snapshot[scenario];
    assert.ok(Array.isArray(entries) && entries.length, `${scenario} 必须真的提交了一次 /prompt`);
    const first = entries[0] as { prompt?: Record<string, { inputs?: Record<string, unknown> }> };
    assert.ok(first.prompt, `${scenario} 的记录里要有 prompt 图`);
    return first.prompt;
}

test("迁移回归：模型层改成多对多后，四个场景送进 ComfyUI 的图逐字不变", async () => {
    const snapshot = await capturePromptSnapshot();
    assert.deepEqual(
        snapshot,
        golden,
        "迁移前后 /prompt 入参必须完全一致；不一致说明模型解析改变了实际执行的工作流或参数",
    );
});

test("多对一：两个模型共用同一工作流，参数覆盖只影响自己被覆盖的字段", async () => {
    const withTwin = await capturePromptSnapshot({
        setupModels: async (base, call) => {
            // 在同一张 t2i 图上再建一个"低步数"模型，只覆盖 seed
            const created = await call("/api/models", {
                method: "POST",
                body: JSON.stringify({
                    name: "t2i-fast.json",
                    workflows: ["custom/t2i.json"],
                    routing: { text: "custom/t2i.json", single: "custom/t2i.json", multi: "custom/t2i.json" },
                    params: { text: { seed: 999 } },
                }),
            });
            assert.equal(created.status, 201);
        },
        cases: [
            {
                name: "默认模型",
                call: async (base) => {
                    await fetch(`${base}/v1/images/generations`, {
                        method: "POST",
                        headers: { "content-type": "application/json", authorization: "Bearer t" },
                        body: JSON.stringify({ model: "custom/t2i.json", prompt: "一只猫" }),
                    });
                },
            },
            {
                name: "同工作流的另一个模型",
                call: async (base) => {
                    await fetch(`${base}/v1/images/generations`, {
                        method: "POST",
                        headers: { "content-type": "application/json", authorization: "Bearer t" },
                        body: JSON.stringify({ model: "t2i-fast.json", prompt: "一只猫" }),
                    });
                },
            },
        ],
    });

    const plain = graphOf(withTwin, "默认模型");
    const preset = graphOf(withTwin, "同工作流的另一个模型");
    // 图结构必须一样（同一个工作流）
    assert.deepEqual(Object.keys(plain).sort(), Object.keys(preset).sort(), "两个模型应解析到同一张图");
    // 只有 KSampler 的 seed 不同
    assert.equal(plain["3"].inputs?.seed, 42, "默认模型用工作流里的默认值");
    assert.equal(preset["3"].inputs?.seed, 999, "模型参数覆盖要生效在它指向的字段上");
    // 其它节点逐字一致
    for (const id of Object.keys(plain)) {
        if (id === "3") continue;
        assert.deepEqual(preset[id], plain[id], `节点 ${id} 不应被参数覆盖改动`);
    }
});

test("场景路由：纯文本走一个工作流、带图走另一个，模型名保持不变", async () => {
    const routed = await capturePromptSnapshot({
        setupModels: async (_base, call) => {
            const created = await call("/api/models", {
                method: "POST",
                body: JSON.stringify({
                    name: "hybrid.json",
                    workflows: ["custom/t2i.json", "custom/i2v.json"],
                    routing: { text: "custom/t2i.json", single: "custom/i2v.json", multi: "custom/i2v.json" },
                }),
            });
            assert.equal(created.status, 201);
        },
        cases: [
            {
                name: "纯文本 → t2i",
                call: async (base) => {
                    const form = new FormData();
                    form.set("model", "hybrid.json");
                    form.set("prompt", "一只猫");
                    await fetch(`${base}/v1/images/generations`, {
                        method: "POST",
                        headers: { "content-type": "application/json", authorization: "Bearer t" },
                        body: JSON.stringify({ model: "hybrid.json", prompt: "一只猫" }),
                    });
                },
            },
            {
                name: "单图 → i2v",
                call: async (base) => {
                    const form = new FormData();
                    form.set("model", "hybrid.json");
                    form.set("prompt", "动起来");
                    form.set("image", new Blob([Buffer.from("89504e470d0a1a0a", "hex")], { type: "image/png" }), "in.png");
                    await fetch(`${base}/v1/images/edits`, { method: "POST", headers: { authorization: "Bearer t" }, body: form });
                },
            },
        ],
    });

    const textGraph = graphOf(routed, "纯文本 → t2i");
    const imageGraph = graphOf(routed, "单图 → i2v");
    assert.ok(textGraph["9"], "纯文本场景应该用 t2i 的图");
    assert.equal(textGraph["9"].inputs?.filename_prefix, "out");
    assert.ok(imageGraph["1"], "单图场景应该用 i2v 的图（带 LoadImage）");
    assert.equal((imageGraph["1"] as { class_type?: string }).class_type, "LoadImage");
});
