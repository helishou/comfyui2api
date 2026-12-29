import type { Engine } from "./engine.js";
import { readRegistry, type OmniCandidate } from "../models/registry.js";
import { isTelaPresetId, listTelaPresets } from "../workflows/tela-preset.js";
import { prepareTelaMedia, type TelaPart } from "../runtime/tela-media.js";
import type { TelaFrame } from "../runtime/tela-options.js";
import { TELA_H3_MODEL } from "../runtime/tela-h3.js";
import { emptyMedia, type InputMedia, type MediaRole } from "../runtime/input-media.js";
import type { WorkflowDetail } from "../workflows/store.js";
import { workflowMediaInputs } from "../workflows/media-input-capability.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";

type Dict = Record<string,unknown>;
type Upload = { field:"images"|"videos"|"audios"; sourceField?:string; mimeType:string; data:Buffer };
type Part = { name:string; filename?:string; mimeType:string; data:Buffer };
type Entry = {role:MediaRole; value:unknown; field?:string; upload?:Upload; nativeKey?:string};
const groups = ["images","videos","audios"] as const;
const roles = ["images","videos","audios","firstFrame","lastFrame"] as const;
const obj = (v: unknown):Dict => v && typeof v==="object" && !Array.isArray(v) ? v as Dict : {};
const anchor = (s:string):MediaRole|undefined => /^(?:first[_-]?frame|首帧)$/i.test(s) ? "firstFrame" : /^(?:last[_-]?frame|尾帧)$/i.test(s) ? "lastFrame" : undefined;
const keyRole = (key:string): MediaRole|undefined => {
    const s=key.replace(/\[\]$/,"");
    return anchor(s) ?? (/^(?:image|images|input_reference(?:\[image_url\])?|refs?)$/.test(s) ? "images" :
        /^(?:audio|audios|audio_reference)$/.test(s) ? "audios" : /^(?:video|videos)$/.test(s) ? "videos" : undefined);
};
const mimeRole = (s:string):MediaRole|undefined => /^image\//i.test(s)?"images":/^video\//i.test(s)?"videos":/^audio\//i.test(s)?"audios":undefined;
function scalar(v:unknown) { return typeof v==="string"?v:obj(v).data??obj(v).image_url; }
export function describeSlots(d:WorkflowDetail) {
    const graph = Array.isArray(d.workflow.nodes) ? convertComfyWorkflowToApi(d.workflow) : d.workflow;
    const fields = d.config.fields ?? [], cap = workflowMediaInputs(graph,fields,d.config.outputNodes);
    const slots = new Map<string,MediaRole>();
    for(const role of groups) for(const id of cap[role]) {
        const f=fields.find(x=>x.id===id)!;
        const nodes=f.node.split(",").map(n=>n.trim());
        // An explicitly wired I2V anchor is not an interchangeable reference image.
        const pins=Object.values(graph).flatMap(row=>{
            const n=row as { class_type?:string; inputs?:Dict };
            return n.class_type==="MiniMaxH3ImageToVideo" ? Object.entries(n.inputs??{}).filter(([k,v])=>anchor(k)&&Array.isArray(v)&&nodes.includes(String(v[0]))).map(([k])=>anchor(k)!) : [];
        });
        slots.set(id,role==="images" ? anchor(f.role??"")??anchor(id)??(pins.length===1?pins[0]:"images") : role);
    }
    return {slots,cap,fields};
}
/** Compatibility with older Canvas clients that send one complete ordered media
 * list both as numbered Comfy fields and as native arrays. Only collapse a proven
 * mirror, never repeated slots in one list, distinct roles, or enriched options.
 * Run before route counts and binding so every candidate sees the same input. */
export function normalizeMirroredVideoFields(json: Dict, entries: readonly Entry[]): Dict {
    const fields = obj(json.fields);
    let changed = false;
    const next = { ...fields };
    const body = {...json};
    const plain = (value: unknown): string | undefined => {
        if (typeof value === "string") return value || undefined;
        const row = obj(value);
        if (Object.keys(row).length !== 1) return;
        const data = row.data ?? row.image_url;
        return typeof data === "string" && data ? data : undefined;
    };
    for (const [role, singular] of [["images", "image"], ["videos", "video"], ["audios", "audio"]] as const) {
        const list = json[role];
        if (!Array.isArray(list) || !list.length) continue;
        const slots = Object.keys(fields).filter(key => new RegExp("^reference_" + singular + "_[1-9]\\d*$").test(key));
        if (slots.length !== list.length) continue;
        const ordered = list.map((_, index) => "reference_" + singular + "_" + (index + 1));
        if (ordered.some((key, index) => !Object.hasOwn(fields,key) || !plain(list[index])
            || plain(fields[key]) !== plain(list[index]) || Object.hasOwn(json,key)
            || entries.filter(e => e.field === key && e.role === role).length !== 1)) continue;
        // Keep explicit field addresses for Comfy; restore numerical order
        // for Tela's projection, which reads the named fields in caller order.
        for (const key of ordered) delete next[key];
        for (const key of ordered) next[key] = fields[key];
        delete body[role];
        changed = true;
    }
    return changed ? {...body, fields: next} : json;
}

