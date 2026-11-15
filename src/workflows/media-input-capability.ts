import type { WorkflowField } from "../contracts.js";
import { workflowImageInputs } from "./image-input-capability.js";

/**
 * 工作流的媒体输入槽（图/视频/音频），按声明顺序给字段 id 列表。
 *
 * 客户端（画布）不再自己读工作流图判断「哪个字段是 LoadVideo / LoadAudio」——
 * 那是执行器的知识。图片槽沿用 `workflowImageInputs`（含开关分支与可达性），
 * 视频/音频槽按目标节点的 class_type 判定，与画布历史上的 isVideoField/isAudioField 同义。
 */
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
    const videos = fields.filter((field) => field.type === "video"
        || targetedClassNames(field, workflow).some((name) => /(?:^|_)LoadVideo/.test(name))).map((field) => field.id);
    const audios = fields.filter((field) => field.type === "audio"
        || targetedClassNames(field, workflow).some((name) => /(?:^|_)LoadAudio/.test(name))).map((field) => field.id);
    return { images, videos, audios, imageCounts: imageCapability.counts };
}
