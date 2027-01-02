/** Tela（H3/Magi2 等）试用页参数分层与常用可选值。
 *
 * 试用页对齐 GPT 式标准接口的心智，主区只暴露三个选择：
 * 时长 seconds、尺寸 size、质量 quality（UI 虚拟档，提交时映射为真实 steps）。
 * 其余采样/音频/种子/负面词等全部收进「高级参数」，Sigma 序列（knots）不进表单，
 * 由模型预设与后端保留。后端校验是唯一权威（见 runtime/tela-options.ts、tela-h3.ts）。
 */

/** 与后端 TELA_SAMPLERS 一致 */
export { TELA_SAMPLERS, telaSamplerChoices } from "../../../src/runtime/tela-options";
import { isTelaSize } from "../../../src/runtime/tela-options";

/** 主区尺寸只留横/竖 720P、1080P 四档；全部为 32 的倍数（后端硬校验）。
 *  模型预设的其他尺寸（如 864x480）由 telaSizeChoices 作为 fallback 补进选项，
 *  任意合法自定义尺寸仍可直接输入，不丢能力。 */
export const TELA_SIZE_OPTIONS = [
    "1280x704",
    "1920x1088",
    "704x1280",
    "1088x1920",
] as const;

/** 主区尺寸文案；未列出的尺寸回退为原始 WxH（fallback 会追加「预设默认」）。 */
export const TELA_SIZE_LABELS: Record<string, string> = {
    "1280x704": "横屏 720P · 1280×704",
    "1920x1088": "横屏 1080P · 1920×1088",
    "704x1280": "竖屏 720P · 704×1280",
    "1088x1920": "竖屏 1080P · 1088×1920",
};

/** 主区尺寸选项：保留合法的预设尺寸与当前输入，过滤非法值并去重。 */
export function telaSizeChoices(fallback: unknown, typed?: unknown): string[] {
    return [...new Set([...TELA_SIZE_OPTIONS, ...[fallback, typed].filter(isTelaSize)])];
}

/** 主区时长常用档（后端范围 0.01–120 秒）；留空时跟随模型预设。 */
export const TELA_SECONDS_OPTIONS = [5, 6, 8, 10, 15] as const;

/** 高级：帧数（后端范围 5–1024，24 fps：5 秒≈120 帧）；与 seconds 互斥。 */
export const TELA_FRAMES_OPTIONS = [24, 48, 72, 120, 144, 192, 240, 360, 480, 720] as const;

/** 高级：采样步数（后端范围 1–100）；与 knots 互斥。 */
export const TELA_STEPS_OPTIONS = [4, 6, 8, 10, 12, 16, 20, 25, 30, 40, 50] as const;

/** 高级：CFG 常用档。 */
export const TELA_CFG_OPTIONS = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5] as const;

/** 预设默认值不在常用列表时补进选项，保留原值可继续选中。 */
export function withFallback<T>(options: readonly T[], fallback: T | undefined): T[] {
    if (fallback === undefined || options.includes(fallback)) return [...options];
    return [...options, fallback];
}

/* ------------------------------------------------------------------ 质量档 */

/** 质量是 UI 虚拟参数：Tela 没有独立 quality 字段，真正的精细度杠杆是采样步数。
 *  standard 不提交 steps，保留模型预设自带的 Sigma 序列（当前 H3 预设为 11 点 knots）；
 *  fast/fine 显式提交 steps，后端 withTelaPresetDefaults 会同时移除预设 knots，
 *  不会触发「steps 和 knots 只能指定一项」。 */
export const TELA_QUALITY_STEPS = { fast: 8, fine: 20 } as const;

/** 模型标准档未显式给 steps（如 H3 走 knots Sigma 序列）时，派生质量档使用的基准步数。
 *  取 H3 当前预设 11 点 Sigma 对应的约 10 个采样间隔；派生结果仍吸附到候选步数。 */
export const TELA_QUALITY_BASE_STEPS = 10;

const TELA_QUALITY_DEFAULT_TARGETS = {
    fast: TELA_QUALITY_STEPS.fast,
    fine: TELA_QUALITY_STEPS.fine,
} as const;

export type TelaQualityValue = "standard" | "fast" | "fine" | "custom";

/** 按模型自身的默认步数（detail.defaults.steps）与可选步数候选，派生流畅/精细档实际提交值。
 *  流畅≈基准×0.8 且严格低于基准（候选内取最近），精细≈基准×2 且严格高于基准；
 *  缺省基准（H3 knots 预设）回退经验档 8/20。不同模型（如 Magi2 默认 8 步、
 *  4 步 turbo 预设）由此得到与自身默认值方向一致的档位，而不是全站写死同一组步数。 */
