/**
 * 统计类表格的列头排序：antd 的 sorter 走受控模式（sorter: true + sortOrder），
 * 数据本身就在前端（一次请求拿全量聚合行），所以排序在本地做，不再让后端多一种口径。
 *
 * 两条约定：
 * - 空值（null / undefined / 空串）一律沉底，不随升降序翻转：没有有效时长的行不该因为
 *   点了「平均时长」就跑到最前面，被当成长度为零的「最快工作流」。
 * - 字符串按本地化比较，时间戳用同一 ISO 格式，直接比较字符串即可，不必解析成 Date。
 */

export type SortDirection = "ascend" | "descend";
export type SortState = { key: string; order: SortDirection } | null;

type SorterLike = {
    columnKey?: unknown;
    field?: unknown;
    order?: SortDirection | null;
} | null | undefined;

/** 把 Table onChange 拿到的 sorter 归一成 SortState；取消排序时回到默认口径。 */
export function sortStateFrom(sorter: unknown, fallback: SortState): SortState {
    const first = (Array.isArray(sorter) ? sorter[0] : sorter) as SorterLike;
    const rawKey = first?.columnKey ?? first?.field;
    if (!first?.order || rawKey === undefined || rawKey === null) return fallback;
    const key = Array.isArray(rawKey) ? String(rawKey[0]) : String(rawKey);
    return { key, order: first.order };
}

export function sortRows<T>(rows: T[], sort: SortState, valueOf: (row: T, key: string) => unknown): T[] {
    if (!sort) return rows;
    const dir = sort.order === "descend" ? -1 : 1;
    return [...rows].sort((a, b) => {
        const av = valueOf(a, sort.key);
        const bv = valueOf(b, sort.key);
        const aEmpty = av === null || av === undefined || av === "";
        const bEmpty = bv === null || bv === undefined || bv === "";
        if (aEmpty || bEmpty) {
            if (aEmpty && bEmpty) return 0;
            return aEmpty ? 1 : -1;
        }
        if (typeof av === "string" || typeof bv === "string") {
            return String(av).localeCompare(String(bv), "zh-Hans-CN") * dir;
        }
        return (Number(av) - Number(bv)) * dir;
    });
}

/** 列头排序的公共属性：受控 sortOrder + 只让 antd 出箭头，真正的排序由 sortRows 做。 */
export function sortableColumn(sortKey: string, sort: SortState) {
    return {
        key: sortKey,
        sorter: true,
        sortDirections: ["descend", "ascend"] as SortDirection[],
        sortOrder: sort?.key === sortKey ? sort.order : null,
    };
}
