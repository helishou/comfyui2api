import type { ThHTMLAttributes } from "react";

/** antd 6 会丢掉 onHeaderCell，这里只渲染把手，拖拽由 PrefTable 的事件委托接管。 */
export function ResizableHeader({ children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
    return (
        <th {...rest}>
            <span className="cell-title">{children}</span>
            <span className="col-resizer" title="拖动调整列宽（自动记忆）" />
        </th>
    );
}
