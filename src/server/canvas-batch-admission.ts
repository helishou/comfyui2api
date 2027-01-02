import type { EngineDatabase } from "../storage/database.js";
import { CanvasBatchError } from "./canvas-batch-journal.js";

const TTL = 120_000;
type Waiter = { group?:string; resolve:()=>void; reject:(error:unknown)=>void; signal:AbortSignal; abort:()=>void };

/** A short dispatch turn plus an explicit batch reservation. Unlike the old
 * resource hold, this gates admission; existing accepted work is untouched.
 * A lease is renewable but never infinite if its owner disappears. */
export class CanvasBatchAdmission {
    private queue:Waiter[]=[];
    private held=false;
    private timer?:ReturnType<typeof setTimeout>;
    private closed=false;
    constructor(private readonly db:EngineDatabase,private readonly now=Date.now) {
        db.exec(`CREATE TABLE IF NOT EXISTS canvas_batch_admission (
          batch_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, state TEXT NOT NULL
        ); CREATE UNIQUE INDEX IF NOT EXISTS canvas_batch_admission_owner ON canvas_batch_admission(state) WHERE state='active';`);
        this.expire();
    }
    private expire(){
        this.db.prepare("UPDATE canvas_batch_admission SET state='expired' WHERE state IN ('ready','active') AND expires_at<=?").run(this.now());
    }
    private row(id:string){return this.db.prepare("SELECT * FROM canvas_batch_admission WHERE batch_id=?").get(id);}
    private owner(){this.expire();return this.db.prepare("SELECT batch_id,expires_at FROM canvas_batch_admission WHERE state='active'").get();}
    renew(id:string){
        this.expire();
        this.db.prepare(`INSERT INTO canvas_batch_admission VALUES(?,?,'ready') ON CONFLICT(batch_id) DO UPDATE SET
          expires_at=excluded.expires_at,state=CASE WHEN state='active' THEN 'active' ELSE 'ready' END`).run(id,this.now()+TTL);
        this.pump();
    }
    release(id:string){
        this.db.prepare("UPDATE canvas_batch_admission SET state='released' WHERE batch_id=?").run(id);
        this.pump();
    }
    state(id:string){
        this.expire();const r=this.row(id);return r?{state:String(r.state),expiresAt:Number(r.expires_at)}:undefined;
    }
    liveIds(){this.expire();return this.db.prepare("SELECT batch_id FROM canvas_batch_admission WHERE state IN ('active','ready') ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, rowid").all().map(r=>String(r.batch_id));}
    status(){
        const owner=this.owner();
        return {owner:owner?String(owner.batch_id):null,expiresAt:owner?Number(owner.expires_at):null,waiting:this.queue.length};
    }
    private pump(){
        if(this.timer){clearTimeout(this.timer);this.timer=undefined;}
        if(this.closed)return;
        const owner=this.owner();
        const deadline=this.db.prepare("SELECT min(expires_at) AS at FROM canvas_batch_admission WHERE state IN ('ready','active')").get()?.at;
        if(typeof deadline==="number"){
            this.timer=setTimeout(()=>{this.timer=undefined;this.pump();},Math.max(1,deadline-this.now()));
            this.timer.unref();
        }
        // Expired/released groups may not silently submit without a renewed
        // explicit lease. Drop their waiters, leaving original receipts intact.
        for(const w of [...this.queue])if(w.group&&!["ready","active"].includes(String(this.row(w.group)?.state))){
            this.queue.splice(this.queue.indexOf(w),1);w.signal.removeEventListener("abort",w.abort);
            w.reject(new CanvasBatchError(409,"批次排队租约已释放或过期，未提交本段"));
        }
        if(this.held)return;
        const next=owner?this.queue.find(w=>w.group===owner.batch_id):this.queue[0];
        if(!next)return;
        this.queue.splice(this.queue.indexOf(next),1);
        if(next.group&&!owner){
            this.db.prepare("UPDATE canvas_batch_admission SET state='active' WHERE batch_id=? AND state='ready'").run(next.group);
        }
        this.held=true;next.signal.removeEventListener("abort",next.abort);next.resolve();
        // Schedule expiration for a newly acquired owner, even with no waiter.
        if(!owner&&next.group)this.pump();
    }
    async take(group:string|undefined,signal:AbortSignal,onWait?:()=>void){
        signal.throwIfAborted();
        // On-demand/direct requests (no canvas batch in progress) do not participate
        // in the canvas batch dispatch gate: serializing them there would starve a
        // Tela handoff behind a ComfyUI startup hold. When an active canvas batch
        // owns the gate, unrelated requests still queue behind it as before.
        if (group === undefined && !this.owner()) return () => {};
        this.expire();
        if(group&&!["ready","active"].includes(String(this.row(group)?.state)))throw new CanvasBatchError(409,"批次未持有有效排队租约，未提交本段");
        await new Promise<void>((resolve,reject)=>{
            const w:Waiter={group,resolve,reject,signal,abort:()=>{
                const index=this.queue.indexOf(w);if(index>=0)this.queue.splice(index,1);
                reject(signal.reason);this.pump();
            }};
            const owner=this.owner();
            if(this.held||owner&&owner.batch_id!==group||this.queue.length)onWait?.();
            this.queue.push(w);signal.addEventListener("abort",w.abort,{once:true});this.pump();
        });
        let released=false;
        const release=()=>{if(released)return;released=true;this.held=false;this.pump();};
        if(signal.aborted){release();signal.throwIfAborted();}
        if(group&&this.state(group)?.state!=="active"){release();throw new CanvasBatchError(409,"批次排队租约已失效，未提交本段");}
        return release;
    }
    close(){this.closed=true;if(this.timer)clearTimeout(this.timer);this.timer=undefined;
        for(const w of this.queue.splice(0)){w.signal.removeEventListener("abort",w.abort);w.reject(new CanvasBatchError(503,"网关关闭，尚未提交"));}
    }
}
