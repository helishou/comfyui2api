import type { WorkflowField } from "../contracts.js";
import { resolveRoleBindings, type StandardRole } from "../workflows/standard-fields.js";
import { evaluateDeriveExpr, type DeriveValue } from "../workflows/derive-expr.js";

/**
 * OpenAI 标准参数 → 工作流字段值的「翻译层」。
 *
 * 分层原则：
 * 1. 能用**字段角色**（prompt / width / size_option / seed / voice …）就绝不猜名字；
 * 2. 没有角色的旧工作流退回正则别名（与历史行为一致，不制造迁移断层）；
 * 3. 值需要翻译的（size→分辨率选项、quality→HIGH、voice→音色选项、language→中文/EN）在这里翻，
 *    翻不动的报进 `standard_ignored` 说明原因，不静默丢。
 */

export type StandardReport = { param: string; reason?: string; mapped_to?: string; note?: string };

const SIZE_RE = /^\s*(\d{2,5})\s*[x×*]\s*(\d{2,5})\s*$/i;
const OPTION_SIZE_RE = /(\d{2,5})\s*[x×*]\s*(\d{2,5})/i;
const OPTION_RATIO_RE = /(\d{1,2})\s*[:：\/]\s*(\d{1,2})/;

export function parseSize(value: unknown): { width: number; height: number } | null {
    if (typeof value !== "string") return null;
    const match = SIZE_RE.exec(value);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    return width > 0 && height > 0 ? { width, height } : null;
}

/** 从下拉选项里挑最贴近请求宽高的分辨率（先精确、再按面积差、再按比例差）。 */
export function pickSizeOption(options: string[], width: number, height: number): string | null {
    const parsed = options
        .map((option) => {
            const match = OPTION_SIZE_RE.exec(option);
            return match ? { option, width: Number(match[1]), height: Number(match[2]) } : null;
        })
        .filter((item): item is { option: string; width: number; height: number } => Boolean(item));
    if (!parsed.length) return null;
    const exact = parsed.find((item) => item.width === width && item.height === height);
    if (exact) return exact.option;
    const target = width * height;
    const targetRatio = width / height;
    const scored = parsed
        .map((item) => ({
            item,
            areaDiff: Math.abs(Math.log((item.width * item.height) / target)),
            ratioDiff: Math.abs(Math.log(item.width / item.height / targetRatio)),
        }))
        .sort((a, b) => a.areaDiff + a.ratioDiff * 2 - (b.areaDiff + b.ratioDiff * 2));
    return scored[0]?.item.option ?? null;
}

/** WxH → 最贴近的画面比例选项（"16:9 (Widescreen)" 这类）。 */
export function pickAspectOption(options: string[], width: number, height: number): string | null {
    const target = Math.log(width / height);
    const parsed = options
        .map((option) => {
            const match = OPTION_RATIO_RE.exec(option);
            if (!match) return null;
            const w = Number(match[1]);
            const h = Number(match[2]);
            return w > 0 && h > 0 ? { option, diff: Math.abs(Math.log(w / h) - target) } : null;
        })
        .filter((item): item is { option: string; diff: number } => Boolean(item))
        .sort((a, b) => a.diff - b.diff);
    return parsed.find((item) => item.diff < 0.08)?.option ?? null;
}

const QUALITY_ALIASES: Record<string, string[]> = {
    hd: ["high", "hd", "ultra", "高清"],
    high: ["high", "hd", "ultra", "高清", "高"],
    medium: ["medium", "standard", "mid", "中"],
    low: ["low", "draft", "低"],
    standard: ["standard", "medium", "中"],
    ultra: ["ultra", "high", "超高"],
    auto: [],
};

const LANGUAGE_ALIASES: Record<string, string[]> = {
    zh: ["zh", "中文", "chinese", "cn"],
    en: ["en", "英文", "english"],
    ja: ["ja", "日文", "日语", "japanese"],
    es: ["es", "西班牙", "spanish"],
    ar: ["ar", "阿拉伯", "arabic"],
    ko: ["ko", "韩文", "korean"],
    fr: ["fr", "法文", "french"],
    de: ["de", "德文", "german"],
};

