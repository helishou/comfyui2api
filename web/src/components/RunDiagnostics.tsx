import { useId, useMemo, useState } from "react";
import { Button, Empty, Input } from "antd";
import { Braces } from "lucide-react";
import { formatDuration } from "../lib/format-duration";
import { formatLocalTime } from "../lib/local-time";
import { diagnosticJson, type RunEvent } from "../lib/run-diagnostics";
import { groupTimeline, timelineRows, matchEvents, type EventFilter, type EventView } from "../lib/run-event-view";
import "./run-event-timeline.css";

/** A closed native <details> still renders its children. Defer formatting potentially large payloads. */
export function DiagnosticDisclosure({ title, value }: { title: string; value: unknown }) {
    const [open, setOpen] = useState(false);
    return <details className="run-disclosure" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{title}</summary>
        {open && <pre className="engine-json run-raw">{diagnosticJson(value)}</pre>}
    </details>;
}

const EVENT_PAGE_SIZE = 24;
const filters: [EventFilter, string][] = [["all", "全部"], ["error", "错误"], ["warning", "提醒"]];

export function ExecutionTimeline({ events }: { events: RunEvent[] }) {
    const [filter, setFilter] = useState<EventFilter>("all");
    const [query, setQuery] = useState("");
    const [limit, setLimit] = useState(EVENT_PAGE_SIZE);
    const rows = useMemo(() => timelineRows(events), [events]);
    const { matches, counts } = useMemo(() => matchEvents(rows, query), [rows, query]);
    const filtered = useMemo(() => filter === "all" ? matches : matches.filter(row => row.level === filter), [matches, filter]);
    // Page by visible groups, so long runs of ordinary nodes don't hide a preceding failure.
    const groups = useMemo(() => groupTimeline(filtered), [filtered]);
    const visible = groups.slice(-limit), earlier = groups.length - visible.length;
    const shown = visible.reduce((n, g) => n + g.rows.length, 0);
    if (!events.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这次执行没有记录事件" />;
    return <div className="run-timeline">
        <div className="event-toolbar">
            <div role="group" aria-label="按事件级别筛选" className="event-filters">
                {filters.map(([key, label]) => <Button key={key} size="small" aria-pressed={filter === key}
                    type={filter === key ? "primary" : "default"} onClick={() => { setFilter(key); setLimit(EVENT_PAGE_SIZE); }}>
                    {label} {counts[key]}</Button>)}
            </div>
            <Input aria-label="搜索执行事件" placeholder="搜索事件、节点或错误原因" allowClear maxLength={200} value={query}
                onChange={e => { setQuery(e.target.value); setLimit(EVENT_PAGE_SIZE); }} />
        </div>
        <div className="event-match-summary" role="status">{earlier ? `显示最近 ${shown} 条，共 ${filtered.length} 条` : `共 ${filtered.length} 条`}</div>
        {!filtered.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的事件">
            <Button size="small" onClick={() => { setFilter("all"); setQuery(""); setLimit(EVENT_PAGE_SIZE); }}>清除筛选</Button>
        </Empty>}
        {earlier > 0 && <Button size="small" onClick={() => setLimit(n => n + EVENT_PAGE_SIZE)}>显示更早事件（还有 {filtered.length - shown} 条）</Button>}
        {visible.length > 0 && <ol aria-label="执行时间线">{visible.map(g => {
            const row = g.rows[0], key = row.event.taskId + ":" + row.event.id;
            return g.steps ? <NodeEventGroup key={key} rows={g.rows} /> : <EventRecord key={key} row={row} />;
        })}</ol>}
    </div>;
}

/** Keep raw details local to the row and out of its normal reading order until opened. */
function EventRecord({ row }: { row: EventView }) {
    const [open, setOpen] = useState(false);
    const id = useId();
    const hasData = Boolean(row.event.payload && Object.keys(row.event.payload).length);
    const title = (open ? "收起" : "查看") + "事件数据：" + row.label;
    return <li className="event-record" data-level={row.level}>
        <EventTime value={row.event.createdAt} />
        <div className="event-summary">
            <strong>{row.label}</strong>
            {row.level !== "info" && <span className="event-level">{row.level === "error" ? "错误" : "提醒"}</span>}
            {row.facts.length > 0 && <span className="event-facts">{row.facts.join(" · ")}</span>}
        </div>
        {hasData && <button type="button" className="event-data-button" title={title} aria-label={title}
            aria-expanded={open} aria-controls={id} onClick={() => setOpen(v => !v)}>
            <Braces size={16} aria-hidden="true" />
        </button>}
        {row.reason && <p className="event-reason">{row.reason}</p>}
        {hasData && <div id={id} hidden={!open} className="event-raw-panel">
            {open && <pre className="engine-json run-raw">{diagnosticJson(row.event.payload)}</pre>}
        </div>}
    </li>;
}
function EventTime({ value }: { value: string }) {
    const stamp = formatLocalTime(value);
    return <time dateTime={value} title={stamp} aria-label={stamp}>
        {stamp.length === 19 ? <><span className="event-date">{stamp.slice(0, 11)}</span>{stamp.slice(11)}</> : stamp}
    </time>;
}

function StepRecord({ row, showTime = true }: { row: EventView; showTime?: boolean }) {
    const [open, setOpen] = useState(false);
    const s = row.step!;
    return <details className="event-step" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary aria-label={`节点 ${s.name || s.node}，查看事件数据`}>
            <span className="step-name">{s.index != null && <small>第 {s.index} 步 · </small>}{s.name || s.node}</span>
            {s.name && s.name !== s.node && <small>{s.node}</small>}{s.amount && <b>{s.amount}</b>}
            {showTime && <EventTime value={row.event.createdAt} />}
            {s.duration != null && <b>{s.duration === 0 ? "0 ms" : formatDuration(s.duration)}</b>}
        </summary>
        {open && <pre className="engine-json run-raw">{diagnosticJson(row.event.payload)}</pre>}
    </details>;
}

function NodeEventGroup({ rows }: { rows: EventView[] }) {
    const [open, setOpen] = useState(false);
    const [limit, setLimit] = useState(24);
    const slowest = rows.reduce<EventView | undefined>((prev, next) =>
        (next.step?.duration ?? 0) > (prev?.step?.duration ?? 0) ? next : prev, undefined);
    const slow = slowest?.step;
    return <li className="event-step-group" data-level="info">
        <EventTime value={rows[0].event.createdAt} />
        {rows.length === 1 ? <StepRecord row={rows[0]} showTime={false} /> :
            <details className="event-step-list" onToggle={e => setOpen(e.currentTarget.open)}>
                <summary><strong>{rows.every(r => r.step?.sample) ? "采样进度" : "执行节点"}</strong><span>{rows.length} 条记录</span>
                    {slow && <span className="event-slowest">最慢：{slow.name || slow.node} · {formatDuration(slow.duration)}</span>}
                </summary>
                {open && <div className="event-steps">{rows.length > limit && <Button size="small" onClick={() => setLimit(k => k + 24)}>更早步骤（还有 {rows.length - limit} 条）</Button>}
                    {rows.slice(-limit).map(row => <StepRecord key={row.event.id} row={row} />)}</div>}
            </details>}
    </li>;
}
