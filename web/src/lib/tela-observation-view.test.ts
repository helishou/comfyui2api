import test from "node:test";
import assert from "node:assert/strict";
import { observedRunStatus } from "./run-history.js";

test("Tela observation statuses in task list and detail distinguish an unknown receipt from an engine failure", () => {
    const base = { kind: "tela:video", status: "failed" as const, error: "status unavailable" };
    assert.deepEqual(observedRunStatus({...base,telaObservation:"checking"}), {label:"后台复查",color:"warning"});
    assert.deepEqual(observedRunStatus({...base,telaObservation:"archived"}), {label:"结果未核实",color:"warning"});
    assert.deepEqual(observedRunStatus({...base,status:"running"}), {label:"核对中",color:"warning"});
    assert.deepEqual(observedRunStatus(base), {label:"失败",color:"red"});
    assert.deepEqual(observedRunStatus({...base,status:"succeeded",error:null}), {label:"成功",color:"green"});
});
