import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import { resolveBoundStyleRecipeLoras } from "../models/style-recipe.js";
import type { DynamicLora } from "../workflows/dynamic-lora.js";
import { applyStandardParams, applyDerivedFields, type StandardReport } from "./standard-params.js";

/** 自定义参数落点报告：哪些键生效、哪些键没处可放。 */
export type ParamReport = {
    used: Array<{ key: string; field: string; via: "fields" | "overrides" | "params" | "body" | "alias" }>;
    ignored: string[];
    /** 标准参数的去向（按字段角色翻译过的） */
    standard_mapped: StandardReport[];
    /** 明确吃不下、并说明原因的标准参数 */
    standard_unsupported: StandardReport[];
};

/** OpenAI 标准键：它们有自己的语义通道，不作为“自定义参数”去匹配字段。 */
const STANDARD_KEYS = new Set([
    "model", "prompt", "n", "size", "quality", "style", "response_format", "user", "stream",
    "seed", "steps", "num_inference_steps", "seconds", "duration", "input", "voice", "speed",
    "language", "negative_prompt", "image", "mask", "file", "images", "audios", "videos",
    "audio", "video", "fields", "params", "overrides", "workflow", "task_id", "input_reference",
    "dry_run", "extra_body", "metadata", "X-Async", "executionOnly",
    "cfg", "cfg_scale", "guidance", "guidance_scale", "aspect_ratio", "fps", "frames",
    "ratio", "resolution", "image_size", "imageResolution", "image_resolution",
    "output_format", "background", "moderation", "output_compression", "partial_images", "input_fidelity",
    // 动态 LoRA 是独立通道（[{name,strength}]），不按字段寻址，交给执行器现场补图
    "loras",
    // 风格配方 id 同样不是字段：在下面展开成 __loras，不走字段寻址
    "styleRecipeId",
]);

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
    // 真实画布字段的 id 是 `f_1792...`、显示名是「宽」，唯一靠谱的线索是图里的 input 键（width/height/seed/steps）
    return pattern.test(field.id) || pattern.test(field.name ?? "") || pattern.test(String(field.input ?? ""));
}

function numericField(fields: WorkflowField[], pattern: RegExp) {
    return fields.find((field) => (field.type === "number" || field.type === "slider") && matches(field, pattern));
}

function mediaFields(fields: WorkflowField[], type: WorkflowField["type"]) {
    return fields.filter((field) => field.type === type);
}

/**
 * 字段寻址：一条自定义参数怎么落到具体字段上。
 * 顺序：`node.input`（节点级，最准）→ 字段 id → 显示名 → 图里的 input 键。
 * 返回可能多个：`strength_model` 这种同名 input 在一个图里出现两次时两条都要改。
 */
export function resolveFieldSelector(fields: WorkflowField[], selector: string): WorkflowField[] {
    const key = selector.trim();
    if (!key) return [];
    const nodeMatch = /^([^.]{1,32})\.(.{1,64})$/.exec(key);
    if (nodeMatch) {
        const [, node, input] = nodeMatch;
        const hit = fields.filter((field) => String(field.node ?? "") === node.trim() && String(field.input ?? "") === input.trim());
        if (hit.length) return hit;
    }
    const byId = fields.filter((field) => field.id === key);
    if (byId.length) return byId;
    const byName = fields.filter((field) => String(field.name ?? "").trim().toLowerCase() === key.toLowerCase());
    if (byName.length) return byName;
    const byInput = fields.filter((field) => String(field.input ?? "").trim().toLowerCase() === key.toLowerCase());
    return byInput;
}

function coerce(field: WorkflowField, value: unknown): unknown {
    if (value === null || value === undefined) return value;
    if (field.type === "number" || field.type === "slider") {
        const numeric = Number(value);
        return Number.isFinite(numeric) ? numeric : value;
    }
    if (field.type === "boolean") {
        if (typeof value === "boolean") return value;
        if (value === "true" || value === "1" || value === 1) return true;
        if (value === "false" || value === "0" || value === 0) return false;
        return value;
    }
    return typeof value === "string" ? value : String(value);
}

/**
 * 自定义参数的三条通道（对齐 Comfyui2api 的 overrides / params / 未知键直通）：
 *  1. `overrides: {"9.seed": 42}`        —— 节点级，语义最准，跨工作流通用；
 *  2. `params: {"Seed": 42}`            —— 按字段 id / 显示名 / input 键寻址；
 *  3. 未知顶层键 `{"Seed": 42}`          —— OpenAI SDK 的 `extra_body` 就是直接摊到顶层。
 * 三条都只写**已存在的字段**，命中不了的进 `ignored`，不瞎猜节点。
 */
