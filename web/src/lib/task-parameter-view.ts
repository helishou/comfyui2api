type Snapshot = Record<string, unknown>;
type ParameterRow = { key: string; label: string; value: unknown };
type GroupSpec = [string, [string, string][]];

const sections: GroupSpec[] = [
    ["画面与声音", [["size", "分辨率"], ["width", "宽度"], ["height", "高度"], ["seconds", "时长（秒）"],
        ["frames", "帧数"], ["fps", "帧率"], ["preview", "生成中预览"], ["audio_mode", "声音模式"]]],
    ["模型与采样", [["checkpoint", "视频模型"], ["loras", "LoRA 指令"], ["sampler", "采样器"],
        ["steps", "步数"], ["knots", "Sigma 序列"], ["cfg", "CFG"], ["seed", "种子"]]],
    ["参考素材", [["reference_count", "参考图数量"], ["video_reference_count", "参考视频数量"],
        ["audio_reference_count", "参考音频数量"], ["first_frame", "首帧"], ["last_frame", "尾帧"]]],
];

/** Only summarize saved values. Never synthesize missing parameters from current defaults. */
export function taskParameterView(snapshot: Snapshot = {}, runPrompt?: string | null, latestLogPrompt?: string | null) {
    const rest = new Map(Object.entries(snapshot));
    const prompt = typeof snapshot.prompt === "string" ? snapshot.prompt : runPrompt;
    const promptLabel = typeof snapshot.prompt !== "string" && latestLogPrompt && latestLogPrompt === runPrompt
        ? "最近日志提示词" : "任务提示词";
    if (typeof snapshot.prompt === "string") rest.delete("prompt");
    const negative = typeof snapshot.negative_prompt === "string" ? snapshot.negative_prompt : undefined;
    if (negative !== undefined) rest.delete("negative_prompt");
    const dimensions = typeof snapshot.size === "string" && /^(\d+)x(\d+)$/.exec(snapshot.size);
    if (dimensions) {
        // Keep conflicting or nonstandard fields visible instead of just trusting "size".
        for (const [key, index] of [["width", 1], ["height", 2]] as const) {
            const value = snapshot[key];
            if ((typeof value === "number" || typeof value === "string") && String(value) === dimensions[index]) rest.delete(key);
        }
    }
    const groups = sections.map(([title, fields]) => {
        const rows: ParameterRow[] = [];
        for (const [key, label] of fields) {
            if (!rest.has(key)) continue;
            rows.push({ key, label, value: rest.get(key) });
            rest.delete(key);
        }
        return { title, rows };
    });
    if (rest.size) groups.push({ title: "其他已记录参数", rows: [...rest].map(([key, value]) => ({ key, label: key, value })) });
    return { groups: groups.filter(group => group.rows.length), prompt, promptLabel, negative };
}

export function parameterText(key: string, value: unknown): string {
    if ((key === "first_frame" || key === "last_frame") && typeof value === "boolean") return value ? "已使用" : "未使用";
    if (key === "preview" && typeof value === "boolean") return value ? "开启" : "关闭";
    if (key === "audio_mode") {
        if (value === "none") return "关闭（none）";
        if (value === "generate") return "生成（generate）";
        if (value === "forced") return "强制（forced）";
    }
    if (typeof value === "string") return value || "（空字符串）";
    // Future array/object fields keep their boundaries, including false, zero and nested lists.
    return JSON.stringify(value) ?? "未记录";
}

/** Interpret only the reset and branch syntax emitted by telaLoraOptions. Anything else stays verbatim. */
export function loraInstruction(value: unknown): { name: string; detail?: string } {
    if (value === "lora=none") return { name: "清除已有 LoRA" };
    const match = typeof value === "string" && /^lora=([^:\\/=]+\.safetensors):([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?):branch$/iu.exec(value);
    if (match) return { name: match[1], detail: "权重 " + match[2] + " · branch" };
    return { name: parameterText("", value) };
}
