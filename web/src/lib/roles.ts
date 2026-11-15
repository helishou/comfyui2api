/** 标准角色选项：与 src/workflows/standard-fields.ts 的 STANDARD_ROLES 保持一致。 */
export const ROLE_OPTIONS: Array<{ value: string; label: string; param: string | null }> = [
    { value: "prompt", label: "提示词", param: "prompt" },
    { value: "negative_prompt", label: "负面提示词", param: "negative_prompt" },
    { value: "width", label: "宽度", param: "size" },
    { value: "height", label: "高度", param: "size" },
    { value: "size_option", label: "分辨率选项", param: "size" },
    { value: "aspect_ratio", label: "画面比例", param: "size" },
    { value: "seed", label: "随机种子", param: "seed" },
    { value: "steps", label: "步数", param: "steps" },
    { value: "cfg", label: "CFG", param: "cfg" },
    { value: "guidance", label: "引导强度", param: null },
    { value: "fps", label: "帧率", param: null },
    { value: "frames", label: "帧数", param: null },
    { value: "duration", label: "时长（秒）", param: "seconds" },
    { value: "voice", label: "音色", param: "voice" },
    { value: "speed", label: "语速", param: "speed" },
    { value: "language", label: "语言", param: "language" },
    { value: "quality", label: "质量", param: "quality" },
    { value: "style", label: "风格", param: "style" },
    { value: "input_image", label: "输入图片", param: "image" },
    { value: "input_video", label: "输入视频", param: "video" },
    { value: "input_audio", label: "输入音频", param: "audio" },
];

export const ROLE_LABEL = new Map(ROLE_OPTIONS.map((option) => [option.value, option.label]));

/** 覆盖率一句话：这个工作流能接哪些 OpenAI 标准参数。 */
export function coverageText(coverage: { supported: string[]; missing: string[] } | null): string {
    if (!coverage) return "";
    const supported = coverage.supported.length ? coverage.supported.join(" / ") : "无";
    const missing = coverage.missing.length ? `；缺 ${coverage.missing.join(" / ")}` : "";
    return `标准参数：${supported}${missing}`;
}