const STYLE_ALIASES: Record<string, string[]> = {
    vivid: ["vivid", "鲜艳", "强烈"],
    natural: ["natural", "自然", "写实"],
};

/** 把开放取值（hd / 中文 / vivid）落到下拉选项上：先精确、再别名、再包含。 */
export function pickEnumOption(options: string[], value: string, aliases: Record<string, string[]> = {}): string | null {
    const wanted = value.trim().toLowerCase();
    if (!wanted) return null;
    const direct = options.find((option) => option.trim().toLowerCase() === wanted);
    if (direct) return direct;
    for (const alias of aliases[wanted] ?? []) {
        const hit = options.find((option) => option.trim().toLowerCase() === alias);
        if (hit) return hit;
        const partial = options.find((option) => option.toLowerCase().includes(alias));
        if (partial) return partial;
    }
    const contains = options.find((option) => option.toLowerCase().includes(wanted));
    return contains ?? null;
}

/** 音色：`alloy` 这类 OpenAI 名字对上「音色档案」下拉时，按包含匹配；对不上就直说。 */
export function pickVoiceOption(options: string[], voice: string): string | null {
    const wanted = voice.trim().toLowerCase();
    if (!wanted) return null;
    const direct = options.find((option) => option.trim().toLowerCase() === wanted);
    if (direct) return direct;
    const partial = options.find((option) => option.toLowerCase().includes(wanted));
    if (partial) return partial;
    const base = wanted.replace(/\.(safetensors|ckpt|pt|wav|mp3)$/i, "");
    const byFile = options.find((option) => option.toLowerCase().includes(base));
    return byFile ?? null;
}

function bindings(fields: WorkflowField[]) {
    const resolved = resolveRoleBindings(fields);
    const field = (role: StandardRole) => {
        const binding = resolved[role];
        if (!binding) return null;
        return fields.find((item) => item.id === binding.fieldId) ?? null;
    };
    return { resolved, field };
}

function asNumber(field: WorkflowField, value: unknown): number | null {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    const clamped = [
        field.min !== undefined ? Math.max(field.min, numeric) : numeric,
        field.max !== undefined ? Math.min(field.max, numeric) : numeric,
    ];
    return field.max !== undefined ? Math.min(field.max, clamped[0]) : clamped[0];
}

export type RoleApplication = {
    values: Record<string, unknown>;
    applied: StandardReport[];
    ignored: StandardReport[];
};

/**
 * 把请求里的标准参数按角色写进字段值。
 * `handled` 收集本层吃掉的参数名，避免上层再按“未知键”重复处理一遍。
 */
