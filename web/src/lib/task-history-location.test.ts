import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_TASK_SORT, readTaskDetailTab, readTaskList, taskListKey, taskListParams, taskListPath, taskRowParams } from "./task-history-location";

const read = (s: string) => readTaskList(new URLSearchParams(s));
const empty = read("");
const from = "2024-02-29T12:34:56.123Z", to = "2026-08-01T00:00:00.000Z";

test("bookmark round trip preserves committed filters (including punctuation), sort, date range and page", () => {
    const filters = { q: "🍵 # +/?&=", model: "工作流/某&某.json", platform: "本机", status: "active", from, to };
    const view = { filters, sort: { key: "durationMs", order: "ascend" as const }, size: 50, page: 12 };
    assert.deepEqual(readTaskList(taskListParams(view)), view);
    assert.equal(taskListPath(empty), "/tasks");
    assert.deepEqual(readTaskList(new URL(taskListPath(view), "https://host").searchParams), view);
    assert.deepEqual(read("status=success&q=%20abc%20").filters, { q: "abc", status: "succeeded" });
});

test("ill-formed parameters fall back to supported page sizes, bounded offsets and sort/status", () => {
    for (const q of ["page=-1", "page=1.2", "page=1e4", "page=9007199254740991", "page=0", "size=1000",
        "sort=not-a-column&order=asc", "status=garbage", "q=%20", "sort=createdAt&order=up"]) assert.deepEqual(read(q), empty, q);
    assert.equal(read("sort=status&order=desc").sort.order, "descend");
    assert.deepEqual(read("size=100&page=19"), { ...empty, page: 19, size: 100 });
    assert.deepEqual(read("sort=createdAt&order=asc").sort, { ...DEFAULT_TASK_SORT, order: "ascend" });
});

test("invalid, impossible, partial or reversed date ranges never become invisible filters", () => {
    for (const [a, b] of [["", to], [from, ""], ["broken", to], ["2023-02-29T12:34:56.123Z", to], [to, from]]) {
        assert.deepEqual(readTaskList(new URLSearchParams({ from: a, to: b })).filters, {});
    }
    assert.deepEqual(readTaskList(new URLSearchParams({ from, to: from })).filters, { from, to: from });
});

test("list sharing and row hrefs carry no arbitrary query params; changing run discards the previous log", () => {
    const current = new URLSearchParams({ token: "secret", source: "referrer", run: "task:中/+?", log: "l↪1", status: "failed", size: "50" });
    const view = readTaskList(current);
    assert.equal(taskListPath(view), "/tasks?status=failed&size=50");
    const row = taskRowParams(view, current.get("run"), current);
    assert.deepEqual(Object.fromEntries(row), { status: "failed", size: "50", run: "task:中/+?", log: "l↪1" });
    assert.equal(taskRowParams(view, "log:y", current).get("log"), null);
    assert.deepEqual(taskRowParams(view, null, current), taskListParams(view));
    assert.equal(taskListKey(current), taskListKey(row));
    current.delete("run"); current.delete("log"); current.set("unknown", "value");
    assert.equal(taskListKey(current), taskListKey(row));
});

test("已取消的产物跳转归到生成内容，收藏的 tab 不会串到另一个任务", () => {
    const current = new URLSearchParams("status=failed&run=task:one&log=log-one&detail=events");
    const view = readTaskList(current);
    assert.equal(readTaskDetailTab(current), "events");
    assert.equal(readTaskDetailTab(new URLSearchParams("detail=unknown")), undefined);
    // 产物不再单独成 tab：旧链接的 detail=outputs 归到「生成内容」
    assert.equal(readTaskDetailTab(new URLSearchParams("detail=outputs")), "content");
    assert.equal(taskRowParams(view, "task:one", current).get("detail"), "events");
    const other = taskRowParams(view, "task:two", current);
    assert.equal(other.get("log"), null);
    assert.equal(other.get("detail"), null);
    const content = taskRowParams(view, "task:two", current, "content");
    assert.equal(readTaskDetailTab(content), "content");
    assert.equal(taskListKey(current), taskListKey(content));
    assert.equal(taskRowParams(view, null, content).get("detail"), null);
    assert.equal(taskListPath(readTaskList(content)), "/tasks?status=failed");
});

test("individual execution mode survives bookmarked filters and detail navigation", () => {
    const view = readTaskList(new URLSearchParams("group=none&status=failed&page=2"));
    assert.equal(view.ungrouped,true);
    assert.equal(taskListParams(view).get("group"),"none");
    assert.equal(taskRowParams(view,"task:x",new URLSearchParams()).get("group"),"none");
});
