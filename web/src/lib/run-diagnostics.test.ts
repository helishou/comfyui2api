import assert from "node:assert/strict";
import test from "node:test";
import { contentSource, telaInputNote, diagnosticJson, diagnosticText, eventLabel, resolveRunLog, runAdvice } from "./run-diagnostics";
import type { GenerationLog, RunDetail } from "../api";

test("diagnostics hide inline media, nested auth fields, signed query parameters and bearer values", () => {
    const data = { fields: [{ apiKey: "private-A", access_token: "private-B", image: "data:image/jpeg;base64,YWJjZA==", width: 768 }],
        diagnostic: "GET https://host/r?foo=1&x-amz-signature=private-C Bearer private-D", node: 7 };
    const view = diagnosticJson(data);
    assert.doesNotMatch(view, /private-|YWJjZA/);
    assert.match(view, /"width": 768/);
    assert.match(view, /foo=1/);
    assert.equal(data.fields[0].apiKey, "private-A");
    assert.equal(diagnosticText("42(KSampler): steps required"), "42(KSampler): steps required");
});
test("advice is based on the run state and available evidence", () => {
    assert.match(runAdvice("failed","Prompt outputs failed validation:\n47(X): model missing")!, /节点/);
    assert.match(runAdvice("failed","CUDA out of memory")!, /显存/);
    assert.equal(runAdvice("succeeded","out of memory"),null);
    assert.match(runAdvice("running","上游提交状态未确认")!, /避免重复/);
    assert.doesNotMatch(runAdvice("awaiting_confirmation", null)!, /上游/);
    assert.equal(runAdvice("failed","a different error"),null);
});
test("log selection is scoped to the active run and identifies broken links", () => {
    const logs = ["latest", "older"].map(id => ({ id } as GenerationLog));
    assert.equal(resolveRunLog(logs,"older").log.id,"older");
    assert.equal(resolveRunLog(logs,"other-run").log.id,"latest");
    assert.equal(resolveRunLog(logs,"other-run").missing,true);
    assert.equal(resolveRunLog(logs,null).missing,false);
    assert.equal(resolveRunLog([],null).log,undefined);
});
test("timeline localizes known states but preserves unknown event types", () => {
    const base = { id: 1, taskId: "t", createdAt: "", payload: { status: "succeeded" } };
    assert.equal(eventLabel({ ...base, type: "status" }), "状态变更：成功");
    assert.equal(eventLabel({ ...base, type: "submission_accepted" }), "上游已接收");
    assert.equal(eventLabel({ ...base, type: "custom-event" }), "custom-event");
});

test("task snapshots and historical logs never borrow one another's inputs", () => {
    const logs = ["new", "old"].map(id => ({ id } as GenerationLog));
    const own = { task: { kind: "tela:video" } as RunDetail["task"], logs };
    assert.equal(contentSource(own, null).log, undefined);
    assert.equal(contentSource(own, "old").log?.id, "old");
    assert.deepEqual(contentSource(own, "another-task"), { tela: true, log: undefined, missing: true });
    assert.equal(contentSource({ task: null, logs }, null).log?.id, "new");
    assert.equal(contentSource({ task: null, logs }, "old").log?.id, "old");
});
test("only all five explicit zero values prove text-only generation", () => {
    const zero = { reference_count: 0, video_reference_count: 0, audio_reference_count: 0, first_frame: false, last_frame: false };
    assert.match(telaInputNote({ submittedReferences: [], taskParameters: zero })!, /未使用/);
    assert.match(telaInputNote({ submittedReferences: [], taskParameters: { ...zero, last_frame: true } })!, /未保存/);
    assert.match(telaInputNote({})!, /未保存/);
    assert.equal(telaInputNote({ submittedReferences: [{ type: "image" }] }), undefined);
});
test("uncertain Tela outcomes recommend confirming the original task, not submitting again", () => {
    assert.match(runAdvice("failed", "重启前未保存 Tela 任务回执，无法确认是否已提交")!, /避免重复提交/);
    assert.match(runAdvice("failed", "Tela 服务地址已变更，请恢复原地址后查询旧任务")!, /恢复/);
});
