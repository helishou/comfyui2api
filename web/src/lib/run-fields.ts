import { readFieldOptions } from "../../../src/workflows/field-options";
import type { WorkflowFieldCfg } from "../api";

export type RunInput = string | number | boolean;
export type RunInputs = Record<string, RunInput | undefined>;

export function workflowRunChoices(options: unknown): Array<{ value: string | number; label: string }> {
    const seen = new Set<string>();
    return readFieldOptions(options).flatMap(value => {
        const key = String(value);
        // The executor matches COMBO options by String(value), using the first match.
        if (seen.has(key)) return [];
        seen.add(key);
        return [{ value, label: key === "" ? "（空值）" : key }];
    });
}

export function workflowRunValues(fields: WorkflowFieldCfg[], draft: RunInputs) {
    const entries: Array<[string, RunInput]> = [];
    const missingFields: string[] = [];
    for (const field of fields) {
        const value = draft[field.id];
        const explicit = value !== undefined && (
            field.type === "number" ? typeof value === "number" && Number.isFinite(value) :
            field.type === "boolean" ? typeof value === "boolean" :
            field.type === "dropdown" && value === "" ? workflowRunChoices(field.options).some(choice => choice.value === "") :
            value !== ""
        );
        if (explicit) entries.push([field.id, value]);
        const effective = explicit ? value : isMediaField(field) ? undefined : field.default;
        if (field.required && (effective === undefined || effective === null || effective === "")) {
            missingFields.push(field.id);
        }
    }
    return { values: Object.fromEntries(entries), missingFields };
}

/**
 * 运行页签的字段分组与「拖拽调整参考图顺序」（与画布同一套语义）。
 *
 * 为什么要分组：字段一多，文本框和参考图混在一列里根本分不清哪个是输入哪个是参数。
 * 为什么要能排序：本地链按 media 字段的**相对顺序**注入参考图，顺序错了模型就吃错图。
 * 排序只动媒体字段的位置，文本/参数保持原位——否则改个顺序会把整个表单打乱。
 */

export type FieldLike = { id: string; type: string };

export const MEDIA_TYPES = ["image", "video", "audio"] as const;

export function isMediaField(field: FieldLike): boolean {
    return (MEDIA_TYPES as readonly string[]).includes(field.type);
}

/** 按用途分组；空组不返回。 */
export function groupRunFields<T extends FieldLike>(fields: T[]): Array<{ key: "content" | "media" | "parameters"; label: string; fields: T[] }> {
    const groups: Array<{ key: "content" | "media" | "parameters"; label: string; fields: T[] }> = [
        { key: "content", label: "内容", fields: fields.filter((field) => field.type === "text") },
        { key: "media", label: "媒体", fields: fields.filter(isMediaField) },
        { key: "parameters", label: "参数", fields: fields.filter((field) => field.type !== "text" && !isMediaField(field)) },
    ];
    return groups.filter((group) => group.fields.length > 0);
}

/**
 * 把媒体字段按新顺序重排，非媒体字段留在原位。
 * `orderedMediaIds` 比媒体字段少时，多出来的槽位保留原值，不落空。
 */
export function reorderMediaFields<T extends FieldLike>(fields: T[], orderedMediaIds: string[]): T[] {
    const mediaIds = new Set(fields.filter(isMediaField).map((field) => field.id));
    const byId = new Map(fields.filter((field) => mediaIds.has(field.id)).map((field) => [field.id, field]));
    const queue = orderedMediaIds.map((id) => byId.get(id)).filter((field): field is T => field !== undefined);
    let cursor = 0;
    return fields.map((field) => {
        if (!mediaIds.has(field.id)) return field;
        const next = queue[cursor++];
        return next === undefined ? field : next;
    });
}

/** 拖拽落点：把 from 挪到 to（按媒体字段序列算），返回新的媒体 id 顺序。 */
export function moveMediaId(ids: string[], fromId: string, toId: string): string[] {
    const from = ids.indexOf(fromId);
    const to = ids.indexOf(toId);
    if (from < 0 || to < 0 || from === to) return ids;
    const next = [...ids];
    next.splice(to, 0, next.splice(from, 1)[0]);
    return next;
}
