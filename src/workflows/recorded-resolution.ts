import { estimateH3Dimensions } from "../vendor/h3/runtime-params.js";
import type { WorkflowField } from "../contracts.js";
import { resolveRoleBindings } from "./standard-fields.js";

type Dict = Record<string, unknown>;
const object = (v: unknown): Dict => v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {};
export type RecordedResolution = {
    requestedTier?: string; requestedSize?: string; submittedSize?: string;
    submittedTier?: string; aspectRatio?: string; recordedSize?: string; firstPassEstimate?: string; megapixels?: number;
};
const text = (v: unknown) => typeof v === "string" && v.length <= 80 ? v.trim() : "";
export const resolutionTier = (v: unknown) => /^(?:[1-9]\d{1,3}\s*p|[1-9](?:\.\d)?\s*k)$/i.test(text(v))
    ? text(v).replace(/\s/g,"").toUpperCase() : undefined;
const dimensions = (v: unknown) => {
    const m = /^([1-9]\d{0,4})\s*[x×]\s*([1-9]\d{0,4})(?:\s*\([^()]{1,30}\))?$/i.exec(text(v));
    return m ? m[1] + "x" + m[2] : undefined;
};
const pair = (w: unknown,h: unknown) => [w,h].every(v => (typeof v === "number" || typeof v === "string") && /^[1-9]\d{0,4}$/.test(String(v))) ? w+"x"+h : undefined;
const ratio = (v: unknown) => /^([1-9]\d{0,2})\s*:\s*([1-9]\d{0,2})(?:\s*\([^()]{1,35}\))?$/i.exec(text(v))?.slice(1,3).join(":");
const mpValue=(v:unknown) => {
    if(typeof v!=="number" && typeof v!=="string") return;
    if(typeof v==="string" && !/^\d{1,3}(?:\.\d{1,5})?$/.test(v)) return;
    const mp=Number(v); return Number.isFinite(mp) && mp>0 && mp<=100 ? mp : undefined;
};
const pick = <T>(values: unknown[], read: (v: unknown) => T | undefined) => values.map(read).find(v => v !== undefined);
export function requestedResolution(request: Dict): RecordedResolution {
    const aliases = [request.resolution,request.image_size,request.imageResolution,request.image_resolution,request.size];
    const requestedTier = pick(aliases,resolutionTier), requestedSize = pick(aliases,dimensions) ?? pair(request.width,request.height);
    const aspectRatio = pick([request.aspect_ratio,request.aspectRatio,request.ratio,...aliases],ratio);
    return { ...(requestedTier && {requestedTier}), ...(requestedSize && {requestedSize}), ...(aspectRatio && {aspectRatio}) };
}
// Whitelist values, including on imported legacy snapshots.
export function readResolution(raw: unknown): RecordedResolution {
    const s=object(raw), r:RecordedResolution={};
    for(const k of ["requestedSize","submittedSize","recordedSize","firstPassEstimate"] as const){const d=dimensions(s[k]);if(d) r[k]=d;}
    for(const k of ["requestedTier","submittedTier"] as const){const t=resolutionTier(s[k]);if(t) r[k]=t;}
    const mp=mpValue(s.megapixels); if(mp)r.megapixels=mp;
    const a=ratio(s.aspectRatio); if(a)r.aspectRatio=a;
    return r;
}
export function workflowResolution(fields: WorkflowField[], graph: Dict, request: unknown): RecordedResolution {
    const supplied = object(request);
    const r = readResolution({requestedTier:supplied.requestedTier,requestedSize:supplied.requestedSize,aspectRatio:supplied.aspectRatio});
    const bound=resolveRoleBindings(fields);
    // Read literal inputs on the prepared graph, after coercion, overrides and pruning.
    // A graph link or conflicting broadcast nodes are not evidence of a pixel dimension.
    function value(role: "width"|"height"|"aspect_ratio"|"size_option") {
        const f=fields.find(field=>field.id===bound[role]?.fieldId);
        if(!f) return;
        const v=f.node.split(",").map(id=>object(object(graph[id.trim()]).inputs)[f.input]);
        return v.length && v.every(x=>x===v[0]) ? v[0] : undefined;
    }
    const nodes=Object.values(graph).map(object);
    const native=nodes.filter(n=>/^(?:NanFengH3MultiReferenceGenerator|InfiniteCanvasH3ConfirmedGenerator)V(?:15|17)$/.test(String(n.class_type)));
    const conditioning = nodes.filter(n => ["MiniMaxH3ReferenceToVideo","MiniMaxH3ReferenceToVideo2","MiniMaxH3ImageToVideo","MiniMaxH3AudioConditioningT8","JZL_MiniMaxH3ReferenceToVideo2"].includes(String(n.class_type)));
    const explicitPixels = conditioning.map(n => pair(object(n.inputs).width,object(n.inputs).height));
    const expandedSize = explicitPixels.length && explicitPixels.every(size => size && size===explicitPixels[0]) ? explicitPixels[0] : undefined;
    const inputs=native.length===1 ? object(native[0].inputs) : {};
    // Native H3 submits aspect + MP, not literal width/height. Don't claim the estimate as the final video.
    const ar=ratio(inputs["画面比例"]), mp=inputs["百万像素"];
    const est=ar && (typeof mp==="number" || typeof mp==="string") && Number(mp)>0 && Number(mp)<=100
        ? estimateH3Dimensions({aspectRatio:ar,megapixels:mp}) : null;
    const firstPassEstimate=est ? pair(est.width,est.height) : undefined;
    const option=value("size_option"), size=pair(value("width"),value("height")) ?? dimensions(option) ?? expandedSize;
    const t=resolutionTier(option), a=ratio(value("aspect_ratio")) ?? ratio(option) ?? ar;
    const megapixels = mpValue(mp);
    return {...r,...(megapixels&&{megapixels}),...(firstPassEstimate&&!size&&{firstPassEstimate}),...(size&&{submittedSize:size}),...(t&&{submittedTier:t}),...(a&&{aspectRatio:a})};
}
export function historicalResolution(params: Dict): RecordedResolution {
    // Old snapshots can still prove saved values, but not that an opaque field was a
    // particular node input. Never read the current workflow defaults to repair history.
    if (params.resolutionSnapshot && typeof params.resolutionSnapshot === "object") return readResolution(params.resolutionSnapshot);
    const s=object(params.generationSettings), fields=object(params.fields), named=object(s.workflowParameters);
    const alias:unknown[]=[s.resolution,params.resolution,s.image_size,params.image_size,s.size,params.size,fields.resolution,fields.size,named.resolution,named["分辨率"]];
    const submission=object(params.actualSubmission ?? s.actualSubmission);
    const submittedSize=pair(submission.width,submission.height);
    const mp=pick([s.megapixels,params.megapixels,fields.megapixels,named["百万像素"]],mpValue);
    const req=pick([s.resolution,params.resolution],resolutionTier);
    const t=pick([...alias,fields.size_option],resolutionTier);
    const d=pair(named.width,named.height) ?? pair(named["宽"],named["高"]) ?? pair(s.width,s.height) ?? pair(params.width,params.height) ?? pair(fields.width,fields.height) ?? pick([...alias,fields.size_option],dimensions);
    const a=pick([s.aspectRatio,s.aspect_ratio,params.aspectRatio,params.aspect_ratio,fields.aspectRatio,fields.aspect_ratio,named["画面比例"],...alias],ratio);
    return {...(mp&&{megapixels:mp}),...(submittedSize&&{submittedSize}),...(req&&{requestedTier:req}),...(!req&&t&&{submittedTier:t}),...(d&&{recordedSize:d}),...(a&&{aspectRatio:a})};
}
