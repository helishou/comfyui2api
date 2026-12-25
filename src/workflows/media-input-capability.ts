import type { WorkflowField } from "../contracts.js";
import { reachableMediaNodes, workflowImageInputs } from "./image-input-capability.js";

/**
 * 工作流的媒体输入槽（图/视频/音频），按声明顺序给字段 id 列表。
 *
 * 客户端（画布）不再自己读工作流图判断「哪个字段是 LoadVideo / LoadAudio」——
 * 那是执行器的知识。图片槽沿用 `workflowImageInputs`（含开关分支与可达性），
 * 视频/音频槽按目标节点的 class_type 判定，与画布历史上的 isVideoField/isAudioField 同义。
 */
import { convertComfyWorkflowToApi } from "./comfyui-workflow-conversion.js";

export type WorkflowMediaInputs = {
    images: string[];
    videos: string[];
    audios: string[];
    /** 图片槽可用张数（由图片能力计算得出，含 0）。 */
    imageCounts: number[];
};

function targetedClassNames(field: WorkflowField, workflow: Record<string, unknown>) {
    return field.node.split(",").map((id) => {
        const node = workflow[id.trim()] as { class_type?: unknown } | undefined;
        return String(node?.class_type ?? "");
    });
}

export function workflowMediaInputs(
    workflow: Record<string, unknown>,
    fields: WorkflowField[],
    outputNodes?: string[],
): WorkflowMediaInputs {
    const imageCapability = workflowImageInputs(workflow, fields, outputNodes);
    const images = imageCapability.fields.map((field) => field.id);
    const graph=Array.isArray(workflow.nodes)?convertComfyWorkflowToApi(workflow):workflow;
    const {outputs,reachable}=reachableMediaNodes(graph,outputNodes);
    const claimed=new Set<string>();
    function activeSlots(type:"video"|"audio") {
        return fields.filter(field=>{
            const ids=field.node.split(",").map(s=>s.trim());
            const targets=ids.map(id=>id+"."+field.input);
            if(outputs.length&&!ids.some(id=>reachable.has(id)))return false;
            const kind=type==="video"?/(?:^|_)LoadVideo/:/(?:^|_)LoadAudio/;
            if(field.type!==type&&!targetedClassNames(field,graph).some(name=>kind.test(name)))return false;
            if(!ids.every(id=>{
                const node=graph[id] as {inputs?:Record<string,unknown>}|undefined;
                return node?.inputs && Object.hasOwn(node.inputs,field.input) && !Array.isArray(node.inputs[field.input]);
            })||targets.some(t=>claimed.has(t)))return false;
            targets.forEach(t=>claimed.add(t));return true;
        }).map(f=>f.id);
    }
    const videos=activeSlots("video"),audios=activeSlots("audio");
    return { images, videos, audios, imageCounts: imageCapability.counts };
}