export function applyStandardParams(fields: WorkflowField[], request: Record<string, unknown>): RoleApplication & { handled: Set<string> } {
    const { field } = bindings(fields);
    const values: Record<string, unknown> = {};
    const applied: StandardReport[] = [];
    const ignored: StandardReport[] = [];
    const handled = new Set<string>();
    const put = (param: string, target: WorkflowField, value: unknown) => {
        values[target.id] = value;
        applied.push({ param, mapped_to: target.id, note: target.name });
        handled.add(param);
    };
    const skip = (param: string, reason: string) => {
        ignored.push({ param, reason });
        handled.add(param);
    };

    // 提示词
    const promptField = field("prompt");
    const prompt = typeof request.prompt === "string" ? request.prompt : typeof request.input === "string" ? request.input : "";
    if (prompt && promptField) put("prompt", promptField, prompt);
    else if (prompt) skip("prompt", "该工作流没有绑定提示词字段");

    const negative = typeof request.negative_prompt === "string" ? request.negative_prompt : "";
    if (negative) {
        const target = field("negative_prompt");
        if (target) put("negative_prompt", target, negative);
        else skip("negative_prompt", "该工作流没有负面提示词字段");
    }

    // 尺寸：宽高 → 分辨率下拉 → 比例下拉，三选一
    const size = parseSize(request.size);
    if (size) {
        const width = field("width");
        const height = field("height");
        const sizeOption = field("size_option");
        const aspect = field("aspect_ratio");
        if (width && height) {
            const w = asNumber(width, size.width);
            const h = asNumber(height, size.height);
            if (w !== null) put("size.width", width, w);
            if (h !== null) put("size.height", height, h);
            // 有些工作流把宽高放在「使用自定义分辨率 / Use custom resolution」开关后面：
            // 只写宽高不打开开关等于没写，画面还是走 Resolution 下拉的默认值。
            for (const gate of fields) {
                if (gate.type !== "boolean") continue;
                if (!/custom|自定义|手动|manual|enable|启用/i.test(`${gate.name ?? ""} ${gate.id}`)) continue;
                put("size.gate", gate, true);
            }
        } else if (sizeOption?.options?.length) {
            // 选项可能是「1920x1080 (16:9)」这种带像素的，也可能只是「16:9 (Widescreen)」，
            // 两种都要能翻——否则 ResolutionSelector 这类节点会白拿一个下拉却永远匹配不上。
            const option = pickSizeOption(sizeOption.options, size.width, size.height)
                ?? pickAspectOption(sizeOption.options, size.width, size.height);
            if (option) put("size", sizeOption, option);
            else skip("size", `${sizeOption.name} 的选项里没有接近 ${size.width}x${size.height} 的值`);
        } else if (aspect?.options?.length) {
            const option = pickAspectOption(aspect.options, size.width, size.height);
            if (option) put("size", aspect, option);
            else skip("size", `${aspect.name} 的选项里没有接近 ${size.width}:${size.height} 的比例`);
        } else {
            skip("size", "该工作流没有绑定宽/高、分辨率或画面比例字段");
        }
    }

    // 数值类标准参数
    const numericParams: Array<[string, StandardRole, unknown]> = [
        ["seed", "seed", request.seed],
        ["steps", "steps", request.steps ?? request.num_inference_steps],
        ["cfg", "cfg", request.cfg_scale ?? request.cfg],
        ["guidance", "guidance", request.guidance_scale ?? request.guidance],
        ["fps", "fps", request.fps],
        ["frames", "frames", request.frames],
        ["seconds", "duration", request.seconds ?? request.duration],
        ["speed", "speed", request.speed],
    ];
    for (const [param, role, raw] of numericParams) {
        if (raw === undefined || raw === null || raw === "") continue;
        const target = field(role);
        if (!target) {
            skip(param, `该工作流没有绑定「${role}」字段`);
            continue;
        }
        const numeric = asNumber(target, raw);
        if (numeric === null) {
            skip(param, `值 ${String(raw)} 不是数字`);
            continue;
        }
        put(param, target, numeric);
        // 视频时长还有一个引擎级契约：values.seconds 给执行器换算帧数用
        if (role === "duration") values.seconds = numeric;
    }
    // 即使没有 duration 字段，OpenAI 的 seconds 也照旧走引擎契约
    const secondsRaw = request.seconds ?? request.duration;
    if (secondsRaw !== undefined && secondsRaw !== null && secondsRaw !== "" && values.seconds === undefined) {
        const numeric = Number(secondsRaw);
        if (Number.isFinite(numeric)) values.seconds = numeric;
    }

    // 枚举类：quality / style / language / voice
    const enumParams: Array<[string, StandardRole, string, Record<string, string[]>]> = [
        ["quality", "quality", String(request.quality ?? ""), QUALITY_ALIASES],
        ["style", "style", String(request.style ?? ""), STYLE_ALIASES],
        ["language", "language", String(request.language ?? ""), LANGUAGE_ALIASES],
    ];
    for (const [param, role, raw, aliases] of enumParams) {
        if (!raw) continue;
        const target = field(role);
        if (!target) {
            skip(param, `该工作流没有绑定「${role}」字段`);
            continue;
        }
        const options = Array.isArray(target.options) ? target.options.map(String) : [];
        if (!options.length) {
            put(param, target, raw);
            continue;
        }
        const option = pickEnumOption(options, raw, aliases);
        if (option) put(param, target, option);
        else skip(param, `${target.name} 的选项里没有 ${raw}（可选：${options.slice(0, 6).join(" / ")}）`);
    }

    const voice = typeof request.voice === "string" ? request.voice : "";
    if (voice) {
        const target = field("voice");
        if (!target) skip("voice", "该工作流没有绑定音色字段");
        else {
            const options = Array.isArray(target.options) ? target.options.map(String) : [];
            if (!options.length) put("voice", target, voice);
            else {
                const option = pickVoiceOption(options, voice);
                if (option) put("voice", target, option);
                else skip("voice", `${target.name} 里没有音色 ${voice}（可选：${options.slice(0, 4).join(" / ")}）`);
            }
        }
    }

    // 明确无法落地的标准参数：不报错，但要让人看见
    for (const param of ["output_format", "background", "moderation", "output_compression", "partial_images", "input_fidelity"]) {
        if (request[param] === undefined || request[param] === null) continue;
        skip(param, "引擎返回 ComfyUI 原始字节，不做转码/透明度/审核改写");
    }
    if (request.user !== undefined && request.user !== null) {
        skip("user", "已记录到生成日志，不参与执行");
        handled.add("user");
    }

    return { values, applied, ignored, handled };
}

