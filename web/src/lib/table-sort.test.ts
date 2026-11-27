import test from "node:test";
import assert from "node:assert/strict";

import { sortRows, sortStateFrom, type SortState } from "./table-sort";

type Row = { name: string; count: number | null; at: string };

const valueOf = (row: Row, key: string) => (row as unknown as Record<string, unknown>)[key];

const rows: Row[] = [
    { name: "b", count: null, at: "2026-01-02T00:00:00Z" },
    { name: "a", count: 2, at: "2026-01-03T00:00:00Z" },
    { name: "c", count: 10, at: "2026-01-01T00:00:00Z" },
];

test("空值无论升降序都沉底，且不修改原数组", () => {
    const asc = sortRows(rows, { key: "count", order: "ascend" }, valueOf);
    assert.deepEqual(asc.map((row) => row.name), ["a", "c", "b"]);
    const desc = sortRows(rows, { key: "count", order: "descend" }, valueOf);
    assert.deepEqual(desc.map((row) => row.name), ["c", "a", "b"]);
    assert.deepEqual(rows.map((row) => row.name), ["b", "a", "c"]);
});

test("ISO 时间字符串按字典序排序，结果与时间先后一致", () => {
    const sorted = sortRows(rows, { key: "at", order: "descend" }, valueOf);
    assert.deepEqual(sorted.map((row) => row.at), [
        "2026-01-03T00:00:00Z",
        "2026-01-02T00:00:00Z",
        "2026-01-01T00:00:00Z",
    ]);
});

test("sort 为 null 时原样返回，不重排", () => {
    assert.equal(sortRows(rows, null, valueOf), rows);
});

test("sortStateFrom 取 columnKey / field，取消排序回落默认口径", () => {
    const fallback: SortState = { key: "at", order: "descend" };
    assert.deepEqual(sortStateFrom({ columnKey: "count", order: "ascend" }, fallback), { key: "count", order: "ascend" });
    assert.deepEqual(sortStateFrom([{ columnKey: undefined, field: "name", order: "descend" }], fallback), { key: "name", order: "descend" });
    assert.deepEqual(sortStateFrom({ columnKey: "count", order: null }, fallback), fallback);
    assert.deepEqual(sortStateFrom(undefined, fallback), fallback);
});