export function customParamValues(fields: WorkflowField[], request: Record<string, unknown>): { values: FieldValues; report: ParamReport } {
    const values: FieldValues = {};
    const report: ParamReport = { used: [], ignored: [], standard_mapped: [], standard_unsupported: [] };
    const put = (entry: { key: string; via: ParamReport["used"][number]["via"] }, field: WorkflowField, value: unknown) => {
        if (values[field.id] !== undefined) return;
        const next = coerce(field, value);
        if (next === undefined) return;
        values[field.id] = next;
        report.used.push({ key: entry.key, field: field.id, via: entry.via });
    };

    const overrides = request.overrides;
    if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
        for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
            const targets = resolveFieldSelector(fields, key);
            if (!targets.length) { report.ignored.push(`overrides.${key}`); continue; }
            targets.forEach((field) => put({ key: `overrides.${key}`, via: "overrides" }, field, value));
        }
    }

    const params = request.params;
    if (params && typeof params === "object" && !Array.isArray(params)) {
        for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
            if (key === "loras" || key === "styleRecipeId") continue; // 独立通道，不当字段寻址
            const targets = resolveFieldSelector(fields, key);
            if (!targets.length) { report.ignored.push(`params.${key}`); continue; }
            targets.forEach((field) => put({ key: `params.${key}`, via: "params" }, field, value));
        }
    }

    const fieldsJson = request.fields;
    if (fieldsJson && typeof fieldsJson === "object" && !Array.isArray(fieldsJson)) {
        for (const [id, value] of Object.entries(fieldsJson as Record<string, unknown>)) {
            const field = fields.find((item) => item.id === id);
            if (!field) { report.ignored.push(`fields.${id}`); continue; }
            put({ key: `fields.${id}`, via: "fields" }, field, value);
        }
    }

    // 未知顶层键：extra_body 的落地形态（SDK 会把它摊进 body 顶层）
    for (const [key, value] of Object.entries(request)) {
        if (STANDARD_KEYS.has(key)) continue;
        if (value === null || value === undefined || typeof value === "object") continue;
        const targets = resolveFieldSelector(fields, key);
        if (!targets.length) { report.ignored.push(key); continue; }
        targets.forEach((field) => put({ key, via: "body" }, field, value));
    }

    return { values, report };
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
export type StyleRecipeResolver = (recipeId: string, baseModelId: string) => DynamicLora[] | undefined;

export function fieldValuesFor(
    config: WorkflowConfig,
    request: Record<string, unknown>,
    uploads: UploadedMedia[] = [],
    resolveStyleRecipe?: StyleRecipeResolver,
): FieldValues {
    return fieldValuesForDetailed(config, request, uploads, resolveStyleRecipe).values;
}

