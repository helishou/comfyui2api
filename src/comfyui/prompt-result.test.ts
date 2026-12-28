import assert from "node:assert/strict";
import test from "node:test";
import { readComfyQueueState } from "./execution-clock.js";
import { exactHistoryEntry } from "./prompt-client.js";
import { planPromptResult, type PromptEvidence } from "./prompt-result.js";

// 穷举 16 种产物集合 × 16 种选择 × 2 条通道 × 3 种状态。包括前缀相同与原型同名的节点。
const ids = ["1", "11", "toString", "__proto__"];
const subsets = Array.from({ length: 1 << ids.length }, (_, mask) => ids.filter((_, i) => mask & (1 << i)));

test("节点筛选性质：中间态不能归档；成功不可在历史缺失指定节点时回退；失败只能抢救交集", () => {
    let count = 0;
    for (const available of subsets) for (const wanted of subsets) {
        const outputs = Object.freeze(Object.fromEntries(available.map(id => [id, { filename: id + ".png" }])));
        const intersection = available.filter(id => wanted.includes(id));
        for (const source of ["socket", "history"] as const) for (const state of ["running", "success", "error"]) {
            const evidence: PromptEvidence = { source, outputs, status: { status_str: state, completed: state !== "running" } };
            const plan = () => planPromptResult(evidence, wanted);
            const label = JSON.stringify({ available, wanted, source, state });
            count++;
            if (state === "running") {
                assert.equal(plan(), undefined, label);
            } else if (state === "error") {
                if (!intersection.length) assert.throws(plan, /执行失败/, label);
                else {
                    const result = plan()!;
                    assert.deepEqual(Object.keys(result.outputs), intersection, label);
                    assert.ok(result.warning && result.failure && !result.fallback, label);
                }
            } else if (source === "socket" && (!wanted.length || intersection.length !== wanted.length)) {
                assert.equal(plan(), undefined, label);
            } else if (!available.length) {
                assert.throws(plan, /无输出/, label);
            } else if (wanted.length && !intersection.length) {
                assert.equal(plan(),undefined,label);
            } else {
                const result = plan()!;
                assert.deepEqual(Object.keys(result.outputs), wanted.length ? intersection : available, label);
                assert.equal(result.fallback,false,label);
                assert.equal(result.warning,undefined,label);
            }
        }
    }
    assert.equal(count, 1536);
});

test("预设反例：节点已输出但全图仍在运行；旧版 history 只有 outputs 时仍可读取", () => {
    const outputs = { "9": { images: [{ filename: "partial.png" }] } };
    for (const status of [{ completed: false }, { status_str: "running" }, { status_str: "pending" }]) {
        assert.equal(planPromptResult({ source: "history", outputs, status }), undefined);
    }
    assert.equal(planPromptResult({ source: "history", outputs })?.outputs, outputs);
    assert.equal(planPromptResult({ source: "history", outputs }, []), undefined);
    assert.throws(() => planPromptResult({ source: "history", outputs, status: { status_str: "failed", completed: true } }), /失败/);
});

test("队列、历史只认完整回执 ID，不能把序号、前缀、原型字段当作本任务", async t => {
    let entry: unknown[];
    t.mock.method(globalThis, "fetch", async () => Response.json({ queue_running: [entry] }));
    const signal = new AbortController().signal;
    for (const id of [...ids, "p", "p1", "p10", "0"]) {
        for (const actual of [id, id + "1", "x" + id, "other"]) {
            entry = [Number(id) || 0, actual, {}];
            assert.deepEqual(await readComfyQueueState("http://fake.test", id, signal),
                { running: id === actual, queued: id === actual });
            const item = {};
            assert.equal(exactHistoryEntry({ [actual]: item }, id), id === actual ? item : undefined);
        }
    }
});
