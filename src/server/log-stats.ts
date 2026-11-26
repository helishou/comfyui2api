import type { GenerationLog, WorkflowField } from "../contracts.js";
import { resolveRoleBindings, type StandardRole } from "../workflows/standard-fields.js";

/**
 * 生成日志的统计层：按工作流聚合时长 + 把日志里的工作流字段按「标准角色」归一化，
 * 让 OpenAI 标准参数（seed / size / steps / seconds / …）能作为筛选条件。
 *
 * 设计要点：
 * - 不新增表、不写回历史数据：老日志的 params_json 里只有「字段 id → 值」，靠工作流
 *   fields_json 上的 role 绑定（没有就启发式识别）现算，历史日志立刻可筛。
 * - 标准参数值统一用字符串比较：前端拿到的可选项就是日志里真实出现的值，避免
 *   seed 数字 / size 字符串 / 下拉选项这三类值在筛选口径上漂移。
 */

/** 统计扫描上限：再大的历史库也不该一次把全表拉进内存；默认 2 万条。 */
export const DEFAULT_STATS_MAX_SCAN = 20_000;
export const MIN_STATS_MAX_SCAN = 100;
export const MAX_STATS_MAX_SCAN = 100_000;

export function resolveStatsMaxScan(raw: unknown): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_STATS_MAX_SCAN;
    return Math.max(MIN_STATS_MAX_SCAN, Math.min(MAX_STATS_MAX_SCAN, Math.round(value)));
}

/** runtime_settings（设置页可改、立即生效）> env > 默认，与 /health、设置页共用同一入口。 */
export function effectiveStatsMaxScan(settings?: { get(key: string): unknown }): number {
    const stored = settings?.get("stats.maxScanLogs");
    return resolveStatsMaxScan(stored !== undefined && stored !== null && stored !== ""
        ? stored
        : process.env.COMFYUI2API_STATS_MAX_SCAN);
}

/** 可筛选的标准参数键 → 中文名（同时作为前端下拉的单一来源，经 API 下发）。 */
export const PARAM_LABELS: Record<string, string> = {
    seed: "随机种子",
    size: "尺寸",
    steps: "步数",
    cfg: "CFG",
    guidance: "引导强度",
    fps: "帧率",
    frames: "帧数",
    seconds: "时长（秒）",
    speed: "语速",
    quality: "质量",
    style: "风格",
    language: "语言",
    voice: "音色",
};

/** 角色 → 标准参数键。size 由 width/height/size_option/aspect_ratio 共同决定，单独处理。 */
const SCALAR_ROLES: Array<[StandardRole, string]> = [
    ["seed", "seed"],
    ["steps", "steps"],
    ["cfg", "cfg"],
    ["guidance", "guidance"],
    ["fps", "fps"],
    ["frames", "frames"],
    ["duration", "seconds"],
    ["speed", "speed"],
    ["quality", "quality"],
    ["style", "style"],
    ["language", "language"],
    ["voice", "voice"],
];

/** 字段名兜底：历史日志的 params.fields 里常同时有 f_xxx 和 seed/width/height 这类键。 */
const FIELD_KEY_ALIASES: Record<string, string[]> = {
    seed: ["seed"],
    steps: ["steps", "num_inference_steps"],
    cfg: ["cfg", "cfg_scale"],
    guidance: ["guidance", "guidance_scale"],
    fps: ["fps"],
    frames: ["frames"],
    seconds: ["seconds", "duration"],
    speed: ["speed"],
    quality: ["quality"],
    style: ["style"],
    language: ["language"],
    voice: ["voice"],
};

function scalarValue(value: unknown): string | undefined {
    if (typeof value === "string") return value.trim() || undefined;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "boolean") return value ? "true" : "false";
    return undefined;
}

/**
 * 把一条日志归一化成「标准参数键 → 值」。
 * 先按角色的 fieldId 从 params.fields 取值，取不到再退回 params 顶层的同名键（兼容
 * 早期/第三方写入的日志）。
 */
