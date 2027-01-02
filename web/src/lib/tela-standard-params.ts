/** Tela（H3）试用页标准参数的常用可选值。
 * 后端校验是唯一权威（见 runtime/tela-options.ts、runtime/tela-h3.ts）：
 * 这里只收敛成下拉，避免试用者手填采样器名、Sigma 序列等专家参数。
 * 模型预设默认值不在列表时由 withFallback 补进选项，不丢原值。 */

/** 与后端 TELA_SAMPLERS 一致 */
export const TELA_SAMPLERS = ["lcm", "euler", "piflow", "res_2s", "euler_ancestral", "res_multistep", "dpmpp_2m", "dpmpp_2m_sde", "er_sde", "dpmpp_3m_sde"] as const;

/** 均为 32 的倍数；1280x704 为 Tela 默认尺寸 */
export const TELA_SIZE_OPTIONS = [
    "1280x704",
    "1920x1080",
    "1024x576",
    "960x544",
    "1344x768",
    "768x1344",
    "720x1280",
    "1080x1920",
    "1024x1024",
    "640x360",
    "352x640",
] as const;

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
