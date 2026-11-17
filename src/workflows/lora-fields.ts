import type { WorkflowField } from "../contracts.js";

/**
 * LoRA 相关字段的公共语义。
 *
 * 两个地方要用同一套判断，否则会互相打架：
 *  - `server/llm.ts`：提示词编译时把触发词识别成 LoRA 开关，并把强度约束在 0~1
 *  - `workflows/executor.ts`：真正落到图里之前再收一次（用户手填、画布直传都可能给怪值）
 *
 * 放在 workflows/ 而不是 server/：执行器不能反向依赖 server 层。
 */

/** ComfyUI 的 LoRA 加载器（LoraLoader / LoraLoaderModelOnly / nanfeng 等）统一用这两个输入 */
const LORA_STRENGTH_INPUTS = new Set(["strength_model", "strength_clip"]);

/** 强度跑飞时的回退值：常规 LoRA 开到 0.8 就好，别默认顶格 1.0 */
export const LORA_DEFAULT_STRENGTH = 0.8;

/** 字段名太泛时不要当触发词去删，否则会把正常描述吃掉 */
const GENERIC_FIELD_NAMES = new Set([
    "强度", "权重", "数值", "数量", "比例", "步数", "种子", "提示词", "风格", "质量",
    "strength", "weight", "value", "scale", "steps", "seed", "prompt", "style", "quality", "lora",
]);

export function isLoraStrengthField(field: WorkflowField): boolean {
    if (field.type !== "number" && field.type !== "slider") return false;
    if (LORA_STRENGTH_INPUTS.has(String(field.input ?? "").trim())) return true;
    return /lora/i.test(String(field.name ?? ""));
}

/** 这个字段能否当作「触发词」从提示词里摘掉（名字太泛/纯数字的不算）。 */
export function loraTriggerOf(field: WorkflowField): string {
    if (!isLoraStrengthField(field)) return "";
    const name = String(field.name ?? "").trim();
    if (name.length < 2) return "";
    if (GENERIC_FIELD_NAMES.has(name.toLowerCase())) return "";
    if (/^[\d._-]+$/.test(name)) return "";
    return name;
}

/**
 * 把提示词里残留的 LoRA 触发词摘掉。
 *
 * 触发词的作用是「开关某个 LoRA」，落到字段上就该从文本里消失；
 * 模型经常只记得填参数、忘了删词，所以这里再做一次确定性的收尾。
 */
export function stripLoraTriggers(prompt: string, fields: WorkflowField[]): { prompt: string; removed: string[] } {
    let text = prompt ?? "";
    const removed: string[] = [];
    for (const field of fields) {
        const trigger = loraTriggerOf(field);
        if (!trigger) continue;
        // 触发词常带 .safetensors 后缀写法，一并处理
        for (const pattern of [trigger, `${trigger}.safetensors`]) {
            if (!text.includes(pattern)) continue;
            text = text.split(pattern).join("");
            if (!removed.includes(trigger)) removed.push(trigger);
        }
    }
    if (!removed.length) return { prompt, removed };
    text = text
        .replace(/[ \t]{2,}/g, " ")
        // 西文触发词摘掉后常在中文之间留下空格（"用 画一张"），这里收掉
        .replace(/(?<=[\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff])/g, "")
        .replace(/[，,]{2,}/g, "，")
        .replace(/^[\s，,、。·\-]+/, "")
        .replace(/[\s，,、]+$/, "")
        .trim();
    return { prompt: text || prompt, removed };
}

/**
 * LoRA 强度取值：保留小数，并约束在字段区间（没写区间就用 0~1）。
 * 跑飞的（比如 7、-3）直接回退到常规 0.8，而不是悄悄顶到 1.0。
 */
export function normalizeLoraStrength(field: WorkflowField, value: unknown): number | null {
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric)) return null;
    const low = field.min ?? 0;
    const high = field.max ?? 1;
    if (numeric < low || numeric > high) return LORA_DEFAULT_STRENGTH;
    return numeric;
}
