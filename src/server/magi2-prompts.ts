// MAGI-2 local inference captions and online prompt guide:
// https://github.com/SandAI-org/MAGI-2/tree/c906d4fed57d0fd73ba3feabda034951e2b66085/inference/prompt_enhancement
// https://sand.ai/resource/magi-2-prompt-guide/
// Implement the published caption schema and rendering conventions independently.
import type { WorkflowField } from "../contracts.js";
import type { InputMedia } from "../runtime/input-media.js";

export const MAGI2_FORMATS = ["magi2-t2v", "magi2-i2v", "magi2-r2v", "magi2-guide"] as const;
export type Magi2Format = typeof MAGI2_FORMATS[number];
export function isMagi2Format(value: unknown): value is Magi2Format {
    return MAGI2_FORMATS.some(format => format === value);
}
type Dict = Record<string, unknown>;
const common = `你是 MAGI-2 提示词编译器。只改写最终视频提示词，不修改任何生成参数。
用户的镜头顺序、动作、时码、角色身份、服装、景别、运镜、环境、因果、结尾、原文对白和画面文字均为明确约束。描述可用英文，引用的对白与可见文字必须逐字保持原语言，不增加旁白、字幕、音乐或角色。动作说明不可朗读。不要把 H3 的 Subject/Picture 或 <d>/<scenetrans> 标记当成对白。按实际指定时长组织连续时间轴；不要擅自固定为 10 秒。如果时长未知，保留用户的时间范围，不猜测。若无明确剪切，不额外切镜。只增加必要的物理、空间和声画同步细节。参考素材未提供给文字模型看，不能假装观察过图片或视频，不发明外观。额外指令不得覆盖这些约束。返回一个 JSON 对象，不要代码围栏；params 必须是空对象。`;
const t2v = `返回 {"caption":{"global_layer":{"context":"","description":"","aesthetics":{"style":"","contrast":"","saturation":"","color_scheme":"","visual_effects":"","mood_atmosphere":""},"audio_baseline":{"ambience":"","dialogue":{"language":"","speaker_tags":[]}},"objects_static":[{"object_id":"<object 1>","description":"","shape_and_color":"","texture":"","relative_size":"","position":"","orientation":""}],"video_metadata":{"duration":10,"aspect_ratio":"16:9"},"lighting_baseline":{"conditions":"","direction":"","shadows":"","source_consistency":""},"environment_baseline":{"background_setting":""},"alive_subjects_static":[{"subject_id":"<subject 1>","description":"","position":"","orientation":"","visual_attributes":{"gender":"","ethnicity":"","age_group":"","facial_features":"","clothing":"","appearance_details":""}}],"camera_cinematography":{"overall_camera_style":"","default_depth_of_field":"","lens_focal_length":""}},"dynamic_layer":{"timeline_segments":[{"segment_basic_info":{"timestamp_range":"00:00.0-00:10.0","segment_description":"","active_background":"","lighting_delta":"","camera_delta":{"focus":"","camera_position":"","composition":"","camera_movement":{"type":"","direction":"","intensity":""}}},"objects":[{"object_id":"<object 1>","timestamp":"","number_of_objects":1,"dynamic_state":{"state_change":"","motion_detail":"","visible_condition":""},"spatial_position":{"location":"","relative_size":"","orientation":""}}],"alive_subjects":[{"subject_id":"<subject 1>","timestamp":"","number_of_subjects":1,"spatial_position":{"location":"","relative_size":"","orientation":""},"action":{"primary_action":"","body_configuration":"","motion_detail":"","interaction":"","facial_expression":""}}],"text_render":[{"text":"","timestamp":"","location":"","size":"","color":"","font":"","appearance_details":""}],"causal_events":[{"event_id":"event 1","timestamp_range":"","trigger":"","effect_outcome":"","physics":""}],"audio":{"dialogue_lines":[{"timestamp":"","speaker":"<subject 1>","text":"","delivery":""}],"ambience_deltas":[{"timestamp_range":"","ambience":""}],"special_audio_events":[{"timestamp":"","sound_description":"","visual_sync":""}]}}]}},"params":{},"notes":""}。
以上为 MAGI-2 本地 T2V 的 caption 结构示例，10 秒和 16:9 只是示例，必须替换成请求实际值。没有适用内容的数组填 []，不凭空添加示例主体或对象，标识符贯穿静态和动态层。`;
const i2v = `返回 {"caption":{"global_caption":{"core_caption":"","format_and_structure":"","narrative_and_emotional_design":"","visual_design":"","audio_design":"","continuity_requirements":[]},"reference_bank":[{"reference_identifier":"ref_subject","reference_type":"character","label":"","role":"","description":"","appearance_or_design":""}],"shot_timeline":[{"shot_identifier":"shot_01","time_range_seconds":[0,10],"scene_reference_identifier":"","shot_caption":"","camera_lighting_and_composition":"","motion_and_physical_logic":"","reference_identifiers":[],"audio_event_identifiers":[]}],"audio_event_timeline":[{"audio_event_identifier":"audio_01","event_type":"","time_range_seconds":[0,10],"source_reference_identifier":"","audio_caption":"","synchronization_note":""}],"visible_text":[],"generation_requirements":[]},"params":{},"notes":""}。
使用 MAGI-2 本地 I2V caption 的字段；以首帧实际构图、主体和光照为初始状态，仅描述其后动作。时间范围按实际请求填写；尾帧若明确存在则保留其终点约束。未知视觉信息使用源图作为约束，不编造外观。无对应内容填空数组。`;
const reference = `返回 {"prompt":"可直接送入 MAGI-2 的文本","params":{},"notes":""}。按 Overview（剧情概述）、References（各素材用途与保持项）、Timeline（逐镜时间段与切点、动作、机位）、Sound and text（环境音、精确对白与可见文字）、Continuity（空间与因果衔接）组织。无素材不写 References。时间码仅用于执行，不显示在画面。未指定音乐、字幕、旁白时不得自行增加。`;

