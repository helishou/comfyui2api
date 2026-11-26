import assert from "node:assert/strict";
import test from "node:test";

import { openEngineDatabase } from "../storage/database.js";
import {
    DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, MIN_RETENTION_DAYS,
    pruneByRetention, resolveRetentionDays, retentionOf,
} from "../storage/retention.js";

test("保留期：非法值一律回落 0（不清理），有效值钳在 1 到 3650 之间", () => {
    assert.equal(resolveRetentionDays(undefined), DEFAULT_RETENTION_DAYS);
    assert.equal(resolveRetentionDays(""), DEFAULT_RETENTION_DAYS);
    assert.equal(resolveRetentionDays("abc"), DEFAULT_RETENTION_DAYS);
    assert.equal(resolveRetentionDays(-5), DEFAULT_RETENTION_DAYS);
    assert.equal(resolveRetentionDays(0), DEFAULT_RETENTION_DAYS);
    assert.equal(resolveRetentionDays("7"), 7);
    assert.equal(resolveRetentionDays(1.9), MIN_RETENTION_DAYS);
    assert.equal(resolveRetentionDays(99999), MAX_RETENTION_DAYS);
});

test("保留期：settings 优先于 env，settings 没值才看 env", () => {
    const empty = { get: () => undefined };
    assert.deepEqual(retentionOf(empty, { COMFYUI2API_RETENTION_LOG_DAYS: "30", COMFYUI2API_RETENTION_EVENT_DAYS: "7" }), { logDays: 30, eventDays: 7 });

    const stored = { get: (key: string) => (key === "data.retention.logDays" ? 14 : undefined) };
    assert.deepEqual(retentionOf(stored, { COMFYUI2API_RETENTION_LOG_DAYS: "30", COMFYUI2API_RETENTION_EVENT_DAYS: "7" }), { logDays: 14, eventDays: 7 });
});

test("保留期：只删过期日志与事件，天数为 0 的项一条不删", () => {
    const db = openEngineDatabase(":memory:");
    try {
        const insertLog = db.prepare("INSERT INTO generation_logs (id, status, workflow, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
        const now = new Date().toISOString();
        insertLog.run("old", "success", "A.json", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
        insertLog.run("new", "success", "A.json", now, now, now);
        // task_events.id 是自增整数，不能自己给。
        const insertEvent = db.prepare("INSERT INTO task_events (task_id, type, created_at) VALUES (?, ?, ?)");
        insertEvent.run("t1", "queued", "2020-01-01T00:00:00.000Z");
        insertEvent.run("t1", "queued", new Date().toISOString());

        const untouched = pruneByRetention(db, { logDays: 0, eventDays: 0 });
        assert.deepEqual([untouched.logs, untouched.events], [0, 0]);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM generation_logs").get()!.n, 2);

        const pruned = pruneByRetention(db, { logDays: 7, eventDays: 7 });
        assert.deepEqual([pruned.logs, pruned.events], [1, 1]);
        const ids = db.prepare("SELECT id FROM generation_logs").all().map((row) => row.id);
        assert.deepEqual(ids, ["new"], "新日志与任务本身都留着，只清过期日志");
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM task_events").get()!.n, 1);
    } finally {
        db.close();
    }
});
