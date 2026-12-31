import path from "node:path";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import type { WorkflowField } from "../contracts.js";
import { convertComfyWorkflowToApi } from "../workflows/comfyui-workflow-conversion.js";

export type LaunchModel = { checkpoints: string[]; dedicatedAttention?: boolean; loader?: string };
export type ModelLaunchPlan = { model: string[]; evidence: "header" | "file" | "unknown"; weightBytes?: number; quantization?: string; vram?: "low"; reserveVramGb?: number; checkpoint?: string; actualVram?:string; actualReserveVramGb?:number; actualCheckpoint?:string; reason: string; gpuGiB?: number };
const folders = ["diffusion_models", "unet", "checkpoints"];
const GiB = 1024 ** 3;
const bare = (s:string) => s.replaceAll("\\", "/").split("/").pop()!;
const valid = (s:string) => !!s && s.length < 500 && !/^[\\/]|^[a-z]:|\0|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(s) && /\.safetensors$/i.test(s);
const obj = (v:unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string,unknown> : {};
const modelKey = /^(?:unet_name|ckpt_name|checkpoint|diffusion_model|model_name|模型名称|模型文件|模型)$/i;

/** Inspect only actual resolved loader literals and explicit field bindings, never model aliases or the creative prompt. */
export function workflowLaunchModel(graph:Record<string,unknown>, fields:WorkflowField[], values:Record<string,unknown>):LaunchModel | undefined {
    let api=graph;
    if(Array.isArray(graph.nodes)) {try {api=convertComfyWorkflowToApi(graph);} catch {return;}}
    const selected=new Set<string>(); let dedicatedAttention=false; let loader:string|undefined;
    for(const [id,row] of Object.entries(api)) {
        const node=obj(row), type=String(node.class_type||"");
        if(/MiniMaxH3MemoryEfficientSageAttentionPatch|PathchSageAttentionKJ|BlockSparseAttention/i.test(type)) dedicatedAttention=true;
        if(/NanFengH3.*Generator/i.test(type) && /sage/i.test(String(obj(node.inputs)["H3专用注意力"]||""))) dedicatedAttention=true;
        if(!/UNETLoader|CheckpointLoader|DiffusionModelLoader|NanFengH3.*Generator|ModelLoader/i.test(type) || /Lora|CLIP|VAE|Upscale|ControlNet/i.test(type)) continue;
        const inputs={...obj(node.inputs)};
        for(const f of fields) if(f.node.split(",").map(s=>s.trim()).includes(id) && modelKey.test(f.input)) {
            // Match the executor's dropdown normalization including default fallback.
            let v=Object.hasOwn(values,f.id)?values[f.id]:f.default??inputs[f.input];
            if(f.type==="dropdown" && f.options?.length && !f.options.some(x=>String(x)===String(v))) v=f.options.find(x=>String(x)===String(f.default))??f.options[0];
            if(v!==undefined && v!==null && v!=="") inputs[f.input]=v;
        }
        for(const [key,value] of Object.entries(inputs)) if(modelKey.test(key)&&typeof value==="string"&&valid(value)) {selected.add(value); loader=type;}
    }
    return selected.size?{checkpoints:[...selected],dedicatedAttention,loader}:undefined;
}

export function configuredTelaModels(env:NodeJS.ProcessEnv) {
    try {const a=JSON.parse(env.COMFYUI2API_LAUNCH_TELA_ARGS||"[]");if(Array.isArray(a))for(let i=a.length-1;i>=0;i--) {
        if(typeof a[i]!=="string")continue;if(a[i]==="--models" && typeof a[i+1]==="string")return a[i+1];if(a[i].startsWith("--models="))return a[i].slice(9);
    }}catch{/* invalid deployment args are validated by launcher */}
    return env.TELA_MODELS?.trim()||undefined;
}

async function findModel(root:string, name:string):Promise<string|undefined> {
    if(!path.isAbsolute(root)||!valid(name))return;
    let realRoot:string;try{realRoot=await realpath(root);}catch{return;}
    const relative=name.replaceAll("\\","/");const matches=new Map<string,string>();
    // Hard links to the same inode are one installed file, not an ambiguous duplicate.
    const safe=async (candidate:string)=>{try{const resolved=await realpath(candidate);const rel=path.relative(realRoot,resolved);if(rel.startsWith(".."+path.sep)||rel===".."||path.isAbsolute(rel))return; const s=await stat(resolved);if(s.isFile()){const id=`${s.dev}:${s.ino}`;if(!matches.has(id))matches.set(id,resolved);}}catch{/* not installed here */}};
    for(const folder of ["",...folders]) await safe(path.join(realRoot,folder,relative));
    if(matches.size===1 && relative.includes("/"))return [...matches.values()][0];
    if(relative.includes("/"))return;
    let visited=0;const scan=async(dir:string,depth:number)=>{if(depth>8||++visited>1500)return;try{for(const entry of await readdir(dir,{withFileTypes:true})){if(entry.name.startsWith("."))continue;const f=path.join(dir,entry.name);if(entry.isDirectory())await scan(f,depth+1);else if(entry.isFile()&&entry.name===relative)await safe(f);}}catch{/* unreadable */}};
    for(const folder of folders)await scan(path.join(realRoot,folder),0);
    return matches.size===1&&visited<=1500?[...matches.values()][0]:undefined;
}

type HeaderEvidence={file:string;bytes:number;mtimeMs:number;header?:Record<string,unknown>;quantization?:string;fingerprint:string};
export async function modelHeader(file:string):Promise<HeaderEvidence|undefined>{
    let h;try{h=await open(file,"r");const s=await h.stat();if(!s.isFile())return;const first=Buffer.alloc(8);const {bytesRead}=await h.read(first,0,8,0);let header:Record<string,unknown>|undefined;
        if(bytesRead===8){const n=first.readBigUInt64LE();if(n>1n&&n<=BigInt(32*1024*1024)&&n<=BigInt(s.size-8)){const buf=Buffer.alloc(Number(n));const read=await h.read(buf,0,buf.length,8);if(read.bytesRead===buf.length)try{const parsed=JSON.parse(buf.toString("utf8"));if(parsed && typeof parsed==="object" && !Array.isArray(parsed))header=parsed;}catch{/* invalid header */}}}
        const keys=Object.keys(header??{});const hasQuant=keys.some(k=>k.endsWith(".comfy_quant"));const meta=obj(header?.__metadata__);const quantization=hasQuant?"comfy_quant":typeof meta.quantization==="string"?meta.quantization.slice(0,80):keys.some(k=>/^F8_/.test(String(obj(header?.[k]).dtype)))?"fp8":undefined;
        // Identity used only to invalidate a cached rejection when the actual model file changes, not as a content hash.
        return {file,bytes:s.size,mtimeMs:s.mtimeMs,header,quantization,fingerprint:`${s.size}:${s.mtimeMs}:${s.ino}`};
    }catch{return;}finally{await h?.close().catch(()=>{});}
}

export async function resolveLaunchModels(driver:"comfyui"|"tela", request:LaunchModel|undefined, env:NodeJS.ProcessEnv){
    if(!request?.checkpoints.length)return [];
    const root=driver==="comfyui"&&env.COMFYUI2API_LAUNCH_COMFYUI_ROOT?path.join(env.COMFYUI2API_LAUNCH_COMFYUI_ROOT,"models"):driver==="tela"?configuredTelaModels(env):undefined;
    if(!root)return [];
    const result:HeaderEvidence[]=[];
    for(const checkpoint of request.checkpoints.slice(0,12)){const file=await findModel(root,checkpoint);if(file){const e=await modelHeader(file);if(e)result.push(e);}}
    return result;
}

/** Read total capacity (not momentary free memory) from the installed NVIDIA utility. No GPU work or model load. */
export async function gpuCapacityGiB(device:number|null,env:NodeJS.ProcessEnv=process.env):Promise<number|undefined>{
    return new Promise(resolve=>execFile("nvidia-smi",["--query-gpu=index,memory.total","--format=csv,noheader,nounits"],{env,timeout:3000,windowsHide:true,maxBuffer:16384},(err,stdout)=>{
        if(err)return resolve(undefined);const rows=stdout.trim().split(/\r?\n/).map(x=>x.split(",").map(Number)).filter(x=>x.length===2&&x.every(Number.isFinite)&&x[1]>0);const r=device===null?(rows.length===1?rows[0]:undefined):rows.find(x=>x[0]===device);resolve(r?r[1]/1024:undefined);
    }));
}

export function modelLaunchPlan(driver:"comfyui"|"tela", request:LaunchModel|undefined, evidence:HeaderEvidence[], gpuGiB?:number):ModelLaunchPlan|undefined {
    if(!request?.checkpoints.length)return;
    const model=request.checkpoints.map(bare);const complete=evidence.length===request.checkpoints.length;
    const weightBytes=complete?evidence.reduce((n,e)=>n+e.bytes,0):undefined;
    const quantization=complete?[...new Set(evidence.map(e=>e.quantization).filter(Boolean))].join(",")||undefined:undefined;
    const common={model,evidence:(complete?(evidence.every(e=>!!e.header)?"header":"file"):"unknown") as ModelLaunchPlan["evidence"],weightBytes,quantization,gpuGiB};
    if(driver==="tela")return {...common,...(request.checkpoints.length===1?{checkpoint:model[0]}:{}),reason:"request_checkpoint; keep explicit engine settings; no quantization conversion"};
    // Conservative startup recommendation from actual files + known physical capacity. Never infer size/precision from a basename.
    const large=weightBytes!==undefined&&gpuGiB!==undefined&&(weightBytes/GiB>=gpuGiB*0.56||weightBytes/GiB+6>=gpuGiB);
    return {...common,...(large?{vram:"low" as const,reserveVramGb:Math.min(2,Math.max(1,Math.floor(gpuGiB!/16)))}:{}),reason:large?"weights_and_activation_headroom":request.dedicatedAttention?"workflow_attention_preserved":complete?"normal_auto":"unknown_model_preserve_settings"};
}

/** Check that an H3 header lacks the exact key reported by the native loader.
 * This is NOT a compatibility decision on its own: require a prior provider failure
 * for the same file and current engine; ordinary BF16/FP8 cannot be blocked on header alone. */
export function telaQuantConflict(e:HeaderEvidence):boolean{
    const h=e.header;if(!h)return false;
    const stem="model.diffusion_model.blocks.0.attn.qkv_proj";
    return Object.keys(h).some(k=>k.startsWith("model.diffusion_model.blocks.")) && !Object.hasOwn(h,stem+".comfy_quant");
}
