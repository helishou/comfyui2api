import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyHistoryLocation, isTaskHistoryPath, isOutputGalleryPath, OUTPUT_GALLERY_PATH, runDetailPath } from "./task-views";
import { outputsForLog, canClearRunLogs, RUN_STATUS_OPTIONS, runStatusLabel } from "./run-history";

test("the canonical history and old log bookmark share one destination; gallery stays independent", () => {
    for (const path of ["/tasks", "/tasks/", "/logs", "/LOGS/"]) assert.equal(isTaskHistoryPath(path), true, path);
    for (const path of ["/", "/stats", "/tasks-old", "/logs/backups", OUTPUT_GALLERY_PATH, "/tasks/gallery/unknown"]) {
        assert.equal(isTaskHistoryPath(path), false, path);
    }
    assert.equal(isOutputGalleryPath(OUTPUT_GALLERY_PATH), true);
    assert.equal(isOutputGalleryPath("/TASKS/GALLERY/"), true);
    assert.equal(isOutputGalleryPath("/tasks/gallery/unknown"), false);
});

test("navigation uses the opaque server identity without dropping punctuation or exposing it as a path", () => {
    for (const id of ["task:aa/b?# +中", "log:x", "task:log:x"]) {
        const url = new URL(runDetailPath(id), "https://example.net");
        assert.equal(url.pathname, "/tasks");
        assert.equal(url.searchParams.get("run"), id);
        assert.equal(url.searchParams.has("log"), false);
        const source = new URL(runDetailPath(id, "log#? &来源"), url);
        assert.equal(source.searchParams.get("run"), id);
        assert.equal(source.searchParams.get("log"), "log#? &来源");
    }
});

test("only settled runs with attached generation logs can have logs cleared", () => {
    for (const status of ["queued", "running", "awaiting_confirmation"] as const) {
        assert.equal(canClearRunLogs({ status, logCount: 2 }), false);
    }
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
        assert.equal(canClearRunLogs({ status, logCount: 0 }), false);
        assert.equal(canClearRunLogs({ status, logCount: 2 }), true);
    }
});

test("filters send canonical statuses; older success logs still render their localized status", () => {
    assert.deepEqual(RUN_STATUS_OPTIONS.map((item) => item.value), ["", "active", "queued", "running", "succeeded", "failed", "cancelled", "awaiting_confirmation"]);
    assert.equal(runStatusLabel("success"), runStatusLabel("succeeded"));
});


test("legacy path replacement preserves the original query string (including opaque detail id) and fragment", () => {
    const old = new URL("https://engine.example/logs/?run=task%3Aa%2Fb&source=old#receipt");
    assert.deepEqual(legacyHistoryLocation(old), { pathname: "/tasks", search: "?run=task%3Aa%2Fb&source=old", hash: "#receipt" });
});


test("preview links for an archived log are the normalized canonical media, including old key shapes", () => {
    const outputs = [{ storageKey: "output:x", url: "/media/output%3Ax" }, { url: "/media/y" }];
    assert.deepEqual(outputsForLog([null, 3, { storage_key: "output:x" }, { url: "/media/other" }], outputs), [outputs[0]]);
    assert.deepEqual(outputsForLog({ foo: true }, outputs), []);
});
