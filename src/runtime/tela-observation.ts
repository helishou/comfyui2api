/** Receipt-only observation; wall-clock elapsed_s is not evidence that a render advanced. */
export type TelaObservationPolicy = {
    pollMs:number; statusTimeoutMs:number; firstRetryMs:number; retryMs:number; minUnavailableMs:number;
    stallWarnMs:number; stallLimitMs:number; probeMs:number; lateDelaysMs:number[];
};
export function observationPolicy(options:Partial<TelaObservationPolicy> = {}):TelaObservationPolicy {
    const ms=(value:unknown,fallback:number)=>typeof value==="number" && Number.isSafeInteger(value) && value>0 && value<=0x7fffffff ? value:fallback;
    const env=(key:string,fallback:number)=>ms(Number(process.env["COMFYUI2API_TELA_"+key+"_MS"]),fallback);
    const warn=ms(options.stallWarnMs,env("STALL_WARN",90_000));
    return {pollMs:ms(options.pollMs,1000),statusTimeoutMs:ms(options.statusTimeoutMs,env("STATUS_TIMEOUT",4000)),
        firstRetryMs:ms(options.firstRetryMs,2500),retryMs:ms(options.retryMs,5000),
        minUnavailableMs:ms(options.minUnavailableMs,env("UNAVAILABLE",30_000)),stallWarnMs:warn,
        stallLimitMs:Math.max(warn,ms(options.stallLimitMs,env("STALL_LIMIT",25*60_000))),
        probeMs:ms(options.probeMs,15_000),
        lateDelaysMs:(options.lateDelaysMs??[30_000,120_000,300_000,900_000]).slice(0,8).map(n=>ms(n,30_000))};
}
export type ReceiptWatch = {at:number; stage:string; percent:number; preview:number; unavailableAt?:number; misses?:number};
export type LateWatch = {attempts:number; nextAt:number|null; reason:string; originalGone?:boolean};
/** Give a busy listener a longer read window after consecutive misses, bounded at
 * 30s (or the explicitly configured base when it is longer). No extra POST. */
export function statusReadTimeout(base:number,misses:number) {
    return Math.min(Math.max(base,30_000),base*2**Math.min(3,Math.max(0,misses)));
}
export type TelaJob = {id?:unknown;status?:string;progress?:number;preview_seq?:number;created_at?:unknown;error?:{message?:string}|string};
export function nativeCancelled(job:TelaJob) {
    const message=typeof job.error==="string"?job.error:job.error?.message;
    return ["cancelled","canceled"].includes(job.status??"") || (job.status==="failed" && /^(cancelled|canceled)$/i.test(message??""));
}
export function advance(w:ReceiptWatch,job:TelaJob,now:number):ReceiptWatch {
    const pct=typeof job.progress==="number"&&Number.isFinite(job.progress)&&job.progress>=0&&job.progress<=100?job.progress:-1;
    const seq=typeof job.preview_seq==="number"&&Number.isSafeInteger(job.preview_seq)&&job.preview_seq>=0?job.preview_seq:-1;
    const promoted=w.stage==="queued" && job.status==="in_progress";
    const stage=promoted || !w.stage ? job.status! : w.stage;
    const changed=promoted || pct>w.percent || seq>w.preview;
    return {...w,stage,percent:Math.max(w.percent,pct),preview:Math.max(w.preview,seq),at:changed?now:w.at};
}
/** One timer and two concurrent reads regardless of the number of old failed tasks.
 * Due time and attempts are stored on each task before issuing a read. */
export class LateQueue {
    private due=new Map<string,number>(); private timer?:ReturnType<typeof setTimeout>; private active=0; private closed=false;
    constructor(private readonly check:(id:string)=>Promise<void>){}
    add(id:string,at:number) {if(this.closed)return;this.due.set(id,at);this.arm();}
    close(){this.closed=true;clearTimeout(this.timer);this.due.clear();}
    private arm(){
        clearTimeout(this.timer);
        if(this.closed || this.active>=2 || !this.due.size)return;
        let first=Infinity;for(const at of this.due.values())first=Math.min(first,at);
        this.timer=setTimeout(()=>{
            for(const [id,at] of this.due) {
                if(this.active>=2)break;
                if(at>Date.now())continue;
                this.due.delete(id);this.active++;
                void this.check(id).catch(()=>{}).finally(()=>{this.active--;this.arm();});
            }
            this.arm();
        },Math.max(0,Math.min(0x7fffffff,first-Date.now())));this.timer.unref();
    }
}
