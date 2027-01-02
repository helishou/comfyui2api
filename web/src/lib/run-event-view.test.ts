import assert from "node:assert/strict";
import test from "node:test";
import type { RunEvent } from "./run-diagnostics";
import { describeEvent, matchEvents, timelineRows, groupTimeline, repeatSummary } from "./run-event-view";

function make(type: string, payload: Record<string, unknown> = {}, id = 1): RunEvent {
    return { id, type, taskId: "example", createdAt: "2026-12-21T08:00:00Z", payload };
}

test("引擎交接显示保护期原因并保留未知原因", () => {
    const event = (reason: string) => describeEvent(make("engine_handoff_wait", { driver: "tela", reason }));
    assert.match(event("peer_startup_guard").facts.join(" "), /启动保护期/);
    assert.ok(event("future_reason").facts.includes("future_reason"));
});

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
test("real gateway execution_node_started events collapse by prompt into one summary", () => {
    const nodeStart = (id: number, step: number, nodeId: string) => make("execution_node_started", { promptId: "prompt-1", step, nodeId }, id);
    const rows = timelineRows([nodeStart(1, 25, "nf_v17.0.0.20"), nodeStart(2, 26, "nf_v17.0.0.25")]);
    const groups = groupTimeline(rows);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].steps, true);
    assert.deepEqual(groups[0].rows.map(row => row.step?.index), [25, 26]);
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

test("custom HTTP call exposes the recorded response detail in facts and search", () => {
    const row = describeEvent(make("custom_http_call", {
        phase: "before", method: "POST", url: "http://127.0.0.1:8080/router/unload",
        outcome: "accepted", status: 200, durationMs: 2739, detail: "unloaded strata",
    }));
    assert.equal(row.level, "info");
    assert.ok(row.facts.includes("结果 unloaded strata"));
    assert.equal(matchEvents([row], "unloaded strata").matches.length, 1);
    const rejected = describeEvent(make("custom_http_call", {
        phase: "after", method: "POST", url: "http://127.0.0.1:8080/router/load",
        outcome: "rejected", status: 409, durationMs: 12, detail: "Bearer private-key",
    }));
    assert.equal(rejected.level, "warning");
    assert.ok(rejected.facts.includes("结果 Bearer [已隐藏]"));
});

test("Tela progress, preview step, schedule and model events expose distinguishing facts", () => {
    const progress = describeEvent(make("tela.progress", { progress: 10, elapsedS: 0, frames: 168 }));
    assert.deepEqual(progress.facts, ["10%", "已用 0s", "168 帧"]);
    assert.equal(matchEvents([progress], "168 帧").matches.length, 1);
    const stepped = describeEvent(make("tela.progress", { steps: 6, progress: 10, elapsedS: 0, frames: 168 }));
    assert.deepEqual(stepped.facts, ["6 步", "10%", "已用 0s", "168 帧"]);
    assert.deepEqual(describeEvent(make("tela.schedule", { steps: 6, source: "preset" })).facts, ["6 步", "预设"]);
    assert.deepEqual(describeEvent(make("tela.preview_step", { step: 5, steps: 20 })).facts, ["第 5 / 20 步"]);
    assert.deepEqual(describeEvent(make("tela.model", { model: "minimax_h3" })).facts, ["minimax_h3"]);
    const group = groupTimeline(timelineRows([
        make("tela.progress", { steps: 6, progress: 1, elapsedS: 0 }, 1),
        make("tela.progress", { steps: 6, progress: 99, elapsedS: 28 }, 2),
    ]));
    assert.deepEqual(repeatSummary(group[0].rows), ["6 步", "1% → 99%", "已用 0s → 28s"]);
});

test("consecutive same-type info events collapse into one expandable group without losing milestones", () => {
    const progress = (percent: number, elapsedS: number, id: number) => make("tela.progress", { progress: percent, elapsedS, frames: percent * 17 }, id);
    const raw = [
        make("custom_http_call", { phase: "before", method: "POST", url: "http://127.0.0.1:8080/router/unload", outcome: "accepted", status: 200 }, 1),
        progress(1, 0, 2), progress(10, 26, 3), progress(20, 52, 4),
        make("status", { status: "running" }, 5),
        progress(30, 78, 6), progress(40, 104, 7),
        make("error", { error: "upstream failed" }, 8),
        progress(50, 130, 9),
    ];
    const rows = timelineRows(raw);
    const groups = groupTimeline(rows);
    assert.deepEqual(groups.map(g => [g.repeat, g.rows.length]), [
        [false, 1], [true, 3], [false, 1], [true, 2], [false, 1], [false, 1],
    ]);
    assert.deepEqual(repeatSummary(groups[1].rows), ["1% → 20%", "已用 0s → 52s"]);
    assert.equal(matchEvents(rows, "10%").matches.length, 1, "search still reaches individual events inside a group");
    assert.equal(matchEvents(rows, "upstream failed").counts.error, 1);
});

test("pre-parser fallback and missing remote receipts are warnings, with concrete error text",()=>{
    const parse=describeEvent(make("llm_preparse",{model:"director",promptFormat:"magi2-t2v",ms:1200,error:"invalid timeline"}));
    assert.equal(parse.level,"warning");assert.equal(parse.reason,"invalid timeline");assert.ok(parse.facts.includes("magi2-t2v"));
    assert.equal(describeEvent(make("tela.status_unreachable")).level,"warning");
    assert.equal(describeEvent(make("engine_model_incompatible",{message:"missing tensor"})).reason,"missing tensor");
});

test("unverified MAGI window evidence stays informational and does not imply one window",()=>{
    const row=describeEvent({id:1,taskId:"fixture",type:"tela.window_unverified",createdAt:"2026-01-01",payload:{reason:"分窗情况未核实"}});
    assert.equal(row.level,"info");
    assert.equal(row.label,"分窗情况未核实");
    assert.equal(row.reason,"分窗情况未核实");
    assert.doesNotMatch(row.facts.join(" "),/单窗|多窗口任务已拦截/);
});