export function standardParamsOfLog(log: GenerationLog, fields: WorkflowField[]): Record<string, string> {
    const bindings = resolveRoleBindings(fields);
    const fromFields = (log.params?.fields && typeof log.params.fields === "object")
        ? log.params.fields as Record<string, unknown>
        : {};
    const top = (log.params && typeof log.params === "object") ? log.params : {};
    const out: Record<string, string> = {};

    const readRole = (role: StandardRole): string | undefined => {
        const fieldId = bindings[role]?.fieldId;
        return scalarValue(fieldId ? fromFields[fieldId] : undefined);
    };
    const readKey = (key: string) => scalarValue(top[key]);
    const readFieldKey = (keys: string[]) => {
        for (const key of keys) {
            const value = scalarValue(fromFields[key]);
            if (value !== undefined) return value;
        }
        return undefined;
    };

    for (const [role, key] of SCALAR_ROLES) {
        const value = readRole(role)
            ?? readFieldKey(FIELD_KEY_ALIASES[key] ?? [key])
            ?? readKey(key);
        if (value !== undefined) out[key] = value;
    }

    // 尺寸：优先真实宽高拼成 WxH，其次分辨率下拉 / 比例下拉的原值。
    const width = readRole("width") ?? readFieldKey(["width"]);
    const height = readRole("height") ?? readFieldKey(["height"]);
    const size = width && height
        ? `${width}x${height}`
        : readRole("size_option") ?? readFieldKey(["size_option", "resolution", "size"])
            ?? readRole("aspect_ratio") ?? readFieldKey(["aspect_ratio"]) ?? readKey("size");
    if (size) out.size = size;

    return out;
}

export type StatFilter = {
    from?: string;
    to?: string;
    status?: string;
    model?: string;
    platform?: string;
    q?: string;
    standard?: Record<string, string>;
    sort?: "avg" | "count" | "recent";
};

export type PreparedLog = { log: GenerationLog; standard: Record<string, string> };

/** 公共前置过滤：时段 / 状态 / 模型 / 平台 / 关键词。标准参数筛选留给聚合阶段。 */
export function prepareStatLogs(
    logs: GenerationLog[],
    resolveFields: (workflow: string) => WorkflowField[],
    filter: StatFilter,
): PreparedLog[] {
    const cache = new Map<string, WorkflowField[]>();
    const out: PreparedLog[] = [];
    for (const log of logs) {
        if (filter.from && log.createdAt < filter.from) continue;
        if (filter.to && log.createdAt > filter.to) continue;
        if (filter.status && log.status !== filter.status) continue;
        if (filter.model && log.model !== filter.model) continue;
        if (filter.platform && log.platform !== filter.platform) continue;
        if (filter.q) {
            const hay = `${log.prompt ?? ""} ${log.workflow ?? ""} ${log.model ?? ""} ${log.error ?? ""}`.toLowerCase();
            if (!hay.includes(filter.q.toLowerCase())) continue;
        }
        const workflow = log.workflow || "";
        let fields = cache.get(workflow);
        if (!fields) {
            fields = resolveFields(workflow);
            cache.set(workflow, fields);
        }
        out.push({ log, standard: standardParamsOfLog(log, fields) });
    }
    return out;
}

export function matchesStandard(standard: Record<string, string>, wanted?: Record<string, string>): boolean {
    if (!wanted) return true;
    return Object.entries(wanted).every(([key, value]) => standard[key] === value);
}

export type WorkflowStat = {
    workflow: string;
    total: number;
    succeeded: number;
    failed: number;
    other: number;
    successRate: number | null;
    avgMs: number | null;
    minMs: number | null;
    maxMs: number | null;
    timedCount: number;
    lastAt: string;
    lastStatus: string;
};

