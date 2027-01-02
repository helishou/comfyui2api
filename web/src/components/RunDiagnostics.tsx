import { useId, useMemo, useState } from "react";
import { Button, Empty, Input } from "antd";
import { Braces } from "lucide-react";
import { formatDuration } from "../lib/format-duration";
import { formatLocalTime } from "../lib/local-time";
import { diagnosticJson, type RunEvent } from "../lib/run-diagnostics";
import { groupTimeline, repeatSummary, timelineRows, matchEvents, type EventFilter, type EventView } from "../lib/run-event-view";
import { executionTimeAxis, executionGroupPoints, type ExecutionTimeSource } from "../lib/run-event-waterfall";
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

export function ExecutionTimeline({ events, clock }: { events: RunEvent[]; clock: ExecutionTimeSource }) {
    const [filter, setFilter] = useState<EventFilter>("all");
    const [query, setQuery] = useState("");
    const [showTiming, setShowTiming] = useState(false);
    const [newestFirst,setNewestFirst]=useState(true);
    const [limit, setLimit] = useState(EVENT_PAGE_SIZE);
    const rows = useMemo(() => timelineRows(events), [events]);
    const { matches, counts } = useMemo(() => matchEvents(rows, query), [rows, query]);
    const filtered = useMemo(() => filter === "all" ? matches : matches.filter(row => row.level === filter), [matches, filter]);
    // Page by visible groups, so long runs of ordinary nodes don't hide a preceding failure.
    const groups = useMemo(() => groupTimeline(filtered), [filtered]);
    const window= newestFirst ? groups.slice(-limit) : groups.slice(0,limit);
    const visible = newestFirst ? [...window].reverse() : window, earlier = groups.length - visible.length;
    const shown = visible.reduce((n, g) => n + g.rows.length, 0);
    // The axis comes from the complete history, never the filtered or paged rows.
    const timeline = useMemo(() => executionTimeAxis(rows.map(row => row.event), clock),
        [rows, clock.createdAt, clock.updatedAt, clock.status, clock.now]);
    const issues = rows.filter(row=>row.level!=="info");
    const latestIssue=issues.at(-1);
    const recent=rows.at(-1);
    return <div className="run-timeline">
        <div className="event-overview">
            <div><small>最近事件</small><strong>{recent?.label??"无记录"}</strong>{recent&&<span>{formatLocalTime(recent.event.createdAt)}</span>}</div>
            <div><small>累计耗时</small><strong>{timeline?.elapsedMs===undefined?"—":timeLabel(timeline.elapsedMs)}</strong><span>含等待与执行</span></div>
            <div><small>最近异常 / 提醒</small><strong>{latestIssue?.label??"无异常记录"}</strong>{latestIssue&&<span title={latestIssue.reason}>{latestIssue.reason||formatLocalTime(latestIssue.event.createdAt)}</span>}</div>
        </div>
        <div className="event-toolbar">
            <div role="group" aria-label="按事件级别筛选" className="event-filters">
                {filters.map(([key, label]) => <Button key={key} size="small" aria-pressed={filter === key}
                    type={filter === key ? "primary" : "default"} onClick={() => { setFilter(key); setLimit(EVENT_PAGE_SIZE); }}>
                    {label} {counts[key]}</Button>)}
            </div>
            <Input aria-label="搜索执行事件" placeholder="搜索事件、节点或错误原因" allowClear maxLength={200} value={query}
                onChange={e => { setQuery(e.target.value); setLimit(EVENT_PAGE_SIZE); }} />
            <Button size="small" onClick={()=>{setNewestFirst(v=>!v);setLimit(EVENT_PAGE_SIZE);}}>{newestFirst?"最新在前":"最早在前"}</Button>
            <Button size="small" aria-pressed={showTiming} type={showTiming ? "primary" : "default"} onClick={() => setShowTiming(v => !v)}>{showTiming ? "收起时序图" : "展开时序图"}</Button>
        </div>
        <div className="event-match-summary" role="status">{earlier ? `显示${newestFirst?"最近":"最早"} ${shown} 条，共 ${filtered.length} 条` : `共 ${filtered.length} 条`}</div>
        {showTiming && <section className="event-chronology" aria-label="执行时序图">
            <div className="event-axis-head"><strong>执行时序</strong>{timeline?.elapsedMs !== undefined &&
                <span>{timeline.startLabel}至{timeline.endpointLabel} · {timeLabel(timeline.elapsedMs)}</span>}</div>
            {timeline ? <>
                <div className="event-ruler" aria-label="统一时间轴">
                    {timeline.geometry.ticks.map(tick => <span key={tick.offsetMs} className="event-tick" style={{ left: `${tick.pct}%` }}>{tick.label}</span>)}
                </div>
                {timeline.elapsed && <div className="event-elapsed-track" title="任务经过时间（包含等待及生成）" aria-hidden="true">
                    <span style={{ left: `${timeline.elapsed.left}%`, width: `${timeline.elapsed.width}%` }} />
                </div>}
                <p className="event-timing-note">实线为任务经过时间，圆点为真实事件时刻。筛选不改变时间轴；缺少节点起止记录时不计算节点耗时。</p>
                {!events.length && <p className="event-timing-note">没有执行事件，无法还原节点耗时。</p>}
            </> : <p className="event-timing-note">历史记录没有可用时间，无法绘制时序。</p>}
        </section>}
        {!events.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这次执行没有记录事件" /> : !filtered.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的事件">
            <Button size="small" onClick={() => { setFilter("all"); setQuery(""); setLimit(EVENT_PAGE_SIZE); }}>清除筛选</Button>
        </Empty>}
        {visible.length > 0 && <ol aria-label="执行时间线">{visible.map(g => {
            const row = g.rows[0], key = row.event.taskId + ":" + row.event.id;
            const timing = showTiming && timeline ? executionGroupPoints(g.rows.map(row => row.event), timeline) : undefined;
            return g.steps ? <NodeEventGroup key={key} rows={g.rows} timing={timing} /> :
                g.repeat ? <RepeatEventGroup key={key} rows={g.rows} timing={timing} /> : <EventRecord key={key} row={row} timing={timing} />;
        })}</ol>}
        {earlier > 0 && <Button size="small" onClick={() => setLimit(n => n + EVENT_PAGE_SIZE)}>{newestFirst?"显示更早事件":"显示后续事件"}（还有 {filtered.length - shown} 条）</Button>}
    </div>;
}

