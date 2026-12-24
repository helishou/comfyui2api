import assert from "node:assert/strict";
import test from "node:test";
import { waterfallBar, waterfallGeometry, waterfallTickLabel, executionTimeAxis, executionGroupPoints } from "./run-event-waterfall";

test("瀑布图时间轴按跨度自动选刻度，事件条按起点和到下一事件的耗时换算", () => {
    const t0 = Date.parse("2026-12-22T15:06:54.000Z");
    const times = [t0, t0 + 50, t0 + 40_000, t0 + 40_700];
    const geometry = waterfallGeometry(times);
    assert.equal(geometry.spanMs, 40_700);
    assert.equal(geometry.stepMs, 10_000);
    assert.deepEqual(geometry.ticks.map((tick) => tick.label), ["0", "10 s", "20 s", "30 s", "40 s"]);
    assert.ok(Math.abs(geometry.ticks[1].pct - (10_000 / 40_700) * 100) < 1e-9);

    const first = waterfallBar(times[0], times[1], t0, geometry.spanMs);
    assert.equal(first.leftPct, 0);
    assert.ok(Math.abs(first.widthPct - (50 / 40_700) * 100) < 1e-9);
    assert.equal(first.durationMs, 50);

    // 40 秒的启动阶段：起点在 50ms 处，宽度占满剩余大半段
    const spawnToReady = waterfallBar(times[1], times[2], t0, geometry.spanMs);
    assert.equal(spawnToReady.durationMs, 39_950);
    assert.ok(spawnToReady.leftPct > 0 && spawnToReady.leftPct < 1);
    assert.ok(spawnToReady.widthPct > 90);

    // 最后一个事件没有下一段：只有起点标记，不画宽度
    const last = waterfallBar(times[3], null, t0, geometry.spanMs);
    assert.equal(last.durationMs, 0);
    assert.equal(last.widthPct, 0);
    assert.ok(Math.abs(last.leftPct - 100) < 1e-9);
});

test("同一时刻的事件与单事件不除零", () => {
    const same = waterfallGeometry([100, 100]);
    assert.equal(same.spanMs, 1);
    assert.equal(same.ticks[0].label, "0");
    const single = waterfallGeometry([5_000]);
    assert.equal(single.spanMs, 1);
    assert.deepEqual(waterfallBar(5_000, null, 5_000, single.spanMs), { startMs: 0, durationMs: 0, leftPct: 0, widthPct: 0 });
    assert.deepEqual(waterfallGeometry([]).ticks.map((tick) => tick.label), ["0"]);
});

test("刻度标签切换单位：毫秒、秒、分", () => {
    assert.equal(waterfallTickLabel(0), "0");
    assert.equal(waterfallTickLabel(500), "500 ms");
    assert.equal(waterfallTickLabel(10_000), "10 s");
    assert.equal(waterfallTickLabel(120_000), "2 分");
});

test("完整任务时序不会因筛选、分页或折叠而改变；重复事件去重，缺失节点不猜耗时", () => {
    const start = Date.parse("2026-12-24T12:00:00Z");
    const at = (ms: number) => new Date(start + ms).toISOString();
    const e = (id: number, ms: number, type = "node_start", payload = {}) =>
        ({ id, taskId: "t", type, createdAt: at(ms), payload });
    const events = [e(1,1000), e(2,2000), e(3,6000,"error"), e(4,10000,"status",{status:"succeeded"}), e(2,2000)];
    const axis = executionTimeAxis(events, {createdAt: at(0), updatedAt: at(19000), status:"succeeded"})!;
    assert.equal(axis.geometry.spanMs, 10000);
    assert.equal(axis.elapsedMs, 10000);
    assert.equal(axis.endpointLabel, "终态回执");
    assert.deepEqual(executionGroupPoints([events[0],events[1],events[4]],axis),
        {firstMs:1000,lastMs:2000,points:[10,20],count:2});
    assert.deepEqual(executionGroupPoints([events[2]],axis), {firstMs:6000,lastMs:6000,points:[60],count:1});
    assert.equal(executionGroupPoints([{...events[0],id:99}],axis), undefined);
});
test("运行中只展示真实任务经过时间，历史无时间或无节点数据不会造图", () => {
    const start = Date.parse("2026-12-24T12:00:00Z"), at = new Date(start).toISOString();
    const live = executionTimeAxis([], {createdAt:at,status:"running",now:start+8000})!;
    assert.equal(live.elapsedMs,8000); assert.equal(live.endpointLabel,"当前");
    const history = executionTimeAxis([], {createdAt:at,updatedAt:new Date(start+4000).toISOString(),status:"failed"})!;
    assert.equal(history.elapsedMs,4000); assert.equal(history.endpointLabel,"最后保存");
    assert.equal(executionTimeAxis([{id:1,taskId:"t",type:"node_start",createdAt:"unknown"}]),null);
    assert.equal(executionTimeAxis([],{}),null);
    assert.ok(waterfallGeometry([0, 10**12]).ticks.length <= 6);
});

