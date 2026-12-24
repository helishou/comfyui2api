import type { WorkflowField } from "../contracts.js";
import type { WorkflowDetail } from "../workflows/store.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { H3_VIDEO_RATIOS } from "../vendor/h3/video-settings.js";
import { fieldValuesForDetailed, type UploadedMedia } from "./openai-mapping.js";
import { applyDerivedFields, parseSize, pickAspectOption } from "./standard-params.js";

type Dict = Record<string, unknown>;
type Node = { class_type?: string; inputs?: Dict };
const sizes = ["resolution", "image_size", "imageResolution", "image_resolution", "size"] as const;
const aspectKeys = ["ratio", "aspect_ratio", "aspectRatio"] as const;
const native = /^(?:NanFengH3MultiReferenceGenerator|InfiniteCanvasH3ConfirmedGenerator)V(?:15|17)$/;
const conditioning = new Set(["MiniMaxH3ImageToVideo", "MiniMaxH3ReferenceToVideo", "MiniMaxH3ReferenceToVideo2", "JZL_MiniMaxH3ReferenceToVideo2"]);
const positive = (v: unknown) => (typeof v === "number" || typeof v === "string") && Number.isFinite(Number(v)) && Number(v) > 0;
const ratios = Object.keys(H3_VIDEO_RATIOS);
const ratioOf = (v: unknown) => {
    const pair = /^\s*([1-9]\d{0,2})\s*[:：/]\s*([1-9]\d{0,2})(?:\s*\([^()]*\))?\s*$/.exec(String(v ?? ""));
    return pair ? Number(pair[1]) / Number(pair[2]) : null;
};

/** Map only a proven H3 generator's primary size inputs. Thumbnail, reference-limit,
 * RTX and second-pass fields have independent meanings and must not be retargeted.
 * Synthetic fields exist only on this request's config; the stored graph is immutable. */