/** Keep raw details local to the row and out of its normal reading order until opened. */
function EventRecord({ row, timing }: { row: EventView; timing?: Timing }) {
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
        {timing && <EventTiming timing={timing} />}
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

function RepeatEventGroup({ rows, timing }: { rows: EventView[]; timing?: Timing }) {
    const [limit, setLimit] = useState(24);
    const summary = repeatSummary(rows);
    return <li className="event-step-group" data-level="info">
        <EventTime value={rows[0].event.createdAt} />
        <details className="event-step-list">
            <summary><strong>{rows[0].label}</strong><span>{rows.length} 条记录</span>
                {summary.length > 0 && <span>{summary.join(" · ")}</span>}
            </summary>
            <div className="event-steps">
                {rows.length > limit && <Button size="small" onClick={() => setLimit(k => k + 24)}>更早记录（还有 {rows.length - limit} 条）</Button>}
                {rows.slice(-limit).map(row => <div className="event-repeat-row" key={row.event.id}>
                    <time dateTime={row.event.createdAt}>{formatLocalTime(row.event.createdAt)}</time>
                    {row.facts.length > 0 && <span className="event-facts">{row.facts.join(" · ")}</span>}
                    {row.reason && <span className="event-reason">{row.reason}</span>}
                    {row.event.payload && Object.keys(row.event.payload).length > 0 && <DiagnosticDisclosure title="事件数据" value={row.event.payload} />}
                </div>)}
            </div>
        </details>
        {timing && <EventTiming timing={timing} />}
    </li>;
}

function NodeEventGroup({ rows, timing }: { rows: EventView[]; timing?: Timing }) {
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
        {timing && <EventTiming timing={timing} />}
    </li>;
}

type Timing = ReturnType<typeof executionGroupPoints>;
const timeLabel = (ms: number) => ms === 0 ? "0 ms" : formatDuration(ms);
function EventTiming({ timing }: { timing: NonNullable<Timing> }) {
    const caption = timing.count > 1 ? `+${timeLabel(timing.firstMs)} — +${timeLabel(timing.lastMs)} · ${timing.count} 个时刻`
        : `+${timeLabel(timing.firstMs)}`;
    return <div className="event-timing" title={caption}>
        <div className="event-track" aria-hidden="true">{timing.points.map((point, i) =>
            <span key={i} className="event-dot" style={{ left: `${point}%` }} />)}</div>
        <span className="event-duration">{caption}</span>
    </div>;
}