/** 同 fieldValuesFor，但把「哪些自定义参数生效 / 哪些没处可放」一并返回。 */
export function fieldValuesForDetailed(
    config: WorkflowConfig,
    request: Record<string, unknown>,
    uploads: UploadedMedia[] = [],
    resolveStyleRecipe?: StyleRecipeResolver,
): { values: FieldValues; report: ParamReport } {
    const fields = config.fields ?? [];
    // 第一层：标准参数按「字段角色」翻译（prompt / size / seed / voice / quality …）
    const standard = applyStandardParams(fields, request);
    const values: FieldValues = { ...standard.values };
    const has = (id: string) => Object.prototype.hasOwnProperty.call(values, id);

    const promptHandled = standard.handled.has("prompt");
    const prompt = promptHandled ? "" : typeof request.prompt === "string" ? request.prompt : typeof request.input === "string" ? request.input : "";
    const promptField = fields.find((field) => field.isPrompt) ?? fields.find((field) => field.type === "text");
    if (prompt && promptField && !has(promptField.id)) values[promptField.id] = prompt;

    const size = standard.handled.has("size") ? "" : typeof request.size === "string" ? request.size : "";
    const sizeMatch = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(size.trim());
    if (sizeMatch) {
        const width = numericField(fields, WIDTH);
        const height = numericField(fields, HEIGHT);
        if (width && !has(width.id)) values[width.id] = Number(sizeMatch[1]);
        if (height && !has(height.id)) values[height.id] = Number(sizeMatch[2]);
    }

    const seed = standard.handled.has("seed") ? undefined : request.seed;
    if (seed !== undefined && seed !== null) {
        const field = numericField(fields, SEED);
        if (field && !has(field.id)) values[field.id] = Number(seed);
    }

    const steps = standard.handled.has("steps") ? undefined : request.steps ?? request.num_inference_steps;
    if (steps !== undefined && steps !== null) {
        const field = numericField(fields, STEPS);
        if (field && !has(field.id)) values[field.id] = Number(steps);
    }

    const seconds = standard.handled.has("seconds") ? undefined : request.seconds ?? request.duration;
    if (seconds !== undefined && seconds !== null && seconds !== "") {
        // 引擎按 `values.seconds` 读取时长（duration 注入契约）；字段映射只是附带便利。
        if (values.seconds === undefined) values.seconds = Number(seconds);
        const field = numericField(fields, DURATION);
        if (field && !has(field.id)) values[field.id] = Number(seconds);
    }

    // 字段派生公式：标准参数 → 本字段值（如帧数=秒数×帧率、宽高=size）。
    // 放在 standard + fallback 之后，derive 覆盖同字段的 role 直接映射；
    // 下面的自定义显式参数（overrides/params/fields）仍在最后覆盖，保持「显式最优先」。
    const derived = applyDerivedFields(fields, request);
    for (const [id, value] of Object.entries(derived.values)) values[id] = value;

    // 自定义参数（overrides / params / fields / 未知顶层键）优先于上面的标准别名与派生：
    // 显式写了字段名的调用方，意图比 "size=1024x1024" 或公式推导更具体。
    const custom = customParamValues(fields, request);
    for (const [id, value] of Object.entries(custom.values)) {
        // 显式点名字段的调用方意图更具体，压过 size / seed 这类便捷别名
        values[id] = value;
    }

    // Canvas sends persisted/default workflow values in fields. A submitted size
    // must win over that stale snapshot, but intentional API overrides remain
    // authoritative. Keep the acknowledgement aligned with the actual value.
    for (const field of fields) {
        if (!field.derive?.from.includes("size") || !Object.prototype.hasOwnProperty.call(derived.values, field.id)) continue;
        const explicit = custom.report.used.find(item => item.field === field.id);
        if (explicit && explicit.via !== "fields") {
            derived.applied.splice(0, derived.applied.length, ...derived.applied.filter(item => item.mapped_to !== field.id));
            continue;
        }
        if (explicit) {
            custom.report.used = custom.report.used.filter(item => item.field !== field.id);
            custom.report.ignored.push(explicit.key);
        }
        values[field.id] = derived.values[field.id];
    }

    // 动态 LoRA（实验性）：把列表原样塞进隐藏键，执行器在补图阶段解析并重建 LoRA 链。
    // __ 前缀不会命中任何工作流字段，也不会被注入 ComfyUI 节点输入。
    // 同时认顶层 loras 与 params.loras 两种写法（SDK extra_body 可能摊到任一层）。
    const paramsObject = request.params && typeof request.params === "object" && !Array.isArray(request.params)
        ? request.params as Record<string, unknown>
        : undefined;
    const loras = request.loras ?? paramsObject?.loras;
    if (loras !== undefined && loras !== null) values.__loras = loras;

    // 风格配方：按 (recipeId, 底模 id) 查库，展开成同一条 __loras 通道，
    // 后面的执行链完全复用动态 LoRA（追加到工作流原链，不覆盖预置 LoRA）。
    // 底模 id 口径 = 客户端看到的 publicModel().id = alias || name；
    // 显式传了 loras 时以它为准，避免覆盖调用方意图。
    const styleRecipeId = request.styleRecipeId ?? paramsObject?.styleRecipeId;
    if (loras === undefined && styleRecipeId !== undefined && styleRecipeId !== null && styleRecipeId !== "") {
        const qualified = String(request.model ?? "");
        const baseModelId = qualified.includes("::") ? qualified.slice(qualified.lastIndexOf("::") + 2) : qualified;
        const expanded = (resolveStyleRecipe ?? resolveBoundStyleRecipeLoras)(String(styleRecipeId), baseModelId);
        if (expanded?.length) values.__loras = expanded;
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

    // 各司其职的双槽流（如终极资产图：头部+全身）：只传一张图时，从属槽会自动复用
    // 主槽的图（config.fields 上显式声明 reuseFrom 才生效）。传了两张时各有值，不覆盖。
    for (const field of fields) {
        const reuseFrom = (field as WorkflowField).reuseFrom;
        if (!reuseFrom || has(field.id)) continue;
        const source = values[reuseFrom];
        if (typeof source === "string" && source) values[field.id] = source;
    }

    return {
        values,
        report: {
            ...custom.report,
            standard_mapped: [...standard.applied, ...derived.applied],
            standard_unsupported: [...standard.ignored, ...derived.ignored],
        },
    };
}

/** 标准 OpenAI 参数各自会落到哪个字段（给发现接口 /v1/models/{id} 用，让客户端知道能传什么）。 */
export function standardAliasMap(fields: WorkflowField[]) {
    const width = numericField(fields, WIDTH);
    const height = numericField(fields, HEIGHT);
    const seed = numericField(fields, SEED);
    const steps = numericField(fields, STEPS);
    const duration = numericField(fields, DURATION);
    const prompt = fields.find((field) => field.isPrompt) ?? fields.find((field) => field.type === "text");
    return {
        prompt: prompt?.id ?? null,
        width: width?.id ?? null,
        height: height?.id ?? null,
        seed: seed?.id ?? null,
        steps: steps?.id ?? null,
        duration: duration?.id ?? null,
    };
}

/** 媒体引用 → 对外 URL（相对 /media/ 路径补成绝对地址，其余原样）。 */
export function absoluteMediaUrl(baseUrl: string, url: string) {
    if (!url) return url;
    if (/^(https?:|data:)/i.test(url)) return url;
    return `${baseUrl.replace(/\/$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}
