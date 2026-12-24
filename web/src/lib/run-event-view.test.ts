import assert from "node:assert/strict";
import test from "node:test";
import type { RunEvent } from "./run-diagnostics";
import { describeEvent, matchEvents, timelineRows, groupTimeline } from "./run-event-view";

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

test("node messages share a compact group without losing same-second nodes, repeats, exceptions or attempts", () => {
    const step = (id: number, node: string, attempt = 1) => make("ws_message_received", {
        attempt, type: "executing", message: { type: "executing", data: { prompt_id: "p", node } }
    }, id);
    const a = step(1, "nf_v17.13");
    const raw = [a, { ...a }, step(2, "nf_v17.2"), step(3, "nf_v17.13"), make("ws_execution_error", { node: "bad" }, 4),
        step(5, "nf_v17.13"), step(6, "nf_v17.13", 2), { ...a, taskId: "other" }];
    const rows = timelineRows(raw);
    assert.deepEqual(groupTimeline(rows).map(g => [g.steps, g.rows.map(r => r.event.id)]), [
        [true, [1, 2, 3]], [false, [4]], [true, [5]], [true, [6]], [true, [1]],
    ]);
    assert.equal(matchEvents(rows, "nf_v17.13").counts.all, 5);
    assert.equal(rows[0].step?.duration, undefined);
    assert.equal(raw.length, 8);
    assert.equal(groupTimeline(timelineRows(raw)).flatMap(g => g.rows).length, 7);
});
test("do not infer durations, silently swallow failures or group unrelated/truncated websocket events", () => {
    for (const payload of [
        { type: "executing", message: { type: "executing", data: { node: null } } },
        { type: "executing", truncated: true, messagePrefix: "not a complete event" },
        { message: { type: "execution_error", data: { node: 42, exception_message: "bad" } } },
        { message: { type: "executing", data: { node: "4", error: "bad" } } },
    ]) assert.equal(groupTimeline(timelineRows([make("ws_message_received", payload)]))[0].steps, false);
    const nodes = [{ node: "A", step: 13, durationMs: 19100 }, { nodeId: "B", step: 14, duration_ms: 882 }];
    const rows = timelineRows(nodes.map((p, i) => make("node_started", p, i + 1)));
    assert.deepEqual(rows.map(r => [r.step?.index, r.step?.duration]), [[13, 19100], [14, 882]]);
    assert.equal(groupTimeline(rows).length, 1);
    assert.deepEqual(matchEvents(rows, "第 14 步").matches.map(r => r.step?.node), ["B"]);
});

test("legacy progress bursts remain inspectable without separate rows in the default view", () => {
    const raw = Array.from({ length: 1000 }, (_, i) => make("progress", { promptId: "sample", value: i + 1, total: 1000 }, i + 1));
    const groups = groupTimeline(timelineRows(raw));
    assert.equal(groups.length, 1);
    assert.equal(groups[0].rows.length, 1000);
    assert.equal(groups[0].rows[999].step?.amount, "1000 / 1000");
});

test("nf_v17 legacy native node_start records remain distinct, searchable and carry only recorded timing", () => {
    const nodes = Array.from({ length: 8 }, (_, i) => make("node_start", {
        node_id: "nf_v17.0.0." + (i + 13), step: i + 13,
        ...(i === 0 ? { duration_ms: 19100 } : {}),
    }, i + 1));
    const groups = groupTimeline(timelineRows([...nodes, make("unfamiliar_packet", { node: "nf_v17.0.0.13" }, 10)]));
    assert.deepEqual(groups.map(g => [g.steps, g.rows.length]), [[true, 8], [false, 1]]);
    assert.equal(groups[0].rows[0].step?.duration, 19100);
    assert.equal(groups[0].rows[1].step?.duration, undefined);
    assert.equal(matchEvents(groups[0].rows, "nf_v17.0.0.14").matches[0].step?.index, 14);
    assert.equal(groups[1].rows[0].event.type, "unfamiliar_packet");
});