/**
 * 从原始请求构建 derive 表达式的变量表。
 * - 只放 derive.from 声明的角色，未声明的一律不放（求值时引用会报「未知变量」，正是白名单语义）。
 * - size 解析成 {width,height} 对象；fps 缺省 24（与 duration.ts 的 durationToFrames 默认一致）。
 * - 数值角色取原始请求值，不夹紧、不翻译——派生要的是「动参数本身」。
 */
export function deriveVars(request: Record<string, unknown>, from: string[]): Record<string, DeriveValue> {
    const vars: Record<string, DeriveValue> = {};
    const num = (fromKey: string, asKey = fromKey) => {
        const raw = request[fromKey];
        if (raw === undefined || raw === null || raw === "") return;
        const value = Number(raw);
        if (Number.isFinite(value)) vars[asKey] = value;
    };
    for (const role of from) {
        switch (role) {
            case "duration":
                num("seconds", "duration");
                if (vars.duration === undefined) num("duration");
                break;
            case "size": {
                const parsed = parseSize(request.size);
                if (parsed) vars.size = parsed;
                break;
            }
            case "fps":
                num("fps");
                if (vars.fps === undefined) vars.fps = 24;
                break;
            default:
                num(role);
        }
    }
    return vars;
}

/**
 * 应用字段派生公式：对每个声明了 derive 的字段，用 from 声明的标准角色原始值求值，
 * 写进该字段值。**覆盖** applyStandardParams 可能已写入的同字段值（derive 就是最终算式）。
 * 返回 applied/ignored 回执，交给上层并进 standard_mapped / standard_unsupported。
 */
export function applyDerivedFields(
    fields: WorkflowField[],
    request: Record<string, unknown>,
): { values: Record<string, unknown>; applied: StandardReport[]; ignored: StandardReport[] } {
    const values: Record<string, unknown> = {};
    const applied: StandardReport[] = [];
    const ignored: StandardReport[] = [];
    for (const field of fields) {
        const derive = field.derive;
        if (!derive || !Array.isArray(derive.from) || typeof derive.expr !== "string") continue;
        const vars = deriveVars(request, derive.from);
        const result = evaluateDeriveExpr(derive.expr, vars);
        if (result.ok) {
            // 派生结果仍按字段自身的 min/max 夹紧，避免算出越界值进节点。
            const value = asNumber(field, result.value) ?? result.value;
            values[field.id] = value;
            applied.push({ param: `derive:${field.id}`, mapped_to: field.id, note: `${derive.expr} → ${value}（${field.name ?? field.id}）` });
        } else {
            ignored.push({ param: `derive:${field.id}`, reason: `公式 ${derive.expr} 求值失败：${result.error}` });
        }
    }
    return { values, applied, ignored };
}
