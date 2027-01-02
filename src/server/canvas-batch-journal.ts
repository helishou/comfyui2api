import type { EngineDatabase } from "../storage/database.js";
import { cleanText } from "../runtime/generation-settings.js";
import { z } from "zod";

const identity = z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/);
const segment = z.object({
    key: identity, label: z.string().min(1).max(120), model: z.string().min(1).max(256),
    dependsOn: identity.optional(),
    externalDependency: z.object({key:identity,kind:z.enum(["tail_frame","video","motion_context"]),label:z.string().min(1).max(120)}).strict().optional(),
}).strict();
const manifest = z.object({ id: identity, queuePolicy:z.literal("exclusive").optional(), segments: z.array(segment).min(1).max(2000) }).strict().superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.segments.forEach(s => {
        if (seen.has(s.key) || s.dependsOn && (!seen.has(s.dependsOn) || s.externalDependency)) ctx.addIssue({ code:"custom", message:"批次片段重复或依赖顺序无效" });
        seen.add(s.key);
    });
});
const report = z.object({
    key: identity, state: z.enum(["waiting","blocked","reused","written_back","archived","selection_skipped","failed","cancelled","reconciling","awaiting_confirmation"]),
    error: z.string().max(12000).optional(),
}).strict();
export class CanvasBatchError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

/** A journal, not a second executor. Manifest rows are planned work, and only
 * exact request reservations/task receipts can prove gateway admission. */
