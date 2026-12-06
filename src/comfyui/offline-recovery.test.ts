import assert from "node:assert/strict";
import test from "node:test";

import { observeComfyOfflineRecovery, resolveComfyOfflineGraceMs, resolveComfyOfflinePollMs } from "./offline-recovery.js";

const refuse = () => Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });

test("ComfyUI 掉线后在宽限窗口内恢复并接回同一次执行", async () => {
    const events: string[] = [];
    let calls = 0;
    const outcome = await observeComfyOfflineRecovery({
        clientId: "task-1", promptId: "prompt-1", signal: new AbortController().signal,
        graceMs: 5_000, pollMs: 5,
        probe: async () => {
            calls += 1;
            if (calls <= 2) throw refuse();
            return "prompt-1";
        },
        onOffline: () => events.push("offline"),
        onReclaimed: (info) => events.push(`reclaimed:${info.promptId}`),
    });
    assert.equal(outcome.kind, "reclaimed");
    assert.equal(outcome.kind === "reclaimed" && outcome.promptId, "prompt-1");
    assert.deepEqual(events, ["offline", "reclaimed:prompt-1"]);
    assert.equal(calls, 3, "恢复前只在每次轮询里查一次，不会重投");
});

test("ComfyUI 恢复但队列与 history 里都没有该 clientId 时判定本次未产出", async () => {
    const outcome = await observeComfyOfflineRecovery({
        clientId: "task-2", promptId: "prompt-2", signal: new AbortController().signal,
        graceMs: 5_000, pollMs: 5,
        probe: async () => undefined,
    });
    assert.equal(outcome.kind, "gone");
});

test("整个宽限窗口都连不上时返回 unavailable 并遵守窗口时长", async () => {
    const started = Date.now();
    const outcome = await observeComfyOfflineRecovery({
        clientId: "task-3", promptId: "prompt-3", signal: new AbortController().signal,
        graceMs: 120, pollMs: 30,
        probe: async () => { throw refuse(); },
    });
    const elapsed = Date.now() - started;
    assert.equal(outcome.kind, "unavailable");
    assert.ok(elapsed >= 100, `观察窗口过短：${elapsed}ms`);
    assert.ok(elapsed < 2_000, `观察窗口远超预期：${elapsed}ms`);
});

test("任务被取消时立即退出观察", async () => {
    const controller = new AbortController();
    const pending = observeComfyOfflineRecovery({
        clientId: "task-4", promptId: "prompt-4", signal: controller.signal,
        graceMs: 60_000, pollMs: 20,
        probe: async () => { throw refuse(); },
    });
    setTimeout(() => controller.abort(), 30);
    assert.equal((await pending).kind, "unavailable");
});

test("非传输类错误直接抛出，不吞成掉线", async () => {
    await assert.rejects(async () => await observeComfyOfflineRecovery({
        clientId: "task-5", promptId: "prompt-5", signal: new AbortController().signal,
        graceMs: 1_000, pollMs: 5,
        probe: async () => { throw new Error("ComfyUI /queue failed: HTTP 500"); },
    }), /HTTP 500/);
});

test("掉线窗口与轮询间隔可配且有边界", () => {
    assert.equal(resolveComfyOfflineGraceMs(undefined), 30_000, "默认 30s");
    assert.equal(resolveComfyOfflineGraceMs("45000"), 45_000, "环境变量字符串可用");
    assert.equal(resolveComfyOfflineGraceMs(1), 10_000, "低于下限收敛到 10s");
    assert.equal(resolveComfyOfflineGraceMs(60 * 60 * 1000), 600_000, "高于上限收敛到 10min");
    assert.equal(resolveComfyOfflinePollMs(undefined), 5_000, "默认 5s");
    assert.equal(resolveComfyOfflinePollMs("2000"), 2_000);
    assert.equal(resolveComfyOfflinePollMs(10), 1_000, "低于下限收敛到 1s");
    assert.equal(resolveComfyOfflinePollMs(120_000), 30_000, "高于上限收敛到 30s");
});
