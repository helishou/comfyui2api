import { useCallback, useEffect, useMemo, useState } from "react";
import type { TableProps } from "antd";

import { ResizableHeader } from "../components/ResizableHeader";

type AnyColumns = NonNullable<TableProps<any>["columns"]>;
type WidthMap = Record<string, Record<string, number>>;

const STORAGE_KEY = "comfyui2api.ui.tableWidths";
const RESET_EVENT = "comfyui2api:reset-table-widths";
const DEFAULT_WIDTH = 120;

function readAll(): WidthMap {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        return raw ? (JSON.parse(raw) as WidthMap) : {};
    } catch {
        return {};
    }
}

function writeAll(value: WidthMap) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
    } catch {
        // 隐私模式下写不进去也不影响本次会话
    }
}

export function resetAllTableWidths() {
    writeAll({});
    window.dispatchEvent(new Event(RESET_EVENT));
}

/** 列宽记忆：antd 6 没有内置列宽拖拽，用 header.cell 插槽 + localStorage 实现。 */
export function useTablePreferences<T>(tableKey: string, columns: AnyColumns) {
    const [all, setAll] = useState<WidthMap>(readAll);

    useEffect(() => {
        const reset = () => setAll({});
        window.addEventListener(RESET_EVENT, reset);
        return () => window.removeEventListener(RESET_EVENT, reset);
    }, []);

    const update = useCallback(
        (columnIndex: number, width: number) => {
            setAll((current) => {
                const next = { ...current, [tableKey]: { ...(current[tableKey] ?? {}), [String(columnIndex)]: width } };
                writeAll(next);
                return next;
            });
        },
        [tableKey],
    );

    const widths = all[tableKey] ?? {};
    const merged = useMemo(() => {
        const list = (columns ?? []) as Array<Record<string, any>>;
        return list.map((column, index) => {
            const width = widths[String(index)] ?? (typeof column.width === "number" ? column.width : DEFAULT_WIDTH);
            return { ...column, width } as any;
        }) as AnyColumns;
    }, [columns, widths]);

    const totalWidth = useMemo(() => {
        const list = merged as Array<Record<string, any>>;
        return list.reduce((sum, column) => sum + (typeof column.width === "number" ? column.width : DEFAULT_WIDTH), 0);
    }, [merged]);

    const components = useMemo(() => ({ header: { cell: ResizableHeader } }), []);

    return { columns: merged, components, totalWidth, update };
}
