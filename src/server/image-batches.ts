import { createHash, randomUUID } from "node:crypto";
import type { EngineDatabase } from "../storage/database.js";
import type { ExecutionRoute } from "../runtime/execution-route.js";

/** Legacy fingerprints deliberately omit transient server metadata; explicit request keys bind
 * to the actual submitted JSON/files, before LLM routing or randomized seeds can change it. */
function stable(value: unknown, internal: boolean): string {
    if (Array.isArray(value)) return `[${value.map(v => stable(v, internal)).join(",")}]`;
    if (value && typeof value === "object") {
        const map = value as Record<string, unknown>;
        return `{${Object.keys(map).filter(k => internal || !k.startsWith("__")).sort()
            .map(k => JSON.stringify(k) + ":" + stable(map[k], internal)).join(",")}}`;
    }
    return JSON.stringify(value ?? null);
}

export function imageRequestFingerprint(workflow: string, values: Record<string, unknown>, repeat: number) {
    return `${workflow}|${repeat}|${stable(values, false)}${values.__executionOnly ? "|execution-only:" + stable(values.__executionOnly,true) : ""}`;
}
export function imageIdempotencyKey(fingerprint: string) {
    // Preserve task IDs already handed out by earlier gateway versions.
    return "img-" + createHash("sha1").update(fingerprint).digest("hex").slice(0, 32);
}

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function explicitImageIdentity(key: string, path: string, json: Record<string, unknown>, files: { field: string; sourceField?: string; name: string; mimeType: string; data: Buffer }[]) {
    return { key: "img-op-" + digest(key), signature: digest(stable([path, json,
        files.map(({ field, sourceField, name, mimeType, data }) => [field, sourceField, name, mimeType, digest(data)])], true)) };
}

type Row = { signature: string; task_ids: string; completed: number | null };
export type ImageBatch = { key: string; ids: string[]; completed: boolean };
export class ImageKeyConflict extends Error {}
export class LegacyImageBatchUnknown extends Error {}

/** A single small row (at most four IDs) points to the CURRENT attempt. Historical tasks
 * remain independent, permanently addressable resources, including after an allowed retry. */
export function imageBatches(db: EngineDatabase) {
    const get = db.prepare("SELECT signature, task_ids, completed FROM image_request_batches WHERE request_key = ?");
    const save = db.prepare(`INSERT INTO image_request_batches (request_key, signature, task_ids, completed) VALUES (?, ?, ?, NULL)
        ON CONFLICT (request_key) DO UPDATE SET task_ids = excluded.task_ids, completed = NULL`);
    const state = db.prepare("SELECT status, created_at FROM tasks WHERE id = ?");
    const read = (id: string) => state.get(id) as { status: string; created_at: string } | undefined;
    const failed = (status?: string) => status === "failed" || status === "cancelled";
    const done = db.prepare("UPDATE image_request_batches SET completed = ? WHERE request_key = ? AND task_ids = ? AND completed IS NULL");
    return {
        claim(key: string, signature: string, count: number, windowMs: number): ImageBatch {
            // No await or upstream calls while holding the SQLite lock.
            db.exec("BEGIN IMMEDIATE");
            try {
                const row = get.get(key) as Row | undefined;
                if (row && signature !== row.signature) throw new ImageKeyConflict("同一个 Idempotency-Key 已用于不同的图片请求");
                let ids: string[] = row ? JSON.parse(row.task_ids) : [];
                let dirty = false;
                const prior = read(ids[0] ?? key);
                const expired = (completed: number) => Date.now() - completed > windowMs;
                if (!row && !signature && count > 1 && prior && !failed(prior.status)
                    && (prior.status !== "succeeded" || !expired(Date.parse(prior.created_at)))) {
                    const media = db.prepare("SELECT json_array_length(result_json, '$.media') AS n FROM tasks WHERE id = ?").get(key);
                    if (prior.status !== "succeeded" || Number(media?.n ?? 0) < count) {
                        // Older gateways gave the other rounds random IDs and never linked them.
                        throw new LegacyImageBatchUnknown("旧版批次未记录追加轮次的身份，不能安全重发；请先核对历史产物");
                    }
                }
                if (!ids.length || (!signature && (failed(prior?.status) || (row?.completed != null && expired(row.completed))))) {
                    // First request after an upgrade may find a historical img-* task but no batch row.
                    const legacyExpired = !row && !signature && prior?.status === "succeeded" && expired(Date.parse(prior.created_at));
                    const root = row || legacyExpired || failed(prior?.status) ? "img-" + randomUUID() : key;
                    ids = Array.from({ length: count }, (_, i) => i ? `${root}-r${i + 1}` : root);
                    dirty = true;
                } else if (!signature) {
                    // Re-run only a failed additional round, never re-bill successful earlier rounds.
                    ids = ids.map((id, i) => {
                        if (!i || !failed(read(id)?.status)) return id;
                        dirty = true;
                        return "img-" + randomUUID();
                    });
                }
                if (dirty) save.run(key, signature, JSON.stringify(ids));
                db.exec("COMMIT");
                return { key, ids, completed: !dirty && row?.completed != null };
            } catch (error) { db.exec("ROLLBACK"); throw error; }
        },
        complete(batch: ImageBatch, primaryCreated: string) {
            done.run(Date.parse(primaryCreated), batch.key, JSON.stringify(batch.ids));
        },
    };
}

export type ImagePlan = { name: string; revision: string; inputsDigest: string; executionRoute?: ExecutionRoute };
export const imagePlanDigest = (value: unknown) => digest(stable(value, true));

/** The durable plan stores the workflow name, two hashes and bounded route identity.
 * Never save request bodies, uploads, prompts, credentials, model defaults or arbitrary metadata here. */
export function imagePlans(db: EngineDatabase) {
    const get = db.prepare("SELECT plan_json FROM image_request_batches WHERE request_key = ?");
    const set = db.prepare("UPDATE image_request_batches SET plan_json = ? WHERE request_key = ? AND plan_json IS NULL");
    return {
        get(key: string): ImagePlan | undefined {
            const saved = (get.get(key) as { plan_json: string | null }).plan_json;
            return saved ? JSON.parse(saved) : undefined;
        },
        bind(key: string, plan: ImagePlan) {
            set.run(JSON.stringify(plan), key);
            return this.get(key)!;
        },
    };
}

/** In-flight promises only: joined callers do not plan, compile prompts or dispatch again.
 * All binary/parameter data is released at settlement; subsequent replays use SQLite. */
export function singleFlight<T>() {
    const pending = new Map<string, Promise<T>>();
    return (key: string, work: () => Promise<T>) => {
        let promise = pending.get(key);
        if (!promise) {
            promise = Promise.resolve().then(work).finally(() => pending.delete(key));
            pending.set(key, promise);
        }
        return promise;
    };
}
