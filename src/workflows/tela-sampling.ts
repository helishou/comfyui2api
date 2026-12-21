import { type TelaFrame, normalizeTelaKnots, TELA_SAMPLERS } from "../runtime/tela-options.js";
import { type inspectTelaGraph, type TelaGraph } from "./tela-graph.js";

type Inspection = ReturnType<typeof inspectTelaGraph>;
export function telaFrameSlots(graph: TelaGraph, h3: string[], view: Inspection, native: Set<string>): TelaFrame[] {
    const modes = h3.flatMap((id): TelaFrame[][] => {
        const type = graph[id].class_type;
        // Audio conditioning doesn't define the image-mode contract.
        if (type === "MiniMaxH3AudioConditioningT8") return [];
        if (native.has(type ?? "")) {
            const mode = ["文生视频", "图生视频", "首尾帧"].map(k => {
                const x = view.scalar(view.input(id,k));
                if (k in (graph[id].inputs ?? {}) && typeof x !== "boolean") throw new Error("无法确定节点 " + id + " 的" + k + "开关，不能猜测首尾帧。");
                return x === true;
            });
            if (mode.filter(Boolean).length > 1) throw new Error("节点 " + id + " 的首尾帧/图生/文生模式冲突。");
            return [mode[2] ? ["first_frame", "last_frame"] : mode[1] ? ["first_frame"] : []];
        }
        if (type === "MiniMaxH3ImageToVideo") {
            const result: TelaFrame[] = [];
            for (const key of ["first_frame","last_frame"] as const) {
                const bind = view.input(id, key);
                if (view.link(bind)) result.push(key);
                else if (bind != null && bind !== "") throw new Error("节点 " + id + " 的 " + key + " 不是可识别的图像连线。");
            }
            return [result];
        }
        return [[]];
    });
    if (modes.some(slots => slots.join() !== modes[0].join())) throw new Error("输出包含不同的首尾帧模式，无法合并为一个 Tela 预设。");
    return modes[0] ?? [];
}

// Read only the sampler/sigma pins actually consumed by a single render stage.
// A same-named scheduler is not necessarily the same sequence of sigmas.
export function telaSampling(graph: TelaGraph, view: Inspection, native: Set<string>, warnings: string[]) {
    const {input, scalar, active} = view;
    const val = (id:string, k:string) => scalar(input(id,k));
    const pin = (value:unknown) => {
        const seen = new Set<string>();
        let at = view.link(value);
        while (at && at[1] === 0 && !seen.has(at[0])) {
            const [id] = at;
            seen.add(id);
            const k = view.switchKey(id);
            if (typeof k !== "string") return id;
            at = view.link(input(id,k));
        }
    };
    const stages = [...active.keys()].filter(id => native.has(graph[id].class_type ?? "") || ["KSampler","KSamplerAdvanced","SamplerCustom","SamplerCustomAdvanced","SelfLiftH3Sampler"].includes(graph[id].class_type ?? ""));
    if (!stages.length) return {};
    if (stages.length !== 1) { warnings.push("输出含多个采样阶段，未迁移采样器或 Sigma 序列；请核对 Tela 采样设置。"); return {}; }
    const id = stages[0], type = graph[id].class_type!;
    let solver: unknown, sigmas: unknown, namedSchedule: unknown, cfg: unknown, manual = false;
    if (native.has(type)) {
        const multi = ["启用H3潜空间放大二采","启用高清二采","启用双采样","全局修复"].some(k => Object.hasOwn(graph[id].inputs ?? {},k) && val(id,k) !== false);
        if (multi) { warnings.push("原生 H3 含多阶段或动态采样，未迁移采样器或 Sigma 序列。"); return {}; }
        cfg = val(id,"cfg") ?? val(id,"CFG");
        solver = val(id,"采样器");
        namedSchedule = val(id,"调度器");
        if (val(id,"V81一采使用手动Sigma") === true) { manual = true; sigmas = val(id,"H3完整Sigma序列"); }
        else if (val(id,"西格玛模式") === "手动序列") { manual = true; sigmas = val(id,"手动西格玛"); }
    } else if (type === "KSampler") {
        cfg = val(id,"cfg");
        solver = val(id, "sampler_name"); namedSchedule = val(id, "scheduler");
    } else if (type === "SamplerCustom" || type === "SamplerCustomAdvanced") {
        const guider = pin(input(id,"guider"));
        if (type === "SamplerCustom") cfg = val(id,"cfg");
        else if (guider && graph[guider].class_type === "CFGGuider") cfg = val(guider,"cfg");
        const sid = pin(input(id,"sampler")), gid = pin(input(id,"sigmas"));
        if (sid && graph[sid].class_type === "KSamplerSelect") solver = val(sid,"sampler_name");
        if (gid && graph[gid].class_type === "ManualSigmas") { manual = true; sigmas = val(gid,"sigmas"); }
        else if (gid && graph[gid].class_type === "BasicScheduler") namedSchedule = val(gid,"scheduler");
        else if (input(id,"sigmas") !== undefined) warnings.push("节点 " + id + " 的 Sigma 来源无法等价迁移，使用 Tela 的调度。");
    } else { warnings.push("节点 " + id + " 使用 " + type + " 的特殊采样流程，未迁移采样器或 Sigma 序列。"); return {}; }
    // Only display plain option names; dynamic/custom text may contain user data.
    const label = (x: unknown) => typeof x === "string" && /^[a-z0-9_+-]{1,48}$/i.test(x) ? "「" + x + "」" : "";
    const sampler = TELA_SAMPLERS.find(name => name === solver);
    if (!sampler && (solver !== undefined || Object.hasOwn(graph[id].inputs ?? {},"sampler") || Object.hasOwn(graph[id].inputs ?? {},"采样器"))) {
        warnings.push("节点 " + id + " 的采样器" + label(solver) + "不在已核实的 Tela 对应表中，使用 Tela 的采样器。");
    }
    const knots = manual ? normalizeTelaKnots(sigmas) : undefined;
    if (manual && !knots) warnings.push("节点 " + id + " 的手动 Sigma 序列未能静态验证（须从 1 严格递减到 0），未迁移。");
    if (!manual && namedSchedule !== undefined) warnings.push("节点 " + id + " 的 ComfyUI 调度器" + label(namedSchedule) + "没有经验证的等价 Sigma 序列，将由 Tela 按步数调度。");
    return {sampler, knots, cfg};
}