export async function collectMedia(engine:Engine, json:Dict, uploads:Upload[], parts?:Part[]) {
    const supplied=obj(json.fields), namedKeys=Object.keys(supplied), known=new Map<string,MediaRole>();
    const raw=String(json.model??"").split("::").pop()??"", model=readRegistry(engine.settings).find(m=>m.name===raw||m.alias===raw);
    if(namedKeys.length || Object.keys(json).some(k=>/^(?:reference_|f_)/.test(k)) || uploads.some(u=>u.sourceField&&!keyRole(u.sourceField))) {
        const ids=new Set(model ? [...model.workflows,...Object.values(model.routing??{}),...(model.omni?.candidates??[]).filter(c=>c.enabled).map(c=>c.workflow)] : [raw,raw+".json"]);
        const conflicts=new Set<string>();
        for(const id of ids) {
            if(!id||isTelaPresetId(id)||id===TELA_H3_MODEL)continue;
            let d; try { d=await engine.workflows.get(id); } catch {continue;}
            // Use declared input fields to collect intent, including fields absent on an incompatible candidate.
            for(const [key,role] of describeSlots(d).slots) {
                if(known.has(key)&&known.get(key)!==role)conflicts.add(key);
                else known.set(key,role);
            }
        }
        for(const k of conflicts) known.delete(k);
    }
    const entries:Entry[]=[];
    const namedRole=(key:string):MediaRole|undefined=>known.get(key)??anchor(key)??(/^reference_image(?:_\d+)?$/.test(key)?"images":/^reference_video(?:_\d+)?$/.test(key)?"videos":/^reference_audio(?:_\d+)?$/.test(key)?"audios":undefined);
    const add=(key:string,value:unknown,field?:string,upload?:Upload)=>{
        const raw=scalar(value);
        if(!upload && (typeof raw!=="string" || !raw.trim())) return;
        const mime=upload?.mimeType ?? (typeof raw==="string" ? /^data:([^;,]+)/i.exec(raw)?.[1] : undefined);
        const observed=mime?mimeRole(mime):undefined;
        const role=field?namedRole(field):keyRole(key);
        const actual=(!field && /^refs?(?:\[\])?$/.test(key))?observed??role:role??upload?.field;
        if(!actual)return;
        if(observed && (actual==="firstFrame"||actual==="lastFrame"?"images":actual)!==observed) throw new Error("输入媒体类型与槽位不一致："+key);
        entries.push({role:actual,value,...(field?{field}:{}),...(upload?{upload}:{}),nativeKey:key});
    };
    for(const [k,v] of Object.entries(supplied)) if(namedRole(k))add(k,v,k);
    for(const [k,v] of Object.entries(json)) if(!keyRole(k)&&namedRole(k))add(k,v,k);
    if(parts){
        const byData=new Map(uploads.map(u=>[u.data,u]));
        for(const part of parts) {
            const u=byData.get(part.data);
            if(u){const field=!keyRole(part.name)&&namedRole(part.name)?part.name:undefined;add(part.name,undefined,field,u);}
            else if(keyRole(part.name) && !(part.name==="audio"&&/^(true|false|on|off|auto|0|1|generate|forced|none)$/i.test(part.data.toString()))) {
                const text = part.data.toString("utf8");
                let value: unknown = text;
                const t = text.trim();
                if (t.startsWith("{")) { try { value = JSON.parse(t); } catch { /* 保留原始字符串 */ } }
                add(part.name, value);
            }
        }
    }else{
        for(const [key,v] of Object.entries(json)) if(keyRole(key)) {
            if(key==="audio" && (typeof v==="boolean"||typeof v==="string"&&/^(true|false|on|off|auto|0|1|generate|forced|none)$/i.test(v)))continue;
            for(const item of Array.isArray(v)?v:[v]) add(key,item);
        }
        for(const u of uploads)add(u.sourceField??u.field,undefined,undefined,u);
    }
    const occupied=new Set<string>(); const media=emptyMedia();
    for(const e of entries){
        if(e.field && occupied.has(e.field))throw new Error("同一输入槽重复提供素材："+e.field);
        if(e.field)occupied.add(e.field); media[e.role]++;
    }
    if(media.firstFrame>1||media.lastFrame>1)throw new Error("首帧和尾帧各只能指定一张");
    return {media,entries};
}
const entryValue=(e:Entry)=> e.upload?`data:${e.upload.mimeType};base64,${e.upload.data.toString("base64")}`:scalar(e.value);
export function bindComfy(json:Dict, detail:WorkflowDetail, entries:Entry[]) {
    if(!entries.length)return json;
    const {slots}=describeSlots(detail), fields={...obj(json.fields)}, bound=new Set<string>();
    for(const e of entries) if(e.field&&slots.get(e.field)===e.role){fields[e.field]=entryValue(e);bound.add(e.field);}
    for(const e of entries) {
        if(e.field&&slots.get(e.field)===e.role)continue;
        const id=[...slots].find(([k,r])=>r===e.role&&!bound.has(k))?.[0];
        if(!id)throw new Error(`工作流「${detail.config.title||detail.name}」没有足够的 ${e.role} 输入槽；未提交，未丢弃素材`);
        fields[id]=entryValue(e);bound.add(id);
    }
    const result:Dict={...json,fields};
    for(const k of Object.keys(result))if(keyRole(k)&& !(k==="audio"&&typeof result[k]==="boolean"))delete result[k];
    return result;
}
type VideoMediaPlan = ReturnType<typeof prepareTelaMedia>;
export type RouteMediaCheck = {
    tela: (slots?: TelaFrame[]) => ReturnType<VideoMediaPlan>;
    refOptions: boolean;
};

