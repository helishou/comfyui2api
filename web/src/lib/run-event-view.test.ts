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
test("node and Tela activity events show step, model and progress as bounded facts", () => {
    const node = describeEvent(make("execution_node_started", { step: 3, nodeId: "12", nodeType: "CheckpointLoaderSimple", nodeName: "加载模型", models: ["h3.safetensors"] }));
    assert.equal(node.level, "info");
    assert.equal(node.label, "节点开始");
    assert.deepEqual(node.facts, ["第 3 步", "节点 12", "加载模型", "CheckpointLoaderSimple", "模型 h3.safetensors"]);
    const cached = describeEvent(make("execution_cached", { count: 4, nodes: ["1", "2"], models: ["a.safetensors", "b.safetensors"] }));
    assert.equal(cached.label, "命中缓存");
    assert.deepEqual(cached.facts, ["已缓存 4 个节点", "模型 a.safetensors", "模型 b.safetensors"]);
    assert.deepEqual(describeEvent(make("tela.model", { model: "minimax_h3.safetensors" })).facts, ["模型 minimax_h3.safetensors"]);
    assert.deepEqual(describeEvent(make("tela.progress", { progress: 45, elapsedS: 21, frames: 120 })).facts, ["45%", "已用 21 s", "120 帧"]);
    assert.deepEqual(describeEvent(make("tela.preview_step", { step: 4, steps: 12 })).facts, ["4 / 12 步"]);
    assert.equal(describeEvent(make("tela.progress", { progress: 45 })).label, "Tela 进度");
    assert.deepEqual(matchEvents([node, cached], "节点开始").matches, [node]);
    assert.deepEqual(matchEvents([node, cached], "h3.safetensors").matches, [node]);
});

test("mock 的提交/执行事件带（模拟）后缀，干跑校验给出图规模", () => {
    const dry = describeEvent(make("mock_dry_run", { mock: true, nodes: 2, inputs: 209, outputs: ["nf_output"] }));
    assert.equal(dry.label, "工作流干跑校验（模拟）");
    assert.deepEqual(dry.facts, ["图 2 个节点", "输入 209 个", "输出节点 nf_output"]);
    assert.equal(describeEvent(make("submitted", { mock: true, promptId: "mock-1" })).label, "已提交到上游（模拟）");
    assert.equal(describeEvent(make("execution_started", { mock: true })).label, "开始执行（模拟）");
    assert.equal(describeEvent(make("submitted", { promptId: "real-1" })).label, "已提交到上游");
});