export function mapVideoWorkflow(detail: WorkflowDetail, request: Dict, uploads: UploadedMedia[] = [], defaults: Dict = {}) {
    const fallback = () => ({ detail, ...fieldValuesForDetailed(detail.config, request, uploads) });
    const tierKey = sizes.find(key => /^(480|720|900|1080)\s*p$/i.test(String(request[key] ?? "").trim()));
    const pixels = sizes.map(key => parseSize(request[key])).find(Boolean)
        ?? (Number.isSafeInteger(Number(request.width)) && Number.isSafeInteger(Number(request.height))
            && positive(request.width) && positive(request.height) ? {width: Number(request.width), height: Number(request.height)} : null);
    if ((!tierKey && !pixels) || (detail.config.runTarget ?? "local") !== "local") return fallback();
    const graph = Array.isArray(detail.workflow.nodes) ? convertComfyWorkflowToApi(detail.workflow) : detail.workflow;
    const nodes = Object.entries(graph) as [string, Node][];
    const generator = nodes.filter(([, n]) => native.test(String(n?.class_type)));
    const expanded = nodes.some(([, n]) => /^NanFengH3ReleaseAtStartV(?:15|17)$/.test(String(n?.class_type)));
    const targets = [...generator, ...(expanded ? nodes.filter(([, n]) => conditioning.has(String(n?.class_type))) : [])];
    if (targets.length !== 1) return fallback();
    const [id,node] = targets[0], inputs = node.inputs ?? {};
    const isNative = generator.length === 1;
    if (isNative ? !positive(inputs["百万像素"]) || typeof inputs["画面比例"] !== "string"
        : !positive(inputs.width) || !positive(inputs.height)) return fallback(); // linked dimensions are authored graph logic
    const fields = [...detail.config.fields];
    const bound = (input: string) => fields.find(f => f.node === id && f.input === input);
    const aspectField = bound("画面比例");
    const scalar = (input: string) => {
        const f = bound(input);
        const v = f ? defaults[f.id] ?? f.default : undefined;
        return v ?? inputs[input];
    };
    const baselineRatio = isNative ? ratioOf(scalar("画面比例")) : Number(scalar("width")) / Number(scalar("height"));
    const snappedRatio = baselineRatio && ratioOf(pickAspectOption(ratios,baselineRatio,1));
    const selectedRatio = [...aspectKeys, "size"].map(key => ratioOf(request[key])).find(Boolean);
    const ratio = pixels ? pixels.width / pixels.height : selectedRatio
        ?? (snappedRatio || baselineRatio);
    if (!ratio || !Number.isFinite(ratio) || ratio <= 0) return fallback();
    let width = pixels?.width, height = pixels?.height;
    if (!width || !height) {
        const short = parseInt(String(request[tierKey!]).trim(), 10);
        width = ratio >= 1 ? short * ratio : short;
        height = ratio >= 1 ? short : short / ratio;
    }
    if (Math.max(width,height) > 4096) return fallback();
    const binds = new Map<WorkflowField, string | number>();
    function bind(input: string, value: string | number, type: WorkflowField["type"], nodeId = id) {
        let field = fields.find(f => f.node === nodeId && f.input === input);
        if (!field) {
            let key = "__h3_size_" + input;
            while (fields.some(f => f.id === key)) key += "_";
            field = {id:key,node:nodeId,input,name:input,type,...(input === "百万像素" ? {step:0.001} : {})};
            fields.push(field);
        }
        // Legacy imports sometimes lose the FLOAT step; never round MiPixels to an integer.
        if (input === "百万像素" && field.type === "number" && !(field.step && field.step < 1)) {
            const index=fields.indexOf(field); field={...field,step:0.001}; fields[index]=field;
        }
        binds.set(field,value);
    }
    if (isNative) {
        const option = pickAspectOption(Array.isArray(aspectField?.options) && aspectField.options.length ? aspectField.options : ratios, width, height);
        if (!option) return fallback();
        bind("画面比例",option,"dropdown");
        bind("百万像素",width * height / (1024 ** 2),"number");
    } else {
        const grid = (v: number) => Math.max(32, Math.round(v / 32) * 32);
        bind("width",grid(width),"number");
        bind("height",grid(height),"number");
        // A latent second pass owns its own pixel budget, but shares the base
        // image's orientation. Keep it from turning a portrait request sideways.
        const option = pickAspectOption(ratios,width,height);
        if (option) for (const [nextId,next] of nodes) {
            if (/^NanFengH3LowPeakLatentUpscalerV(?:15|17)$/.test(String(next?.class_type))
                && ratioOf(next.inputs?.aspect_ratio)) bind("aspect_ratio",option,"dropdown",nextId);
        }
    }
    const clean = {...request};
    for (const key of [...sizes,...aspectKeys,"width","height"]) delete clean[key];
    const config = {...detail.config,fields};
    const result = fieldValuesForDetailed(config, clean, uploads);
    // Preserve explicit, authored size formulas on other workflow controls.
    const derivedFields = fields.filter(f => f.derive?.from?.includes("size"));
    if (derivedFields.length) {
        const derived = applyDerivedFields(derivedFields,{...clean,size:Math.round(width)+"x"+Math.round(height)});
        const deriveKeys = new Set(derivedFields.map(f => "derive:"+f.id));
        result.report.standard_unsupported = result.report.standard_unsupported.filter(r => !deriveKeys.has(r.param));
        result.report.standard_mapped = result.report.standard_mapped.filter(r => !deriveKeys.has(r.param));
        result.report.standard_mapped.push(...derived.applied);
        result.report.standard_unsupported.push(...derived.ignored);
        for (const [key,value] of Object.entries(derived.values)) {
            if (!result.report.used.some(r => r.field===key)) result.values[key]=value;
        }
    }
    for (const [field,value] of binds) {
        if (Object.hasOwn(result.values,field.id)) continue; // explicit field, params or node.input override
        result.values[field.id]=value;
        result.report.standard_mapped.push({param: pixels ? "size" : tierKey!, mapped_to:field.id,note:field.name});
    }
    return {detail:{...detail,config},...result};
}