/** 先按筛选条件过滤，再按工作流分组算次数、成功率与时长分布。 */
export function buildWorkflowStats(logs: PreparedLog[], filter: StatFilter): WorkflowStat[] {
    const groups = new Map<string, WorkflowStat>();
    for (const { log, standard } of logs) {
        if (!matchesStandard(standard, filter.standard)) continue;
        const workflow = log.workflow || log.model || "(未命名)";
        const group = groups.get(workflow) ?? {
            workflow, total: 0, succeeded: 0, failed: 0, other: 0, successRate: null,
            avgMs: null, minMs: null, maxMs: null, timedCount: 0, lastAt: log.createdAt, lastStatus: log.status,
        };
        group.total += 1;
        if (log.status === "success") group.succeeded += 1;
        else if (log.status === "failed") group.failed += 1;
        else group.other += 1;
        // 只有跑成功的日志才计入时长：失败/取消的 duration 是半途累计，拉低平均值没有意义。
        if (log.status === "success" && Number(log.durationMs) > 0) {
            const ms = Number(log.durationMs);
            group.timedCount += 1;
            group.avgMs = (group.avgMs ?? 0) + ms;
            group.minMs = group.minMs === null ? ms : Math.min(group.minMs, ms);
            group.maxMs = group.maxMs === null ? ms : Math.max(group.maxMs, ms);
        }
        if (log.createdAt > group.lastAt) {
            group.lastAt = log.createdAt;
            group.lastStatus = log.status;
        }
        groups.set(workflow, group);
    }

    const rows = [...groups.values()].map((group) => {
        const sum = group.avgMs ?? 0;
        return {
            ...group,
            successRate: group.total ? Math.round((group.succeeded / group.total) * 1000) / 10 : null,
            avgMs: group.timedCount ? Math.round(sum / group.timedCount) : null,
        };
    });

    const sort = filter.sort ?? "avg";
    rows.sort((a, b) => {
        if (sort === "count") return b.total - a.total || (a.lastAt < b.lastAt ? 1 : -1);
        if (sort === "recent") return a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0;
        // 慢的排前面；没有有效时长的沉底。
        const av = a.avgMs ?? -1;
        const bv = b.avgMs ?? -1;
        return bv - av || b.total - a.total;
    });
    return rows;
}

export type ParamOption = { key: string; label: string; values: Array<{ value: string; count: number }> };

/**
 * 统计页的可筛选项：基于「时段/状态等基础过滤后的全部日志」统计，不受当前标准参数
 * 筛选影响——否则选了 seed=123 之后下拉里就只剩 123，没法换值。
 */
export function buildParamOptions(logs: PreparedLog[]): ParamOption[] {
    const counters = new Map<string, Map<string, number>>();
    for (const { standard } of logs) {
        for (const [key, value] of Object.entries(standard)) {
            if (!(key in PARAM_LABELS)) continue;
            const values = counters.get(key) ?? new Map<string, number>();
            values.set(value, (values.get(value) ?? 0) + 1);
            counters.set(key, values);
        }
    }
    return [...counters.entries()]
        .map(([key, values]) => ({
            key,
            label: PARAM_LABELS[key] ?? key,
            values: [...values.entries()]
                .map(([value, count]) => ({ value, count }))
                .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)),
        }))
        .sort((a, b) => {
            const total = (items: ParamOption) => items.values.reduce((sum, item) => sum + item.count, 0);
            return total(b) - total(a) || a.key.localeCompare(b.key);
        });
}

export function buildOverall(rows: WorkflowStat[]) {
    const total = rows.reduce((sum, row) => sum + row.total, 0);
    const succeeded = rows.reduce((sum, row) => sum + row.succeeded, 0);
    const timed = rows.filter((row) => row.timedCount > 0);
    const weighted = timed.reduce((sum, row) => sum + (row.avgMs ?? 0) * row.timedCount, 0);
    const count = timed.reduce((sum, row) => sum + row.timedCount, 0);
    return {
        workflows: rows.length,
        total,
        succeeded,
        successRate: total ? Math.round((succeeded / total) * 1000) / 10 : null,
        avgMs: count ? Math.round(weighted / count) : null,
    };
}


/* ── 选路统计（全能模型的索引质量） ──────────────────────────────────────────
 * 数据早就写在生成日志的 params.omni.match 里：literal / soft / rule / default。
 * 之前没有任何聚合，所以「改完索引到底有没有变好」只能靠逐条翻日志。
 */

export type RoutingMode = "literal" | "soft" | "rule" | "default" | "none";

export const ROUTING_LABELS: Record<RoutingMode, string> = {
    literal: "字面命中",
    soft: "弱命中",
    rule: "规则判定",
    default: "场景默认",
    none: "无路由信息",
};

/** 只有前四种是「全能模型真的做了选路」；none 是工作流直调或老日志，不该算进命中率。 */
function routingModeOf(log: GenerationLog): RoutingMode {
    const omni = (log.params as Record<string, unknown> | undefined)?.omni as Record<string, unknown> | undefined;
    const raw = typeof omni?.match === "string" ? omni.match : "";
    if (raw === "literal" || raw === "soft" || raw === "rule" || raw === "default") return raw;
    // match 字段是后加的，之前的历史日志只有 reason 文案；按文案回推，免得看板一开始就是空的。
    // 顺序要紧：老文案「按规则使用场景默认工作流」里也含「规则」二字，先判回退再判规则，
    // 否则 44 条回落记录会被算成「规则判定」，看板直接把索引质量报反。
    if (omni) {
        const reason = String(omni.reason ?? "");
        if (reason.includes("场景默认") || reason.includes("未命中") || reason.includes("没有提示词")) return "default";
        if (reason.includes("路由规则") || reason.includes("规则判定")) return "rule";
        if (reason.includes("弱命中")) return "soft";
        if (reason.includes("字面命中")) return "literal";
    }
    return "none";
}

