import assert from "node:assert/strict";
import test from "node:test";
import type { RunEvent } from "./run-diagnostics";
import { describeEvent, matchEvents } from "./run-event-view";

function make(type: string, payload: Record<string, unknown> = {}, id = 1): RunEvent {
    return { id, type, taskId: "example", createdAt: "2026-12-21T08:00:00Z", payload };
}

test("RunningHub exception exposes the failing node, class and reason, not its traceback or private parameters", () => {
    const row = describeEvent(make("ws_execution_error", { node: "42", nodeName: "模型采样", nodeType: "KSampler",
        exceptionType: "ValueError", exceptionMessage: "steps missing https://upstream/?token=secretA", traceback: "private stack",
        savedInputs: { token: "secretB" } }));
    assert.equal(row.level, "error");
    assert.deepEqual(row.facts, ["节点 42", "模型采样", "KSampler", "ValueError"]);
    assert.match(row.reason, /steps missing/);
    assert.doesNotMatch(row.searchText, /secreta|secretb|private stack/i);
    for (const q of ["KSAMPLER steps", "节点 42", "ValueError", "ws_execution_error"]) {
        assert.deepEqual(matchEvents([row], q).matches, [row]);
    }
    assert.equal(matchEvents([row], "secretA").matches.length, 0);
});
test("status alone doesn't label recovered, cancelled or successful events as failed", () => {
    const read = (type: string, payload = {}) => describeEvent(make(type, payload)).level;
    assert.equal(read("remote_status", { status: "FAILED" }), "error");
    assert.equal(read("status", { status: "failed" }), "error");
    assert.equal(read("status", { status: "awaiting_confirmation" }), "warning");
    assert.equal(read("remote_status", { status: "CANCELLED" }), "info");
    assert.equal(read("error"), "error");
    assert.equal(read("oom_retry", { error: "CUDA OOM" }), "warning");
    assert.equal(read("oom_retry_exhausted", { originalError: "CUDA OOM" }), "error");
    assert.equal(read("comfy_reclaimed"), "info");
    assert.equal(read("result", { texts: [{ content: "error" }] }), "info");
});
test("conditional output archival warnings distinguish empty and successful archival diagnostics", () => {
    const view = (payload: Record<string, unknown>) => describeEvent(make("output_materialization", payload));
    assert.equal(view({ downloadFailures: [], outputEndpointResultCount: 2 }).level, "info");
    assert.equal(view({ downloadFailures: [{ url: "sensitive-file-path" }] }).level, "warning");
    assert.match(view({ downloadFailures: [{ url: "sensitive-file-path" }] }).searchText, /下载失败 1 项/);
    assert.doesNotMatch(view({ downloadFailures: [{ url: "sensitive-file-path" }] }).searchText, /sensitive-file/);
    assert.equal(view({ outputEndpointError: "upstream busy" }).reason, "upstream busy");
    assert.equal(view({ fallbackToAllOutputs: true }).level, "warning");
});
test("search finds events before the last page; uses search-aware counts and keeps source order", () => {
    const ordered = [make("error", { error: "Node 21" }, 0), ...Array.from({ length: 50 }, (_, i) => make("progress", { value: i, total: 50 }, i + 1)),
        make("intermediate_download_failed", { nodeId: 21, reason: "archive busy" }, 51)];
    const all = ordered.map(describeEvent);
    assert.deepEqual(matchEvents(all, "").counts, { all: 52, error: 1, warning: 1 });
    assert.deepEqual(matchEvents(all, " 21 ").matches.map(x => x.event.id), [0, 22, 51]);
    assert.deepEqual(matchEvents(all, "archive busy").counts, { all: 1, error: 0, warning: 1 });
    assert.deepEqual(ordered.map(e => e.id), Array.from({ length: 52 }, (_, i) => i));
});
test("malformed legacy fields and unknown event kinds retain a usable, bounded, redacted summary", () => {
    assert.equal(describeEvent(make("custom_event", { error: "not a classified failure", status: "failed" })).label, "custom_event");
    assert.equal(describeEvent(make("toString")).label, "toString");
    assert.equal(describeEvent(make("error", { error: { nested: true } })).reason, "");
    assert.equal(describeEvent(make("error", { error: "x".repeat(1200) })).reason.length, 650);
    assert.deepEqual(describeEvent(make("progress", { value: 1, total: 0 })).facts, []);
    assert.equal(describeEvent(make("oom_retry_exhausted", { originalError: "Bearer private-key" })).reason, "Bearer [已隐藏]");
});
