/** Tela（H3）试用页标准参数的常用可选值。
 * 后端校验是唯一权威（见 runtime/tela-options.ts、runtime/tela-h3.ts）：
 * 这里只收敛成下拉，避免试用者手填采样器名、Sigma 序列等专家参数。
 * 模型预设默认值不在列表时由 withFallback 补进选项，不丢原值。 */

/** 与后端 TELA_SAMPLERS 一致 */
export { TELA_SAMPLERS } from "../../../src/runtime/tela-options";
import { isTelaSize } from "../../../src/runtime/tela-options";

/** 全部为 32 的倍数（后端硬校验）。
 * 档位取自仓库内实际使用/测试过的 H3 尺寸：1280x704 为默认，
 * 1920x1088 为 1080p 档（1080 不被 32 整除，网格对齐到 1088），
 * 1600x896 为 900p 档（见 drama/video-resolution 注释）。 */
export const TELA_SIZE_OPTIONS = [
    "960x544",
    "1280x704",
    "1600x896",
    "1920x1088",
    "544x960",
    "704x1280",
    "896x1600",
    "1088x1920",
    "1024x1024",
] as const;

/** 试用页下拉文案；未列出的尺寸回退为原始 WxH。 */
export const TELA_SIZE_LABELS: Record<string, string> = {
    "960x544": "横屏 540P · 960×544（省显存）",
    "1280x704": "横屏 720P · 1280×704（默认）",
    "1600x896": "横屏 900P · 1600×896（高清）",
    "1920x1088": "横屏 1080P · 1920×1088（超清）",
    "544x960": "竖屏 540P · 544×960",
    "704x1280": "竖屏 720P · 704×1280（默认）",
    "896x1600": "竖屏 900P · 896×1600（高清）",
    "1088x1920": "竖屏 1080P · 1088×1920（超清）",
    "1024x1024": "方形 · 1024×1024",
};

/** Include custom valid preset/typed dimensions without duplicating list entries. */
export function telaSizeChoices(fallback: unknown, typed?: unknown): string[] {
    return [...new Set([...TELA_SIZE_OPTIONS, ...[fallback, typed].filter(isTelaSize)])];
}

/** 后端范围 0.01–120 秒；留空时后端默认 6 秒 */
export const TELA_SECONDS_OPTIONS = [5, 6, 8, 10, 15, 30, 60, 120] as const;

/** 后端范围 5–1024 帧（24 fps：5 秒=120 帧）；与 seconds 互斥 */
export const TELA_FRAMES_OPTIONS = [24, 48, 72, 120, 144, 192, 240, 360, 480, 720] as const;

/** 后端范围 1–100 步；与 knots 互斥 */
export const TELA_STEPS_OPTIONS = [4, 6, 8, 10, 12, 16, 20, 25, 30, 40, 50] as const;

export const TELA_CFG_OPTIONS = [0.5, 1, 1.5, 2, 2.5, 3, 4, 5] as const;

/** 预设默认值不在常用列表时补进选项，保留原值可继续选中。 */
export function withFallback<T>(options: readonly T[], fallback: T | undefined): T[] {
    if (fallback === undefined || options.includes(fallback)) return [...options];
    return [...options, fallback];
}

/** 试用页可见的标准参数：Sigma 序列（knots）是专家参数，只走预设默认；
 * seconds 与 frames 互斥——选了其一就收起另一项，避免同时提交被后端拒收。 */
export function telaVisibleStandardParams(params: readonly string[], std: Record<string, unknown>): string[] {
    const visible = params.filter((param) => param !== "knots");
    if (std.seconds !== undefined) return visible.filter((param) => param !== "frames");
    if (std.frames !== undefined) return visible.filter((param) => param !== "seconds");
    return visible;
}