export function canvasBatchJournal(db: EngineDatabase) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS canvas_video_batches (
            id TEXT PRIMARY KEY, manifest_json TEXT NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS canvas_video_batch_reports (
            batch_id TEXT NOT NULL, segment_key TEXT NOT NULL, state TEXT NOT NULL, error TEXT,
            updated_at TEXT NOT NULL, PRIMARY KEY(batch_id,segment_key)
        );
        CREATE TABLE IF NOT EXISTS canvas_video_batch_requests (
            request_id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, segment_key TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS canvas_video_batch_requests_group ON canvas_video_batch_requests(batch_id,segment_key,created_at);
    `);
    const get = db.prepare("SELECT * FROM canvas_video_batches WHERE id=?");
    const getManifest = (id: string) => {
        const row = get.get(id);
        if (!row) throw new CanvasBatchError(404,"画布批次不存在");
        return { row, value: manifest.parse(JSON.parse(String(row.manifest_json))) };
    };
    const assertSegment = (id: string, key: string) => {
        if (!getManifest(id).value.segments.some(s => s.key === key)) throw new CanvasBatchError(409,"片段不属于该批次");
    };
    const requests = db.prepare(`SELECT b.request_id AS requestId,b.segment_key AS segmentKey,r.task_id AS taskId,
        CASE WHEN r.not_submitted=1 THEN 'not_submitted' WHEN t.id IS NULL AND tomb.task_id IS NULL THEN 'unverified'
             ELSE coalesce(t.status,tomb.terminal_status) END AS status,
        t.progress,t.error,t.executor,
        CASE WHEN t.id IS NOT NULL THEN 1 ELSE 0 END AS hasTask,
        CASE WHEN json_valid(t.params_json) THEN json_extract(t.params_json,'$.engineContinuation') END AS latent,
        CASE WHEN json_valid(t.params_json) THEN json_extract(t.params_json,'$.telaVideoContinuation') END AS video
        FROM canvas_video_batch_requests b LEFT JOIN video_submissions r ON r.request_id=b.request_id
        LEFT JOIN tasks t ON t.id=r.task_id LEFT JOIN task_tombstones tomb ON tomb.task_id=r.task_id
        WHERE b.batch_id=? ORDER BY b.created_at,b.request_id`);
    const continuation = (raw: unknown) => {
        if (typeof raw !== "string") return undefined;
        let v: Record<string,unknown>;
        try { v=JSON.parse(raw); } catch { return undefined; }
        if (!v || typeof v!=="object" || Array.isArray(v)) return undefined;
        return Object.fromEntries(["requestedMode","resolvedMode","mode","mechanism","loaded","saved","sourceTaskId","latentSource","prefixFrames","generatedFrames","saveRequested","latentCapability"]
            .filter(k=>typeof v[k]==="boolean" || typeof v[k]==="number" || typeof v[k]==="string" && String(v[k]).length<=256)
            .map(k=>[k,typeof v[k]==="string"?cleanText(String(v[k])):v[k]]));
    };
    const details = (id: string) => {
        const {row,value}=getManifest(id);
        const reports = new Map(db.prepare("SELECT * FROM canvas_video_batch_reports WHERE batch_id=?").all(id).map(r=>[r.segment_key,r]));
        const byKey = new Map<string,Array<Record<string,unknown>>>();
        for (const raw of requests.all(id)) {
            const {segmentKey,latent,video,error,hasTask,...rest}=raw;
            const args=byKey.get(String(segmentKey))??[];
            args.push({...rest,hasTask:Boolean(hasTask),error:typeof error==="string"?cleanText(error):null,continuation:continuation(video??latent)});
            byKey.set(String(segmentKey),args);
        }
        return {id,createdAt:String(row.created_at),...(value.queuePolicy?{queuePolicy:value.queuePolicy}:{}),segments:value.segments.map(s=>{
            const r=reports.get(s.key);
            return {...s,label:cleanText(s.label),model:cleanText(s.model),...(s.externalDependency?{externalDependency:{...s.externalDependency,label:cleanText(s.externalDependency.label)}}:{}),canvasState:String(r?.state??"waiting"),canvasError:r?.error??null,attempts:byKey.get(s.key)??[]};
        })};
    };
    return {
        register(raw: unknown) {
            const parsed=manifest.safeParse(raw);
            if(!parsed.success) throw new CanvasBatchError(400,"无效的画布批次清单："+parsed.error.issues[0].message);
            const v=parsed.data, serialized=JSON.stringify(v);
            db.prepare("INSERT OR IGNORE INTO canvas_video_batches VALUES (?,?,?)").run(v.id,serialized,new Date().toISOString());
            if(get.get(v.id)?.manifest_json!==serialized) throw new CanvasBatchError(409,"批次身份已存在，清单不可变");
            return details(v.id);
        },
        bind(id: string,key: string,requestId: string) {
            assertSegment(id,key);
            const existing=db.prepare("SELECT batch_id,segment_key FROM canvas_video_batch_requests WHERE request_id=?").get(requestId);
            if(!existing&&db.prepare("SELECT 1 FROM video_submissions WHERE request_id=?").get(requestId))
                throw new CanvasBatchError(409,"已存在的独立提交不可补写批次归属");
            db.prepare("INSERT OR IGNORE INTO canvas_video_batch_requests VALUES (?,?,?,?)").run(requestId,id,key,new Date().toISOString());
            const row=db.prepare("SELECT batch_id,segment_key FROM canvas_video_batch_requests WHERE request_id=?").get(requestId);
            if(row?.batch_id!==id||row.segment_key!==key) throw new CanvasBatchError(409,"原请求已登记至另一个批次或片段");
        },
        report(id:string,raw:unknown) {
            const parsed=report.safeParse(raw);
            if(!parsed.success) throw new CanvasBatchError(400,"无效的片段回写状态");
            const v=parsed.data;assertSegment(id,v.key);
            db.prepare(`INSERT INTO canvas_video_batch_reports VALUES(?,?,?,?,?)
                ON CONFLICT(batch_id,segment_key) DO UPDATE SET state=excluded.state,error=excluded.error,updated_at=excluded.updated_at`)
                .run(id,v.key,v.state,v.error?cleanText(v.error):null,new Date().toISOString());
            return {ok:true};
        },
        policy(id:string){return getManifest(id).value.queuePolicy;},
        details,
        list(limit=20,priority:string[]=[]) {
            const ids=new Set([...priority,...db.prepare("SELECT id FROM canvas_video_batches ORDER BY created_at DESC,id DESC LIMIT ?").all(limit).map(r=>String(r.id))]);
            return {data:[...ids].map(id=>details(id))};

        },
    };
}
