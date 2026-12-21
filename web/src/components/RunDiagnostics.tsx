import { useState } from "react";
import { Button, Empty, Typography } from "antd";
import { formatLocalTime } from "../lib/local-time";
import { diagnosticJson, eventLabel, type RunEvent } from "../lib/run-diagnostics";

/** A closed native <details> still renders its children. Defer formatting potentially large payloads. */
export function DiagnosticDisclosure({ title, value }: { title: string; value: unknown }) {
    const [open, setOpen] = useState(false);
    return <details className="run-disclosure" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{title}</summary>
        {open && <pre className="engine-json run-raw">{diagnosticJson(value)}</pre>}
    </details>;
}

const EVENT_PAGE_SIZE = 24;
export function ExecutionTimeline({ events }: { events: RunEvent[] }) {
    const [limit, setLimit] = useState(EVENT_PAGE_SIZE);
    if (!events.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这次执行没有记录事件" />;
    const visible = events.slice(-limit);
    return <div className="run-timeline">
        {events.length > visible.length && <Button size="small" onClick={() => setLimit(n => n + EVENT_PAGE_SIZE)}>显示更早事件（还有 {events.length - visible.length} 条）</Button>}
        <ol aria-label="执行时间线">{visible.map(event => <li key={event.id}>
            <time dateTime={event.createdAt}>{formatLocalTime(event.createdAt)}</time>
            <div><Typography.Text strong>{eventLabel(event)}</Typography.Text>
                {event.payload && Object.keys(event.payload).length > 0 && <DiagnosticDisclosure title="事件数据" value={event.payload} />}
            </div>
        </li>)}</ol>
    </div>;
}
