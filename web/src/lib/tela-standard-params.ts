/** Tela（H3）试用页参数分层与常用可选值。
 *
 * 试用页对齐 GPT 式标准接口的心智，主区只暴露三个选择：
 * 时长 seconds、尺寸 size、质量 quality（UI 虚拟档，提交时映射为真实 steps）。
 * 其余采样/音频/种子/负面词等全部收进「高级参数」，Sigma 序列（knots）不进表单，
 * 由模型预设与后端保留。后端校验是唯一权威（见 runtime/tela-options.ts、tela-h3.ts）。
 */

/** 与后端 TELA_SAMPLERS 一致 */
export { TELA_SAMPLERS } from "../../../src/runtime/tela-options";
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

/** 主区时长常用档（后端范围 0.01–120 秒）；留空时跟随模型预设（当前 H3 预设为 120 帧=5 秒）。 */
export const TELA_SECONDS_OPTIONS = [5, 6, 8, 10, 15] as const;

/** 高级：帧数（后端范围 5–1024，24 fps：5 秒=120 帧）；与 seconds 互斥。 */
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

/** 质量是 UI 虚拟参数：H3/Tela 没有独立 quality 字段，真正的精细度杠杆是采样步数。
 *  standard 不提交 steps，保留模型预设自带的 Sigma 序列（当前 H3 预设 er_sde 10 步）；
 *  fast/fine 显式提交 steps，后端 withTelaPresetDefaults 会同时移除预设 knots，
 *  不会触发「steps 和 knots 只能指定一项」。8 步是 H3 加速生态的成熟档位，20 步为更细档。 */
export const TELA_QUALITY_STEPS = { fast: 8, fine: 20 } as const;

export type TelaQualityValue = "standard" | "fast" | "fine" | "custom";

export const TELA_QUALITY_OPTIONS: ReadonlyArray<{ value: Exclude<TelaQualityValue, "custom">; label: string }> = [
    { value: "standard", label: "标准 · 模型预设采样（推荐）" },
    { value: "fast", label: "流畅 · 约 8 步，出片更快" },
    { value: "fine", label: "精细 · 约 20 步，采样更充分" },
];

/** 由当前 steps 派生质量选择器的值；未显式设置 steps 即标准（沿用预设）。 */
export function telaQualityFromSteps(steps: unknown): TelaQualityValue {
    if (steps === undefined || steps === null || steps === "") return "standard";
    const n = Number(steps);
    if (n === TELA_QUALITY_STEPS.fast) return "fast";
    if (n === TELA_QUALITY_STEPS.fine) return "fine";
    return "custom";
}

/** 质量选择器 → 要写入请求的 steps；standard 返回 undefined（删除 steps，回退预设）。 */
export function telaQualityToSteps(value: TelaQualityValue): number | undefined {
    if (value === "fast") return TELA_QUALITY_STEPS.fast;
    if (value === "fine") return TELA_QUALITY_STEPS.fine;
    return undefined;
}

/* ------------------------------------------------------------------ 参数分组 */

/** 主区三要素中除虚拟 quality 外、由后端标准参数直接提供的字段（按此固定顺序）。 */
export const TELA_PRIMARY_FIELDS = ["seconds", "size"] as const;

/** 收进「高级参数」的字段及展示顺序；knots 永不进表单。 */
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

/** 高级区实际渲染的参数：与后端已暴露参数取交集，并执行 seconds/frames 互斥收起。
 *  选了时长就隐藏帧数（setValue 同时清掉对侧值），避免同时提交被后端拒收。 */
export function telaAdvancedParams(all: readonly string[], std: Record<string, unknown>): string[] {
    return TELA_ADVANCED_FIELDS
        .filter((key) => all.includes(key))
        .filter((key) => !(key === "frames" && std.seconds !== undefined));
}