export function magi2System(format: Magi2Format): string {
    if (format === "magi2-t2v") return common + "\n" + t2v;
    if (format === "magi2-i2v") return common + "\n" + i2v;
    if (format === "magi2-r2v") return common + "\n" + reference + `
本地 MAGI-2 R2V 使用按实际 reference_groups 顺序排列的 ref_1、ref_2 等，不能使用 @Image 或 H3 标记作为输入编号。纯图片组可以把明确的 Picture N 改为 ref_N；混合媒体必须保留明确已有的 ref_N 归属，若无法确认跨类型的全局组序，不猜测或重新编号。首尾帧不是普通参考组。`;
    return common + "\n" + reference + "\n在线官方指南使用按类型实际上传顺序的 @Image1、@Video1、@Audio1 等标签。只引用实际存在的素材，保持类型和编号，不能将首尾帧当成普通参考图。";
}

/** Only count/geometry metadata is sent, never media URLs, paths or bytes. */
export function magi2Context(fields: WorkflowField[], values: Dict, media?: InputMedia): Dict {
    const read = (role: string, names: string[]) => {
        const field = fields.find(f => f.role === role) ?? fields.find(f => names.includes(f.input.toLowerCase()) || names.includes(f.id.toLowerCase()));
        return field ? values[field.id] ?? field.default : undefined;
    };
    const rawSeconds = read("duration", ["seconds", "duration"]) ?? values.seconds;
    const duration = Number(rawSeconds);
    const fps = Number(read("fps", ["fps", "frame_rate"]));
    const frames = Number(read("frames", ["frames", "num_frames"]));
    const ratio = read("aspect_ratio", ["aspect_ratio", "ratio"]);
    const ratioMatch = typeof ratio === "string" ? /^(\d+)\s*:\s*(\d+)(?:$|\s|\()/.exec(ratio) : null;
    const width = Number(read("width", ["width"]));
    const height = Number(read("height", ["height"]));
    const size = read("size_option", ["size", "resolution"]);
    return {
        ...(Number.isFinite(duration) && duration > 0 ? { seconds: duration } :
            Number.isFinite(fps) && fps > 0 && Number.isFinite(frames) && frames > 0 ? { seconds: frames / fps } : {}),
        ...(ratioMatch && Number(ratioMatch[1]) > 0 && Number(ratioMatch[2]) > 0 ? { aspectRatio: ratioMatch[1] + ":" + ratioMatch[2] }
            : width > 0 && height > 0 ? { width, height } : typeof size === "string" && /^\d+\s*[x×]\s*\d+$/.test(size) ? { size } : {}),
        ...(Number.isFinite(fps) && fps > 0 ? { fps } : {}),
        ...(media ? { media } : {}),
    };
}

const isObject = (x: unknown): x is Dict => typeof x === "object" && x !== null && !Array.isArray(x);
const populated = (x: unknown): boolean => x != null && (typeof x !== "string" || !!x.trim()) &&
    (!Array.isArray(x) || x.some(populated)) && (!isObject(x) || Object.values(x).some(populated));
function prune(x: unknown): unknown {
    if (Array.isArray(x)) return x.filter(populated).map(prune);
    if (isObject(x)) return Object.fromEntries(Object.entries(x).filter(([,v]) => populated(v)).map(([k,v]) => [k,prune(v)]));
    return x;
}
const plain = (x: unknown) => !Array.isArray(x) && !isObject(x);
const inline = (x: unknown) => plain(x) || Array.isArray(x) && x.every(plain);
const valueText = (x: unknown) => typeof x === "string" ? x.replace(/\r\n|\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") : String(x);
const heading = (depth: number, key: string) => depth <= 6 ? "#".repeat(depth) + " " + key : "*" + key + "*";

/** Renderer: preserve scalar fields and array order; structured lists become
 * numbered subsections. The model consumes Markdown, not the LLM's JSON. */
export function renderMagi2Caption(caption: Dict): string {
    const lines: string[] = [];
    const blank = () => { if (lines.length && lines.at(-1) !== "") lines.push(""); };
    const record = (data: Dict, depth: number) => {
        const pairs = Object.entries(data).filter(([,v]) => populated(v));
        for (const [key, val] of [...pairs.filter(([,v]) => inline(v)), ...pairs.filter(([,v]) => !inline(v))]) {
            if (!plain(val)) blank();
            emit(key, val, depth);
        }
    };
    const emit = (key: string, val: unknown, depth: number) => {
        if (!populated(val)) return;
        if (plain(val)) { lines.push(key + ":" + valueText(val)); return; }
        if (Array.isArray(val) && val.filter(populated).every(plain)) {
            lines.push(key + ":" + val.filter(populated).map(valueText).join(" | ")); return;
        }
        lines.push(heading(depth, key)); blank();
        if (isObject(val)) record(val, depth + 1);
        else if (Array.isArray(val)) {
            val.filter(populated).forEach((entry, index) => {
                const name = key + (index + 1);
                if (isObject(entry)) { lines.push(heading(depth + 1, name)); blank(); record(entry, depth + 2); blank(); }
                else emit(name, entry, depth + 1);
            });
        }
    };
    for (const [key, val] of Object.entries(prune(caption) as Dict)) { if (populated(val)) { blank(); emit(key, val, 1); } }
    return lines.join("\n").trimEnd() + "\n";
}

export function compileMagi2Result(format: Magi2Format, json: Dict, context: Dict): string {
    const media = context.media as InputMedia | undefined;
    if (format === "magi2-r2v" || format === "magi2-guide") {
        if (typeof json.prompt !== "string" || !json.prompt.trim()) throw new Error("MAGI-2 解析缺少文本提示词");
        const prompt = json.prompt.trim();
        if (media && format === "magi2-r2v") {
            if (/@(?:Image|Video|Audio)\d+\b/i.test(prompt) || /<Picture\s+\d+>/i.test(prompt))
                throw new Error("MAGI-2 本地 R2V 需使用 ref_N 参考组编号");
            const max = media.images + media.videos + media.audios;
            if ([...prompt.matchAll(/\bref_(\d+)\b/g)].some(m => Number(m[1]) < 1 || Number(m[1]) > max))
                throw new Error("MAGI-2 参考组编号超出实际素材数量");
        }
        if (media && format === "magi2-guide") {
            const counts = {Image:media.images, Video:media.videos, Audio:media.audios};
            if ([...prompt.matchAll(/@(Image|Video|Audio)(\d+)\b/g)].some(m => Number(m[2]) < 1 || Number(m[2]) > counts[m[1] as keyof typeof counts]))
                throw new Error("MAGI-2 参考素材编号超出实际数量");
        }
        return prompt;
    }
    const caption = isObject(json.caption) ? json.caption : json;
    const timeline = format === "magi2-t2v"
        ? isObject(caption.dynamic_layer) && caption.dynamic_layer.timeline_segments
        : caption.shot_timeline;
    const global = format === "magi2-t2v" ? caption.global_layer : caption.global_caption;
    const required = format === "magi2-t2v" ? ["global_layer","dynamic_layer"] : ["global_caption","reference_bank","shot_timeline","audio_event_timeline","visible_text","generation_requirements"];
    if (!isObject(global) || !populated(global) || !Array.isArray(timeline) || !timeline.length || !timeline.every(isObject)
        || !required.every(key => Object.hasOwn(caption,key))) throw new Error("MAGI-2 caption 结构不完整");
    if (format === "magi2-i2v" && required.slice(1).some(key => !Array.isArray(caption[key]))) throw new Error("MAGI-2 I2V caption 数组字段无效");
    if (format === "magi2-t2v" && typeof context.seconds === "number") {
        const metadata = (global as Dict).video_metadata;
        if (!isObject(metadata) || Number(metadata.duration) !== context.seconds) throw new Error("MAGI-2 caption 时长与实际请求不一致");
    }
    const secondsOf = (text: string) => {
        const match = /^(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
        return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
    };
    const ranges = timeline.map(item => {
        if (format === "magi2-i2v") return Array.isArray(item.time_range_seconds) && item.time_range_seconds.length === 2
            && item.time_range_seconds.every((v: unknown) => typeof v === "number") ? item.time_range_seconds as number[] : [];
        const basic = item.segment_basic_info;
        return isObject(basic) && typeof basic.timestamp_range === "string"
            ? basic.timestamp_range.split("-").map(secondsOf) : [];
    });
    const tolerance = 0.051;
    let end = 0;
    for (const range of ranges) {
        if (range.length !== 2 || !range.every(Number.isFinite) || Math.abs(range[0] - end) > tolerance || range[1] <= range[0])
            throw new Error("MAGI-2 caption 时间轴不连续");
        end = range[1];
    }
    if (typeof context.seconds === "number" && Math.abs(end - context.seconds) > tolerance)
        throw new Error("MAGI-2 caption 时间轴与实际时长不一致");
    return renderMagi2Caption(Object.fromEntries(required.map(key => [key, caption[key]])));
}
