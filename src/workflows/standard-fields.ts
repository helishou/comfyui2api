import type { WorkflowField, WorkflowFieldType } from "../contracts.js";

/**
 * 标准角色：把「OpenAI 标准参数」这件事从“按名字猜”改成“字段自带身份”。
 *
 * 为什么要有它：画布导过来的字段 id 是 `f_1792...`、显示名是「宽」「画面比例」「Resolution」，
 * 靠正则永远绑不全（实测 38 个工作流里大多数一个都绑不上）。绑定写到字段上（fields_json 里），
 * 不需要新表新列，同步时按 node+input 保住，前端也能看见、能改。
 */
export const STANDARD_ROLES = [
    "prompt", "negative_prompt",
    "width", "height", "size_option", "aspect_ratio",
    "seed", "steps", "cfg", "guidance",
    "fps", "frames", "duration",
    "voice", "speed", "language", "quality", "style",
    "input_image", "input_video", "input_audio",
] as const;

export type StandardRole = (typeof STANDARD_ROLES)[number];

/** 每个角色的识别线索（只描述“像什么”，不负责最终决定）。 */
type RoleSpec = {
    label: string;
    types: WorkflowFieldType[];
    /** 命中任一即候选：input / name / id */
    hints: RegExp;
    /** 反向线索：命中则排除（例如「宽」不要吃掉「宽高比」） */
    denies?: RegExp;
    /** 值域线索（给下拉框用） */
    options?: RegExp;
    openai?: string;
};

export const ROLE_SPECS: Record<StandardRole, RoleSpec> = {
    prompt: { label: "提示词", types: ["text"], hints: /提示词|prompt|^text\d*$|正文|描述词|文本|台词|文案|direction/i, denies: /负面|反向|negative|文件名|前缀|路径/i, openai: "prompt" },
    negative_prompt: { label: "负面提示词", types: ["text"], hints: /负面|反向|negative/i, openai: "negative_prompt" },
    width: { label: "宽度", types: ["number", "slider"], hints: /^(width|w)$|(^|_)width$|宽(?!高)|宽$|width/i, denies: /ratio|比例|megapixel/i, openai: "size" },
    height: { label: "高度", types: ["number", "slider"], hints: /^(height|h)$|(^|_)height$|高(?!宽)|height/i, denies: /ratio|比例|megapixel/i, openai: "size" },
    size_option: { label: "分辨率选项", types: ["dropdown"], hints: /resolution|分辨率|尺寸|size/i, options: /^\s*\d{3,5}\s*[x×]\s*\d{3,5}/i, openai: "size" },
    aspect_ratio: { label: "画面比例", types: ["dropdown"], hints: /aspect|比例|ratio/i, options: /^\s*\d{1,2}\s*:\s*\d{1,2}/, openai: "size" },
    seed: { label: "随机种子", types: ["number"], hints: /seed|种子|随机数/i, openai: "seed" },
    // `start_at_step` / `end_at_step` 是两段生成的区间起点，不是总步数：
    // 只有节点输入名恰好是 steps 类才认，名字里含 start/end step 的必须排除，
    // 否则「总步数」参数会落到二采起始步上（实测 30 被截成 12）。
    steps: { label: "步数", types: ["number", "slider"], hints: /^(steps?|num_inference_steps|采样步数|步数)$|steps?$|步数|采样步/i, denies: /start|end|起始|结束|begin|final|from|to|init/i, openai: "steps" },
    cfg: { label: "CFG", types: ["number", "slider"], hints: /cfg/i, denies: /low.?cfg/i, openai: "cfg" },
    guidance: { label: "引导强度", types: ["number", "slider"], hints: /guidance|引导强度/i },
    fps: { label: "帧率", types: ["number"], hints: /fps|帧率/i },
    frames: { label: "帧数", types: ["number"], hints: /frames?|帧数/i },
    duration: { label: "时长（秒）", types: ["number", "slider"], hints: /duration|seconds|时长|秒数/i, openai: "seconds" },
    voice: { label: "音色", types: ["dropdown", "text"], hints: /voice|timbre|音色|声线|说话人|speaker/i, denies: /输出|前缀/i, openai: "voice" },
    speed: { label: "语速", types: ["number", "slider"], hints: /speed|语速/i, openai: "speed" },
    language: { label: "语言", types: ["dropdown", "text"], hints: /language|语言|输出语言/i, openai: "language" },
    quality: {
        label: "质量",
        types: ["dropdown"],
        hints: /quality|质量|超分模式|upscale.?mode/i,
        denies: /aspect|ratio|比例|resolution|分辨率/,
        // 必须整项就是等级词：`4:3 (Standard)` 这种比例选项里含 Standard，不能算质量
        options: /^\s*(low|medium|high|ultra|standard|hd|draft)\s*$/i,
        openai: "quality",
    },
    style: { label: "风格", types: ["dropdown"], hints: /style|风格|template|模板/i, openai: "style" },
    input_image: { label: "输入图片", types: ["image"], hints: /image|图片|图像/i, openai: "image" },
    input_video: { label: "输入视频", types: ["video"], hints: /video|视频/i, openai: "video" },
    input_audio: { label: "输入音频", types: ["audio"], hints: /audio|音频|声音|参考音频/i, openai: "audio" },
};

