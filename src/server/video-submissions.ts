import crypto from "node:crypto";
import type { EngineDatabase } from "../storage/database.js";

type Reservation = { request_id: string; model: string; workflow_revision: string | null; task_id: string };
type Receipt = Omit<Reservation, "task_id"> & { object: "canvas.video_submission.v1"; outcome: "accepted" | "pending" | "not_submitted"; task_id?: string };

/** An append-only request ID reservation prevents repeated or concurrent execution.
 * No request payload, references, URL or credentials are stored in this ledger. */
export function videoSubmissions(db: EngineDatabase) {
    const insert = db.prepare("INSERT OR IGNORE INTO video_submissions (request_id, model, workflow_revision, task_id) VALUES (?, ?, ?, ?)");
    const read = db.prepare("SELECT request_id, model, workflow_revision, task_id FROM video_submissions WHERE request_id = ?");
    const select = db.prepare(`SELECT r.request_id, r.model, r.workflow_revision, r.task_id, r.not_submitted,
        EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id) AS accepted FROM video_submissions r WHERE r.request_id = ?`);
    const reject = db.prepare(`UPDATE video_submissions SET not_submitted = 1 WHERE request_id = ?
        AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = video_submissions.task_id)`);
    return {
        reserve(requestId: string, model: string, expectedRevision: string | null) {
            const fresh = !!insert.run(requestId, model, expectedRevision, crypto.randomUUID()).changes;
            return { fresh, row: read.get(requestId) as Reservation };
        },
        rejectBeforeExecution(requestId: string) {
            reject.run(requestId);
        },
        lookup(requestId: string): Receipt | null {
            const row = select.get(requestId) as (Reservation & { accepted: number; not_submitted: number }) | undefined;
            if (!row) return null;
            const { accepted, not_submitted, task_id, ...identity } = row;
            return { ...identity, object: "canvas.video_submission.v1",
                outcome: accepted ? "accepted" : not_submitted ? "not_submitted" : "pending",
                ...(accepted ? { task_id } : {}) };
        },
    };
}
