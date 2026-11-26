import assert from "node:assert/strict";
import test from "node:test";

import type { GenerationLog, WorkflowField } from "../contracts.js";
import {
    buildOverall, buildParamOptions, buildRoutingStats, buildWorkflowStats, DEFAULT_STATS_MAX_SCAN, effectiveStatsMaxScan,
    MAX_STATS_MAX_SCAN, MIN_STATS_MAX_SCAN, prepareStatLogs, resolveStatsMaxScan, standardParamsOfLog,
    type StatFilter,
} from "./log-stats.js";

const fields: WorkflowField[] = [
    { id: "f_seed", node: "1", input: "seed", name: "种子", type: "number", role: "seed" },
    { id: "f_w", node: "1", input: "width", name: "宽", type: "number", role: "width" },
    { id: "f_h", node: "1", input: "height", name: "高", type: "number", role: "height" },
    { id: "f_sec", node: "2", input: "duration", name: "时长", type: "number", role: "duration" },
    { id: "f_size", node: "3", input: "resolution", name: "分辨率", type: "dropdown", role: "size_option", options: ["1920x1080 (16:9)"] },
];

function log(patch: Partial<GenerationLog> & { workflow?: string }): GenerationLog {
    return {
        id: Math.random().toString(36).slice(2), projectId: "test", status: "success", platform: "workflow",
        workflow: "wf", references: [], inputCounts: {}, startedAt: "2026-11-18T10:00:00.000Z",
        durationMs: 1000, outputs: [], params: {}, createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z",
        ...patch,
    };
}

test("统计扫描上限：默认 / 钳制 / 字符串数字 / 设置优先", () => {
    assert.equal(resolveStatsMaxScan(undefined), DEFAULT_STATS_MAX_SCAN);
    assert.equal(resolveStatsMaxScan("abc"), DEFAULT_STATS_MAX_SCAN);
    assert.equal(resolveStatsMaxScan(-5), DEFAULT_STATS_MAX_SCAN);
    assert.equal(resolveStatsMaxScan(1), MIN_STATS_MAX_SCAN);
    assert.equal(resolveStatsMaxScan(999_999), MAX_STATS_MAX_SCAN);
    assert.equal(resolveStatsMaxScan("5000"), 5000);
    assert.equal(effectiveStatsMaxScan({ get: () => "3000" }), 3000);
    assert.equal(effectiveStatsMaxScan({ get: () => "" }), DEFAULT_STATS_MAX_SCAN);
});

test("标准参数归一化：角色绑定 + size 拼宽高 + 顶层兜底", () => {
    const item = log({
        params: { fields: { f_seed: 12345, f_w: 1024, f_h: 768, f_sec: 5, f_size: "1920x1080 (16:9)" }, quality: "hd" },
    });
    const standard = standardParamsOfLog(item, fields);
    assert.equal(standard.seed, "12345");
    assert.equal(standard.size, "1024x768", "真实宽高优先于分辨率下拉");
    assert.equal(standard.seconds, "5");
    assert.equal(standard.quality, "hd", "顶层同名键兜底");

    const noSize = standardParamsOfLog(log({ params: { fields: { f_size: "1920x1080 (16:9)" } } }), fields);
    assert.equal(noSize.size, "1920x1080 (16:9)", "没有宽高时用分辨率下拉原值");
});

test("时长统计：成功日志才算时长，含平均/最短/最长/成功率", () => {
    const logs = [
        log({ workflow: "A", status: "success", durationMs: 1000, params: { fields: { f_seed: 1 } } }),
        log({ workflow: "A", status: "success", durationMs: 3000, params: { fields: { f_seed: 2 } } }),
        log({ workflow: "A", status: "failed", durationMs: 999999, params: { fields: { f_seed: 1 } } }),
        log({ workflow: "B", status: "success", durationMs: 5000, params: { fields: { f_seed: 1 } } }),
    ];
    const prepared = prepareStatLogs(logs, () => fields, {});
    const rows = buildWorkflowStats(prepared, {});
    const a = rows.find((row) => row.workflow === "A")!;
    assert.equal(a.total, 3);
    assert.equal(a.succeeded, 2);
    assert.equal(a.failed, 1);
    assert.equal(a.successRate, 66.7);
    assert.equal(a.timedCount, 2, "失败日志的半途 duration 不计入");
    assert.equal(a.avgMs, 2000);
    assert.equal(a.minMs, 1000);
    assert.equal(a.maxMs, 3000);
    assert.equal(rows[0].workflow, "B", "默认按平均时长降序");

    const overall = buildOverall(rows);
    assert.equal(overall.total, 4);
    assert.equal(overall.avgMs, 3000, "总体平均 = (A 2000*2 + B 5000) / 3");
});

