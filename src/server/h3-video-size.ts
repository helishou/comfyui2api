import type { WorkflowField } from "../contracts.js";
import type { WorkflowDetail } from "../workflows/store.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";
import { H3_VIDEO_RATIOS } from "../vendor/h3/video-settings.js";
import { estimateH3Dimensions } from "../vendor/h3/runtime-params.js";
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
    const tierKey = sizes.find(key => /^(240|480|540|720|900|1080)\s*p$/i.test(String(request[key] ?? "").trim()));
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
        // Use the same 32px request grid for new tiers as the Canvas.
        // A half-grid short edge (240) otherwise rounds differently after float MP conversion.
        if (short === 240 || short === 540) {
            width = Math.round(width / 32) * 32;
            height = Math.round(height / 32) * 32;
        }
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
        const options = Array.isArray(aspectField?.options) && aspectField.options.length ? aspectField.options : ratios;
        // At 240p, nearest-grid rounding can shift the pixel aspect outside the
        // normal tolerance. Recover only an exact known 240p grid or named ratio.
        const gridRatio = pixels && ["16:9", "9:16"].find(label => {
            const d = estimateH3Dimensions({aspectRatio:label,megapixels:240 * 240 * 16 / 9 / (1024 ** 2)});
            return d?.width === width && d.height === height;
        });
        const option = gridRatio ? options.find(value => ratioOf(value) === ratioOf(gridRatio))
            : tierKey && !pixels ? pickAspectOption(options, ratio, 1) : pickAspectOption(options, width, height);
        if (!option) return fallback();
        bind("画面比例",option,"dropdown");
        const lowTier = gridRatio || (tierKey && !pixels && parseInt(String(request[tierKey]),10) === 240);
        const mp = lowTier ? 240 * 240 * Math.max(ratioOf(option)!, 1 / ratioOf(option)!) / (1024 ** 2) : width * height / (1024 ** 2);
        bind("百万像素",mp,"number");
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
    const authoredMP = isNative && bound("百万像素")?.derive?.from.includes("size");
    const derivedNativeGeometry = authoredMP ? new Set([bound("百万像素")?.id, aspectField?.id]) : new Set();
    // A Canvas fields snapshot can contain the old MP and aspect from before the
    // user picked a new resolution. Only explicit API overrides/params/body
    // selectors may override the native workflow's derived geometry.
    result.report.used = result.report.used.filter(item => {
        if (item.via !== "fields" || !derivedNativeGeometry.has(item.field)) return true;
        delete result.values[item.field];
        result.report.ignored.push(item.key);
        return false;
    });
    // Preserve explicit, authored size formulas on other workflow controls.
    const derivedFields = fields.filter(f => f.derive?.from?.includes("size"));
    if (derivedFields.length) {
        const derived = applyDerivedFields(derivedFields,{...clean,size:Math.round(width)+"x"+Math.round(height)});
        const deriveKeys = new Set(derivedFields.map(f => "derive:"+f.id));
        result.report.standard_unsupported = result.report.standard_unsupported.filter(r => !deriveKeys.has(r.param));
        result.report.standard_mapped = result.report.standard_mapped.filter(r => !deriveKeys.has(r.param));
        // Do not acknowledge a formula as the final mapping when a caller has
        // explicitly overridden its result.
        const custom = new Set(result.report.used.map(r => r.field));
        result.report.standard_mapped.push(...derived.applied.filter(r => !custom.has(r.mapped_to ?? "")));
        result.report.standard_unsupported.push(...derived.ignored);
        for (const [key,value] of Object.entries(derived.values)) {
            if (!custom.has(key)) result.values[key]=value;
        }
    }
    for (const [field,value] of binds) {
        if (Object.hasOwn(result.values,field.id)) continue; // explicit field, params or node.input override
        result.values[field.id]=value;
        result.report.standard_mapped.push({param: pixels ? "size" : tierKey!, mapped_to:field.id,note:field.name});
    }
    return {detail:{...detail,config},...result};
}

/** Discover the actual supported size request for locally executed derived native
 * H3 workflows. This is an opt-in capability, not a claim that generated pixels
 * equal the requested grid: the author's quantized MP curve and later upscale
 * stages can change them. Use the same mapper as /v1/videos and never mutate
 * the stored graph or field config. */
export function nativeVideoSize(detail: WorkflowDetail) {
    if ((detail.config.runTarget ?? "local") !== "local") return;
    if (!Array.isArray(detail.config.fields)) return;
    const graph = Array.isArray(detail.workflow.nodes) ? convertComfyWorkflowToApi(detail.workflow) : detail.workflow;
    const matching = Object.entries(graph).filter(([, node]) => native.test(String((node as Node)?.class_type)));
    if (matching.length !== 1) return;
    const [id, node] = matching[0] as [string, Node];
    if (!positive(node.inputs?.["百万像素"]) || typeof node.inputs?.["画面比例"] !== "string") return;
    const mp = detail.config.fields.find(f => f.node === id && f.input === "百万像素"
        && (f.type === "number" || f.type === "slider") && f.derive?.from.includes("size"));
    const aspect = detail.config.fields.find(f => f.node === id && f.input === "画面比例" && f.type === "dropdown");
    if (!mp || !aspect || !Array.isArray(aspect.options)) return;
    const tiers = [];
    for (const tier of [240, 480, 540, 720, 900, 1080]) for (const label of ["16:9", "9:16"]) {
        const option = aspect.options.find(value => ratioOf(value) === ratioOf(label));
        if (!option) continue;
        const dims = estimateH3Dimensions({ aspectRatio: label, megapixels: tier * tier * 16 / 9 / (1024 ** 2) });
        if (!dims) continue;
        const { width, height } = dims;
        const mapped = mapVideoWorkflow(detail, { size: width + "x" + height });
        const pixels = Number(mapped.values[mp.id]);
        if (!mapped.report.standard_mapped.some(r => r.param === "derive:" + mp.id) ||
            mapped.values[aspect.id] !== option || !positive(pixels) ||
            (mp.min !== undefined && pixels < mp.min) || (mp.max !== undefined && pixels > mp.max)) continue;
        const estimate = estimateH3Dimensions({ aspectRatio: label, megapixels: pixels });
        if (!estimate) continue;
        // Do not advertise new low/mid tiers when an authored MP floor or
        // size curve would silently generate a different quality tier.
        if ((tier === 240 || tier === 540) &&
            (Math.abs(estimate.width - width) > 32 || Math.abs(estimate.height - height) > 32)) continue;
        tiers.push({ tier: tier + "p", aspect_ratio: label, width, height, megapixels: pixels,
            estimated_width: estimate.width, estimated_height: estimate.height });
    }
    if (!tiers.length) return;
    return { mode: "native_h3_megapixels" as const, input: "size" as const,
        geometry_field_ids: [mp.id, aspect.id], tiers };
}