/** token 级线索：中文/下划线/驼峰都能命中，正则只负责补强的场景。 */
const TOKEN_HINTS: Partial<Record<StandardRole, string[]>> = {
    prompt: ["text", "prompt", "正文", "提示词", "描述词", "caption", "文本", "台词", "文案", "配音", "direction"],
    negative_prompt: ["negative", "negativeprompt", "负面", "反向"],
    width: ["width", "w", "宽"],
    height: ["height", "h", "高"],
    size_option: ["resolution", "size", "分辨率", "尺寸"],
    aspect_ratio: ["aspect", "ratio", "aspectratio", "比例"],
    seed: ["seed", "种子", "随机数"],
    steps: ["steps", "step", "步数", "steps数"],
    cfg: ["cfg", "cfgscale"],
    guidance: ["guidance", "引导", "引导强度"],
    fps: ["fps", "帧率"],
    frames: ["frame", "frames", "帧数", "帧"],
    duration: ["duration", "seconds", "second", "时长", "秒", "秒数"],
    voice: ["voice", "timbre", "音色", "声线", "speaker", "说话人"],
    speed: ["speed", "语速"],
    language: ["language", "语言"],
    quality: ["quality", "质量"],
    style: ["style", "风格", "template", "模板", "preset", "预设"],
    input_image: ["image", "img", "图片", "图像"],
    input_video: ["video", "视频"],
    input_audio: ["audio", "音频", "声音", "参考音频"],
};

export type RoleBinding = {
    role: StandardRole;
    fieldId: string;
    fieldName: string;
    via: "field-role" | "heuristic";
    /** 识别置信度（显式绑定恒为 1） */
    confidence?: number;
};

export type RoleDetection = {
    fieldId: string;
    role: StandardRole;
    confidence: number;
    reason: string;
};

/**
 * 分词：input/name 里混着 `start_at_step`、`MOSS Steps`、「画面比例」「seed」，
 * 整串正则匹配（^text$）一个都命中不了，必须拆成 token 再比。
 */
function tokensOf(field: WorkflowField): string[] {
    const raw = `${field.input ?? ""} ${field.name ?? ""} ${field.id ?? ""}`;
    return raw
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .split(/[^\p{L}\p{N}]+/u)
        .map((token) => token.trim().toLowerCase())
        .filter(Boolean);
}

function textOf(field: WorkflowField) {
    return tokensOf(field).join(" ");
}

/** token 命中：`megapixels` 不会被 `pixel` 之类误伤，`Text` / `text` 都能认。 */
function hasToken(tokens: string[], ...wanted: string[]): boolean {
    return wanted.some((want) => tokens.includes(want));
}

function optionsOf(field: WorkflowField): string[] {
    return Array.isArray(field.options) ? field.options.map((option) => String(option)) : [];
}

