import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PROGRESS_STALL_MS, effectiveProgressStallMs, isExecutionStalled, resolveProgressStallMs } from "./progress-watchdog.js";

const MIN = 60_000;

test("默认 30 分钟，设置/环境变量优先且钳制在 1min~4h", () => {
    assert.equal(resolveProgressStallMs(undefined), DEFAULT_PROGRESS_STALL_MS);
    assert.equal(resolveProgressStallMs("1200000"), 20 * MIN);
    assert.equal(resolveProgressStallMs(1), MIN, "低于下限收敛到 1 分钟");
    assert.equal(resolveProgressStallMs(24 * 60 * MIN), 4 * 60 * MIN, "高于上限收敛到 4 小时");
    assert.equal(resolveProgressStallMs(0), 0, "0 = 关闭 watchdog");
    assert.equal(resolveProgressStallMs(""), DEFAULT_PROGRESS_STALL_MS, "空串 = 恢复默认（不能静默关闭）");
    assert.equal(resolveProgressStallMs(null), DEFAULT_PROGRESS_STALL_MS, "null = 默认");
    const settings = { get: (key: string) => (key === "comfy.stallTimeoutMs" ? 45 * MIN : undefined) } as any;
    assert.equal(effectiveProgressStallMs(settings), 45 * MIN, "设置页值 45 分钟生效");
});

test("无进展判定只看活动时间；关闭或未开始执行时不判", () => {
    const last = 1_000_000;
    assert.equal(isExecutionStalled(last + 29 * MIN, last, 30 * MIN), false, "29 分钟不算卡住");
    assert.equal(isExecutionStalled(last + 30 * MIN, last, 30 * MIN), true, "满 30 分钟判卡住");
    assert.equal(isExecutionStalled(last + 5 * 60 * MIN, last, 0), false, "关闭时不判");
});