/** Per-request, no I/O. Eligibility and dispatch project the same validated inputs.
 * A count-only preview cannot check particular reference values. */
export function routeMediaCheck(json:Dict, entries:Entry[], uploads:Upload[], parts?:Part[]): RouteMediaCheck {
    let parsed:VideoMediaPlan|undefined, invalid:Error|undefined;
    const nativeKey=(e:Entry)=>e.role==="firstFrame"?"first_frame":e.role==="lastFrame"?"last_frame":e.role;
    return {
        refOptions: entries.some(e => Object.keys(obj(e.value)).some(k => k !== "data" && k !== "image_url")),
        tela(slots = []) {
            if (invalid) throw invalid;
            if (!parsed) {
                const body={...json}, extra:TelaPart[]=[];
                try {
                    for(const e of entries.filter(e=>e.field&&!e.upload)){
                        const key=nativeKey(e);
                        const value=Object.hasOwn(obj(e.value),"image_url") && Object.keys(obj(e.value)).length===1 ? entryValue(e) : e.value;
                        if(parts)extra.push({name:key,mimeType:"text/plain",data:Buffer.alloc(0),referenceValue:value});
                        else if(key==="first_frame"||key==="last_frame")body[key]=value;
                        else body[key]=[...(Array.isArray(body[key])?body[key] as unknown[]:body[key]?[body[key]]:[]),value];
                    }
                    const namedUploads=new Map(entries.filter(e=>e.field&&e.upload).map(e=>[e.upload!.data,nativeKey(e)]));
                    const ordered=parts?.map(p=>namedUploads.has(p.data)?{...p,name:namedUploads.get(p.data)!}:p);
                    parsed=prepareTelaMedia(body,uploads,ordered?[...extra,...ordered]:undefined);
                } catch (error) {
                    invalid = error instanceof Error ? error : new Error(String(error));
                    throw invalid;
                }
            }
            return parsed(slots);
        }
    };
}
export function workflowMediaBlocker(detail:WorkflowDetail, media:InputMedia, check?:RouteMediaCheck): string {
    const {slots,cap,fields}=describeSlots(detail);
    let reason="";
    if(check?.refOptions)reason="此工作流不能保留参考素材修饰参数";
    const n=media.images+media.firstFrame+media.lastFrame;
    if(!cap.imageCounts.includes(n))reason="可接图片数："+(cap.imageCounts.join("、")||"无");
    for(const r of roles){
        const keys=[...slots].filter(([,role])=>role===r).map(([k])=>k);
        if(media[r]>keys.length)reason=`${r} 需要 ${media[r]} 个输入槽，工作流只有 ${keys.length} 个`;
        if(media[r]<fields.filter(f=>keys.includes(f.id)&&f.required===true).length)reason="缺少工作流必需的 "+r;
    }
    return reason;
}
export async function eligibleRoutes(engine:Engine, candidates:OmniCandidate[], media:InputMedia, check?:RouteMediaCheck){
    const enabled:OmniCandidate[]=[],excluded:{workflow:string;reason:string}[]=[];
    for(const c of candidates){
        if(!c?.enabled||!c.workflow||enabled.some(x=>x.workflow===c.workflow)||excluded.some(x=>x.workflow===c.workflow))continue;
        let reason="";
        try {
            if(c.workflow===TELA_H3_MODEL||isTelaPresetId(c.workflow)){
                const preset=listTelaPresets(engine.settings).find(p=>p.id===c.workflow);
                if(!engine.tela || (isTelaPresetId(c.workflow)&&(!preset?.checkpoint||preset.loras===undefined)))reason="Tela 服务或预设未配置完整";
                const frames=preset?.frameSlots??[];
                if (!reason && check) {
                    try { check.tela(frames); } catch (error) { reason=error instanceof Error?error.message:"Tela 无法接收本次参考素材"; }
                } else if (!reason) {
                    const missing=frames.filter(k=>!media[k==="first_frame"?"firstFrame":"lastFrame"]);
                    if(missing.length && !(media.firstFrame+media.lastFrame===0 && media.images===frames.length))reason="缺少所需的首尾帧";
                }
            }else{
                reason=workflowMediaBlocker(await engine.workflows.get(c.workflow),media,check);
            }
        }catch{reason="无法核实工作流的媒体输入能力";}
        if(!reason && (c.minImages??0)>media.images+media.firstFrame+media.lastFrame)reason="低于候选声明的最少图片数："+c.minImages;
        if(reason)excluded.push({workflow:c.workflow,reason});else enabled.push(c);
    }
    return {enabled,excluded};
}
