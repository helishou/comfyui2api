import assert from "node:assert/strict";
import test from "node:test";

import { standardRoleEdit, workflowDraftBlockReason } from "./workflow-draft.js";

test("run and server-side field changes wait for a saved configuration", () => {
    assert.equal(workflowDraftBlockReason(false, false), undefined);
    assert.match(workflowDraftBlockReason(true, false)!, /保存/);
    assert.match(workflowDraftBlockReason(false, true)!, /正在更新/);
    assert.match(workflowDraftBlockReason(true, true)!, /正在更新/);
});

test("clearing a role survives JSON serialization while keeping selection typed", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(standardRoleEdit(undefined))), { role: "" });
    assert.deepEqual(standardRoleEdit("seed"), { role: "seed" });
});