export function telaQualityTargets(
    defaultSteps: unknown,
    candidates: readonly number[] = TELA_STEPS_OPTIONS,
): { fast: number; fine: number } {
    const baseNum = Number(defaultSteps);
    const base = Number.isFinite(baseNum) && baseNum > 0 ? baseNum : TELA_QUALITY_BASE_STEPS;
    const nums = [...new Set(candidates.map(Number).filter((n) => Number.isFinite(n) && n > 0))]
        .sort((a, b) => a - b);
    const nearest = (pool: number[], target: number): number =>
        pool.reduce((best, n) => (Math.abs(n - target) < Math.abs(best - target) ? n : best), pool[0]);
    const below = nums.filter((n) => n < base);
    const above = nums.filter((n) => n > base);
    const fast = below.length
        ? nearest(below, base * 0.8)
        : (nums[0] ?? Math.round(base * 0.8));
    const fine = above.length
        ? nearest(above, base * 2)
        : (nums[nums.length - 1] ?? Math.round(base * 2));
    return { fast, fine };
}

/** 质量下拉选项；步数标签使用派生目标，只承诺真正会提交的数值。 */
export function telaQualityOptions(
    targets: { fast: number; fine: number } = TELA_QUALITY_DEFAULT_TARGETS,
): ReadonlyArray<{ value: Exclude<TelaQualityValue, "custom">; label: string }> {
    return [
        { value: "standard", label: "标准 · 模型预设采样（推荐）" },
        { value: "fast", label: `流畅 · 约 ${targets.fast} 步，出片更快` },
        { value: "fine", label: `精细 · 约 ${targets.fine} 步，采样更充分` },
    ];
}

/** 默认（8/20）质量选项，供不区分模型的静态场景与测试使用。 */
export const TELA_QUALITY_OPTIONS = telaQualityOptions(TELA_QUALITY_DEFAULT_TARGETS);

/** 由当前 steps 派生质量选择器的值；未显式设置 steps 即标准（沿用预设）。 */
export function telaQualityFromSteps(
    steps: unknown,
    targets: { fast: number; fine: number } = TELA_QUALITY_DEFAULT_TARGETS,
): TelaQualityValue {
    if (steps === undefined || steps === null || steps === "") return "standard";
    const n = Number(steps);
    if (n === targets.fast) return "fast";
    if (n === targets.fine) return "fine";
    return "custom";
}

/** 质量选择器 → 要写入请求的 steps；standard 返回 undefined（删除 steps，回退预设）。 */
export function telaQualityToSteps(
    value: TelaQualityValue,
    targets: { fast: number; fine: number } = TELA_QUALITY_DEFAULT_TARGETS,
): number | undefined {
    if (value === "fast") return targets.fast;
    if (value === "fine") return targets.fine;
    return undefined;
}

/* ------------------------------------------------------------------ 参数分组 */

/** 主区固定字段（质量为虚拟字段，不在后端 supported 内）。 */
export const TELA_PRIMARY_FIELDS = ["seconds", "size"] as const;

/** 收进「高级参数」的首选字段及展示顺序。 */
export const TELA_ADVANCED_FIELDS = [
    "frames",
    "steps",
    "cfg",
    "sampler",
    "audio",
    "ref_image_size",
    "seed",
    "negative_prompt",
] as const;

const TELA_PRIMARY_SET = new Set<string>(TELA_PRIMARY_FIELDS);
const TELA_ADVANCED_SET = new Set<string>(TELA_ADVANCED_FIELDS);

/** 永不渲染成表单控件的字段：
 *  knots 是预设 Sigma 序列（由模型预设与后端保留）；quality 是本页虚拟控件；
 *  prompt 已由主提示词框负责。其余未列入白名单的受支持字段（如 Magi2 的 fps）
 *  必须兜底进入高级区，避免换模型时丢能力。 */
const TELA_HIDDEN_FIELDS = new Set(["knots", "quality", "prompt"]);

/** 高级区实际渲染的参数：白名单字段按固定顺序在前，其余受支持字段按后端顺序追加；
 *  执行 seconds/frames 互斥收起（选了时长就隐藏帧数，setValue 同时清掉对侧值）。 */
export function telaAdvancedParams(all: readonly string[], std: Record<string, unknown>): string[] {
    const ordered = [
        ...TELA_ADVANCED_FIELDS.filter((key) => all.includes(key)),
        ...all.filter((key) =>
            !TELA_ADVANCED_SET.has(key)
            && !TELA_PRIMARY_SET.has(key)
            && !TELA_HIDDEN_FIELDS.has(key)),
    ];
    return [...new Set(ordered)]
        .filter((key) => !(key === "frames" && std.seconds !== undefined));
}
