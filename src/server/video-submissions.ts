import crypto from "node:crypto";
import type { EngineDatabase } from "../storage/database.js";

type Reservation = { request_id: string; model: string; workflow_revision: string | null; task_id: string; execution_only_digest: string | null };
type Receipt = Omit<Reservation, "task_id" | "execution_only_digest"> & {execution_only_digest?:string} & { object: "canvas.video_submission.v1"; outcome: "accepted" | "pending" | "not_submitted"; task_id?: string };

const reservedOnly = `EXISTS(SELECT 1 FROM tasks provision WHERE provision.id=r.task_id
        AND json_valid(provision.params_json) AND json_extract(provision.params_json,'$.provisionPhase')='waiting')
        AND NOT EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=r.task_id
            AND e.type IN ('submitted','submission_intent','submission_accepted','comfy.submit_intent'))`;

/** An append-only request ID reservation prevents repeated or concurrent execution.
 * No request payload, references, URL or credentials are stored in this ledger. */
export function videoSubmissions(db: EngineDatabase) {
    const insert = db.prepare("INSERT OR IGNORE INTO video_submissions (request_id, model, workflow_revision, task_id, execution_only_digest) VALUES (?, ?, ?, ?, ?)");
    const read = db.prepare("SELECT request_id, model, workflow_revision, task_id, execution_only_digest FROM video_submissions WHERE request_id = ?");
    // A waiting/preparing task row is useful for the task center but is not
    // evidence that the gateway admitted the request. The persisted preparation phase is
    // updated on the actual admission boundary.
    const select = db.prepare(`SELECT r.request_id, r.model, r.workflow_revision, r.task_id, r.not_submitted, r.execution_only_digest,
        EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id) AND NOT (${reservedOnly}) AS accepted,
        (${reservedOnly}) AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=r.task_id AND t.status IN ('failed','cancelled')) AS terminal_waiting
        FROM video_submissions r WHERE r.request_id = ?`);
    const reject = db.prepare(`UPDATE video_submissions AS r SET not_submitted = 1 WHERE request_id = ?
        AND (NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.task_id)
        OR (EXISTS(SELECT 1 FROM tasks t WHERE t.id=r.task_id AND t.status IN ('failed','cancelled')) AND (${reservedOnly})))`);
    /** Terminal pre-admission rows may be reconciled without contacting providers.
     * Never guess that an active row belongs to a stopped process. */
    function recoverInterruptedProvision() {
        db.prepare(`UPDATE video_submissions AS r SET not_submitted=1 WHERE r.not_submitted=0 AND (${reservedOnly})
            AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=r.task_id AND t.status IN ('failed','cancelled'))`).run();
    }
    return {
        recoverInterruptedProvision,
        reserve(requestId: string, model: string, expectedRevision: string | null, strictDigest?: string) {
            const fresh = !!insert.run(requestId, model, expectedRevision, crypto.randomUUID(), strictDigest ?? null).changes;
            return { fresh, row: read.get(requestId) as Reservation };
        },
        rejectBeforeExecution(requestId: string) {
            reject.run(requestId);
        },
        lookup(requestId: string): Receipt | null {
            const row = select.get(requestId) as (Reservation & { accepted: number; not_submitted: number; terminal_waiting:number }) | undefined;
            if (!row) return null;
            const { accepted, not_submitted, terminal_waiting, task_id, execution_only_digest, ...identity } = row;
            return { ...identity, ...(execution_only_digest ? {execution_only_digest}:{}), object: "canvas.video_submission.v1",
                outcome: accepted ? "accepted" : not_submitted || terminal_waiting ? "not_submitted" : "pending",
                ...(accepted ? { task_id } : {}) };
        },
    };
}