/** 一个字段能被识别成哪些角色（可能多个，交给打分）。 */
export function detectFieldRoles(field: WorkflowField): RoleDetection[] {
    const hits: RoleDetection[] = [];
    for (const role of STANDARD_ROLES) {
        const spec = ROLE_SPECS[role];
        if (!spec.types.includes(field.type)) continue;
        const text = textOf(field);
        if (spec.denies && spec.denies.test(text)) continue;
        const tokens = tokensOf(field);
        // 正则也要逐 token 试一遍：^text\d*$ 只有对单个 token 才有意义
        const hint = spec.hints.test(text) || tokens.some((token) => spec.hints.test(token)) || hasToken(tokens, ...(TOKEN_HINTS[role] ?? []));
        const optionMatch = spec.options ? optionsOf(field).some((option) => spec.options!.test(option)) : false;
        // 下拉框主要看选项形态：Resolution 里写 "1024x768 (横屏)" 比字段名可靠得多
        if (spec.options && !optionMatch) continue;
        if (!hint && !optionMatch) continue;
        const confidence = hint && optionMatch ? 0.95 : hint ? 0.7 : 0.6;
        hits.push({
            fieldId: field.id,
            role,
            confidence,
            reason: hint && optionMatch ? "名称+选项都像" : hint ? "名称像" : "选项形态像",
        });
    }
    // 文本型 input_image 这类误判：媒体角色只认对应 type（上面 types 已限制），这里再挡掉 prompt 抢图
    return hits;
}

/** 给所有字段跑一遍识别，每个角色只留置信度最高的那个（同分取声明顺序靠前的字段）。 */
export function detectRoles(fields: WorkflowField[]): RoleBinding[] {
    const best = new Map<StandardRole, { binding: RoleBinding; confidence: number }>();
    for (const field of fields) {
        for (const hit of detectFieldRoles(field)) {
            const current = best.get(hit.role);
            if (!current || hit.confidence > current.confidence) {
                best.set(hit.role, {
                    confidence: hit.confidence,
                    binding: { role: hit.role, fieldId: field.id, fieldName: field.name ?? field.id, via: "heuristic", confidence: hit.confidence },
                });
            }
        }
    }
    return [...best.values()].map((item) => item.binding);
}

/**
 * 最终绑定：字段上显式写的 `role` 最权威（人改过的不能被启发式覆盖），
 * 其余用启发式补。同一个字段被写了多个角色时只认第一个声明。
 */
export function resolveRoleBindings(fields: WorkflowField[]): Partial<Record<StandardRole, RoleBinding>> {
    const out: Partial<Record<StandardRole, RoleBinding>> = {};
    for (const field of fields) {
        const role = field.role as StandardRole | undefined;
        if (!role || !STANDARD_ROLES.includes(role)) continue;
        if (out[role]) continue;
        out[role] = { role, fieldId: field.id, fieldName: field.name ?? field.id, via: "field-role", confidence: 1 };
    }
    for (const binding of detectRoles(fields)) {
        if (out[binding.role]) continue;
        out[binding.role] = binding;
    }
    return out;
}

/** 覆盖率：哪些标准参数这个工作流能吃、哪些吃不到（给发现接口和前端提示用）。
 *  extraDeriveRoles：派生字段依赖的标准角色（derive.from）——它们没有直连字段，
 *  但仍算 supported（调用方传 seconds/size 就会被 derive 消费），field 回填派生字段 id。 */
export function roleCoverage(fields: WorkflowField[], extraDeriveRoles: string[] = []) {
    const bindings = resolveRoleBindings(fields);
    const deriveRoleSet = new Set(extraDeriveRoles);
    const deriveField = fields.find((field) => field.derive && field.derive.from.some((role) => deriveRoleSet.has(role)));
    const roles = STANDARD_ROLES.map((role) => {
        const binding = bindings[role];
        const viaDerive = deriveRoleSet.has(role);
        return {
            role,
            label: ROLE_SPECS[role].label,
            openai_param: ROLE_SPECS[role].openai ?? null,
            bound: Boolean(binding) || viaDerive,
            field: binding?.fieldId ?? (viaDerive ? deriveField?.id ?? null : null),
            field_name: binding?.fieldName ?? (viaDerive ? deriveField?.name ?? null : null),
            via: binding?.via ?? (viaDerive ? "derive" as const : null),
        };
    });
    const openaiParams = [...new Set(roles.map((role) => role.openai_param).filter(Boolean))] as string[];
    return {
        roles,
        openai_params: openaiParams,
        supported: openaiParams.filter((param) => roles.some((role) => role.openai_param === param && role.bound)),
        missing: openaiParams.filter((param) => !roles.some((role) => role.openai_param === param && role.bound)),
    };
}
