import type { MouseEvent as ReactMouseEvent } from "react";
import { Table } from "antd";
import type { TableProps } from "antd";

import { useTablePreferences } from "../hooks/use-table-preferences";

type PrefTableProps<T> = TableProps<T> & { tableKey: string };

/** 带列宽记忆的 Table：拖拽表头把手，列宽写进 localStorage，刷新后保留。 */
export function PrefTable<T extends Record<string, any>>({ tableKey, columns, scroll, ...props }: PrefTableProps<T>) {
    const { columns: merged, components, totalWidth, update } = useTablePreferences<T>(tableKey, columns as any);

    const startResize = (event: ReactMouseEvent<HTMLDivElement>) => {
        const target = event.target as HTMLElement;
        if (!target.classList.contains("col-resizer")) return;
        const th = target.closest("th");
        if (!th || th.cellIndex < 0) return;
        const index = th.cellIndex;
        event.preventDefault();
        event.stopPropagation();
        const label = th.innerText.trim();
        const list = merged as Array<Record<string, any>>;
        let colIndex = list.findIndex((column) => typeof column.title === "string" && column.title === label);
        if (colIndex < 0) colIndex = index - (props.rowSelection ? 1 : 0) - (props.expandable ? 1 : 0);
        if (colIndex < 0) return;
        const startX = event.clientX;
        const startWidth = th.getBoundingClientRect().width;
        const move = (native: MouseEvent) => update(colIndex, Math.max(60, Math.round(startWidth + native.clientX - startX)));
        const stop = () => {
            document.removeEventListener("mousemove", move);
            document.removeEventListener("mouseup", stop);
        };
        document.addEventListener("mousemove", move);
        document.addEventListener("mouseup", stop);
    };

    return (
        <div className="pref-table" onMouseDownCapture={startResize}>
            <Table<T>
                {...props}
                columns={merged as any}
                components={components as any}
                tableLayout="fixed"
                scroll={{ ...(scroll ?? {}), x: totalWidth }}
            />
        </div>
    );
}