export type RoutingStat = {
    mode: RoutingMode;
    label: string;
    total: number;
    succeeded: number;
    /** 该方式在「有路由信息」的日志里占多少 */
    share: number;
    avgMs: number | null;
};

export type RoutingDayRow = { day: string; total: number; literal: number; soft: number; rule: number; fallback: number; fallbackRate: number | null };

export type RoutingModelRow = {
    model: string;
    total: number;
    fallback: number;
    fallbackRate: number | null;
    avgMs: number | null;
};

export type RoutingStats = {
    /** 有路由信息的日志条数（分母） */
    routed: number;
    /** 完全按场景默认落地的比例：越低说明索引越有效 */
    fallbackRate: number | null;
    modes: RoutingStat[];
    byDay: RoutingDayRow[];
    byModel: RoutingModelRow[];
};

function avgOf(logs: GenerationLog[]): number | null {
    const timed = logs.filter((log) => log.status === "success" && Number(log.durationMs) > 0);
    if (!timed.length) return null;
    return Math.round(timed.reduce((sum, log) => sum + Number(log.durationMs), 0) / timed.length);
}

export function buildRoutingStats(prepared: PreparedLog[]): RoutingStats {
    const hasRouting = prepared.filter(({ log }) => routingModeOf(log) !== "none");
    const routed = hasRouting.length;
    const modeOrder: RoutingMode[] = ["literal", "soft", "rule", "default"];
    const modes: RoutingStat[] = modeOrder.map((mode) => {
        const logs = hasRouting.filter(({ log }) => routingModeOf(log) === mode).map(({ log }) => log);
        const succeeded = logs.filter((log) => log.status === "success").length;
        return {
            mode,
            label: ROUTING_LABELS[mode],
            total: logs.length,
            succeeded,
            share: routed ? Math.round((logs.length / routed) * 1000) / 10 : 0,
            avgMs: avgOf(logs),
        };
    });

    const dayMap = new Map<string, { total: number; literal: number; soft: number; rule: number; fallback: number }>();
    for (const { log } of hasRouting) {
        const day = (log.createdAt || "").slice(0, 10);
        const row = dayMap.get(day) ?? { total: 0, literal: 0, soft: 0, rule: 0, fallback: 0 };
        const mode = routingModeOf(log);
        row.total += 1;
        if (mode === "default") row.fallback += 1;
        else if (mode === "literal") row.literal += 1;
        else if (mode === "soft") row.soft += 1;
        else if (mode === "rule") row.rule += 1;
        dayMap.set(day, row);
    }
    const byDay: RoutingDayRow[] = [...dayMap.entries()]
        .map(([day, row]) => ({
            day,
            total: row.total,
            literal: row.literal,
            soft: row.soft,
            rule: row.rule,
            fallback: row.fallback,
            fallbackRate: row.total ? Math.round((row.fallback / row.total) * 1000) / 10 : null,
        }))
        .sort((a, b) => b.day.localeCompare(a.day));

    const modelMap = new Map<string, GenerationLog[]>();
    for (const { log } of hasRouting) {
        const key = log.model || "(未标模型)";
        const list = modelMap.get(key) ?? [];
        list.push(log);
        modelMap.set(key, list);
    }
    const byModel: RoutingModelRow[] = [...modelMap.entries()]
        .map(([model, logs]) => {
            const fallback = logs.filter((log) => routingModeOf(log) === "default").length;
            return {
                model,
                total: logs.length,
                fallback,
                fallbackRate: logs.length ? Math.round((fallback / logs.length) * 1000) / 10 : null,
                avgMs: avgOf(logs),
            };
        })
        .sort((a, b) => b.total - a.total);

    const fallbackTotal = hasRouting.filter(({ log }) => routingModeOf(log) === "default").length;
    return {
        routed,
        fallbackRate: routed ? Math.round((fallbackTotal / routed) * 1000) / 10 : null,
        modes,
        byDay,
        byModel,
    };
}