test("标准参数筛选：只有匹配值的日志进入统计", () => {
    const logs = [
        log({ workflow: "A", params: { fields: { f_seed: 1, f_w: 1024, f_h: 768 } } }),
        log({ workflow: "B", params: { fields: { f_seed: 2, f_w: 1024, f_h: 768 } } }),
    ];
    const prepared = prepareStatLogs(logs, () => fields, {});
    const filter: StatFilter = { standard: { seed: "2" } };
    const rows = buildWorkflowStats(prepared, filter);
    assert.deepEqual(rows.map((row) => row.workflow), ["B"]);

    const bySize = buildWorkflowStats(prepared, { standard: { size: "1024x768" } });
    assert.equal(bySize.length, 2, "size 归一化后两条都能按值命中");
});

test("可筛选项来自参数筛选前的全量，且带真实计数", () => {
    const logs = [
        log({ params: { fields: { f_seed: 1 } } }),
        log({ params: { fields: { f_seed: 1 } } }),
        log({ params: { fields: { f_seed: 2 } } }),
    ];
    const prepared = prepareStatLogs(logs, () => fields, {});
    const options = buildParamOptions(prepared);
    const seed = options.find((item) => item.key === "seed")!;
    assert.equal(seed.label, "随机种子");
    assert.deepEqual(seed.values, [{ value: "1", count: 2 }, { value: "2", count: 1 }]);
});

test("基础过滤：时段 / 状态 / 关键词", () => {
    const logs = [
        log({ workflow: "A", status: "success", createdAt: "2026-11-18T10:00:00.000Z" }),
        log({ workflow: "B", status: "failed", createdAt: "2026-11-17T10:00:00.000Z", error: "boom" }),
    ];
    const withTime = prepareStatLogs(logs, () => fields, { from: "2026-11-18T00:00:00.000Z" });
    assert.deepEqual(withTime.map((item) => item.log.workflow), ["A"]);
    const withQ = prepareStatLogs(logs, () => fields, { q: "BOOM" });
    assert.deepEqual(withQ.map((item) => item.log.workflow), ["B"]);
});


test("选路统计：老日志按 reason 文案回推，'按规则使用场景默认' 必须算回退而不是规则", () => {
    const log = (id: string, params: Record<string, unknown>, durationMs = 1000): GenerationLog => ({
        id, projectId: "", status: "success", platform: "workflow", workflow: "A.json", model: "全能图片模型P",
        references: [], inputCounts: {}, startedAt: "", durationMs, outputs: [], params,
        createdAt: `2026-11-${id.padStart(2, "0")}T00:00:00.000Z`, updatedAt: "",
    } as GenerationLog);
    const prepared = [
        { log: log("1", { omni: { reason: "触发词字面命中，未经解析" } }), standard: {} },
        { log: log("2", { omni: { reason: "触发词未命中，按规则使用场景默认工作流" } }), standard: {} },
        { log: log("3", { omni: { match: "rule", reason: "按模型路由规则判定" } }), standard: {} },
        { log: log("4", { omni: { reason: "触发词弱命中（关键字符覆盖），未经解析" } }), standard: {} },
        { log: log("5", { omni: { reason: "本次没有提示词，使用场景默认工作流" } }), standard: {} },
        { log: log("6", {}), standard: {} },
    ];
    const stats = buildRoutingStats(prepared as never);
    assert.equal(stats.routed, 5, "没有 omni 的日志不计入命中率");
    const byMode = Object.fromEntries(stats.modes.map((mode) => [mode.mode, mode.total]));
    assert.equal(byMode.literal, 1);
    assert.equal(byMode.default, 2, "两条场景默认都要算回退，不能被「按规则」三个字带成规则判定");
    assert.equal(byMode.rule, 1);
    assert.equal(byMode.soft, 1);
    assert.equal(stats.fallbackRate, 40);
    assert.equal(stats.byDay[0].fallbackRate !== null, true);
});
