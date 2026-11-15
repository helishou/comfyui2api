import type { WorkflowConfig, WorkflowField } from "../contracts.js";

/** 工作流字段值：field.id → value（与执行器内部约定一致）。 */
type FieldValues = Record<string, unknown>;

/** 客户端上传的媒体（multipart 或 JSON 里的内联引用）。 */
export type UploadedMedia = { field: "images" | "audios" | "videos"; name: string; mimeType: string; data: Buffer };

const WIDTH = /^(width|w)$|(_width)$|(^|_)width$/i;
const HEIGHT = /^(height|h)$|(_height)$|(^|_)height$/i;
const SEED = /seed/i;
const STEPS = /steps?$/i;
const DURATION = /(duration|seconds|length)$/i;

function matches(field: WorkflowField, pattern: RegExp) {
    return pattern.test(field.id) || pattern.test(field.name ?? "");
}

function numericField(fields: WorkflowField[], pattern: RegExp) {
    return fields.find((field) => (field.type === "number" || field.type === "slider") && matches(field, pattern));
}

function mediaFields(fields: WorkflowField[], type: WorkflowField["type"]) {
    return fields.filter((field) => field.type === type);
}

function toDataUrl(mimeType: string, data: Buffer) {
    return `data:${mimeType || "application/octet-stream"};base64,${data.toString("base64")}`;
}

/**
 * OpenAI 协议请求 → 工作流字段值。
 *
 * 约定：OpenAI 字段（prompt / size / seed / n / seconds）只做**便捷映射**，
 * 真正的权威入口是 `fields`（field.id → value）；没有对应字段的键一律忽略，
 * 不猜测节点输入名，避免把参数注入到不相干节点。
 */
export function fieldValuesFor(
    config: WorkflowConfig,
    request: Record<string, unknown>,
    uploads: UploadedMedia[] = [],
): FieldValues {
    const fields = config.fields ?? [];
    const values: FieldValues = { ...(request.fields && typeof request.fields === "object" ? request.fields as FieldValues : {}) };
    const has = (id: string) => Object.prototype.hasOwnProperty.call(values, id);

    const prompt = typeof request.prompt === "string" ? request.prompt : typeof request.input === "string" ? request.input : "";
    const promptField = fields.find((field) => field.isPrompt) ?? fields.find((field) => field.type === "text");
    if (prompt && promptField && !has(promptField.id)) values[promptField.id] = prompt;

    const size = typeof request.size === "string" ? request.size : "";
    const sizeMatch = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(size.trim());
    if (sizeMatch) {
        const width = numericField(fields, WIDTH);
        const height = numericField(fields, HEIGHT);
        if (width && !has(width.id)) values[width.id] = Number(sizeMatch[1]);
        if (height && !has(height.id)) values[height.id] = Number(sizeMatch[2]);
    }

    const seed = request.seed ?? (typeof request.fields === "object" ? undefined : undefined);
    if (seed !== undefined && seed !== null) {
        const field = numericField(fields, SEED);
        if (field && !has(field.id)) values[field.id] = Number(seed);
    }

    const steps = request.steps ?? request.num_inference_steps;
    if (steps !== undefined && steps !== null) {
        const field = numericField(fields, STEPS);
        if (field && !has(field.id)) values[field.id] = Number(steps);
    }

    const seconds = request.seconds ?? request.duration;
    if (seconds !== undefined && seconds !== null && seconds !== "") {
        // 引擎按 `values.seconds` 读取时长（duration 注入契约）；字段映射只是附带便利。
        if (values.seconds === undefined) values.seconds = Number(seconds);
        const field = numericField(fields, DURATION);
        if (field && !has(field.id)) values[field.id] = Number(seconds);
    }

    // 媒体槽按声明顺序填：显式 files 优先（multipart），其次 JSON 里的图片/音频/视频引用。
    const jsonReferences: Record<UploadedMedia["field"], unknown> = {
        images: request.images ?? request.image,
        audios: request.audios ?? request.audio,
        videos: request.videos ?? request.video,
    };
    for (const kind of ["images", "audios", "videos"] as const) {
        const type = kind === "images" ? "image" : kind === "audios" ? "audio" : "video";
        const targets = mediaFields(fields, type).filter((field) => !has(field.id));
        if (!targets.length) continue;
        const list = ([] as Array<string | UploadedMedia>).concat(
            uploads.filter((upload) => upload.field === kind),
            ([] as unknown[]).concat(jsonReferences[kind] ?? []).map((value) => String(value)).filter(Boolean),
        );
        list.slice(0, targets.length).forEach((item, index) => {
            values[targets[index].id] = typeof item === "string" ? item : toDataUrl(item.mimeType, item.data);
        });
    }

    return values;
}

/** 媒体引用 → 对外 URL（相对 /media/ 路径补成绝对地址，其余原样）。 */
export function absoluteMediaUrl(baseUrl: string, url: string) {
    if (!url) return url;
    if (/^(https?:|data:)/i.test(url)) return url;
    return `${baseUrl.replace(/\/$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}
