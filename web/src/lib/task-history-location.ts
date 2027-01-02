import { RUN_STATUS_OPTIONS } from "./run-history";
import { TASKS_PATH } from "./task-views";
import type { SortDirection } from "./table-sort";

export type TaskFilters = { status?: string; model?: string; platform?: string; q?: string; from?: string; to?: string };
export type TaskListView = { ungrouped?: boolean; filters: TaskFilters; page: number; size: number; sort: { key: string; order: SortDirection } };

export const DEFAULT_TASK_SORT: TaskListView["sort"] = { key: "createdAt", order: "descend" };
export const TASK_PAGE_SIZES = [20, 50, 100];
const SORT_KEYS = new Set(["model", "status", "createdAt", "platform", "durationMs"]);
const STATUS_KEYS = new Set(RUN_STATUS_OPTIONS.map(item => item.value));
const LIST_KEYS = ["status", "model", "platform", "q", "from", "to", "sort", "order", "page", "size", "group"] as const;

// The list request must not restart when the detail drawer or a selected log changes.
export function taskListKey(params: URLSearchParams) {
    const own = new URLSearchParams();
    for (const key of LIST_KEYS) {
        const value = params.get(key);
        if (value !== null) own.set(key, value);
    }
    return own.toString();
}

function positiveInteger(value: string | null) {
    if (!value || !/^\d+$/.test(value)) return undefined;
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

// DatePicker writes ISO UTC. Validate both endpoints before displaying or querying a range:
// accepting rollover dates or a half-range would hide an active filter from the user.
function isoDate(value: string | null) {
    if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return undefined;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value ? value : undefined;
}

export function readTaskList(params: URLSearchParams): TaskListView {
    const filters: TaskFilters = {};
    const rawStatus = params.get("status");
    const status = rawStatus === "success" ? "succeeded" : rawStatus;
    if (status && STATUS_KEYS.has(status)) filters.status = status;
    for (const key of ["q", "model", "platform"] as const) {
        const value = params.get(key)?.trim();
        if (value) filters[key] = value;
    }
    const from = isoDate(params.get("from")), to = isoDate(params.get("to"));
    if (from && to && from <= to) Object.assign(filters, { from, to });
    const requestedSize = positiveInteger(params.get("size"));
    const size = requestedSize && TASK_PAGE_SIZES.includes(requestedSize) ? requestedSize : TASK_PAGE_SIZES[0];
    const requestedPage = positiveInteger(params.get("page"));
    const page = requestedPage && Number.isSafeInteger((requestedPage - 1) * size) ? requestedPage : 1;
    const key = params.get("sort");
    const sort = key && SORT_KEYS.has(key)
        ? { key, order: params.get("order") === "asc" ? "ascend" as const : "descend" as const }
        : DEFAULT_TASK_SORT;
    return { filters, sort, page, size, ...(params.get("group")==="none"?{ungrouped:true}:{}) };
}

// Fresh allowlist: never copy credentials, anchors, detail IDs, or tracking parameters into a shared list URL.
export function taskListParams({ filters, sort, page, size, ungrouped }: TaskListView) {
    const params = new URLSearchParams();
    for (const key of ["status", "model", "platform", "q", "from", "to"] as const) {
        if (filters[key]) params.set(key, filters[key]!);
    }
    if (sort.key !== DEFAULT_TASK_SORT.key || sort.order !== DEFAULT_TASK_SORT.order) {
        params.set("sort", sort.key);
        if (sort.order === "ascend") params.set("order", "asc");
    }
    if (ungrouped) params.set("group","none");
    if (page !== 1) params.set("page", String(page));
    if (size !== TASK_PAGE_SIZES[0]) params.set("size", String(size));
    return params;
}

export function taskListPath(view: TaskListView) {
    const query = taskListParams(view).toString();
    return query ? TASKS_PATH + "?" + query : TASKS_PATH;
}

const DETAIL_TABS = ["content", "events", "route", "parser"] as const;
export type TaskDetailTab = typeof DETAIL_TABS[number];

export function readTaskDetailTab(params: URLSearchParams): TaskDetailTab | undefined {
    const tab = params.get("detail");
    // 旧链接里的 detail=outputs（产物独立成 tab 时的收藏）归到「生成内容」——产物现在就在那页顶部。
    if (tab === "outputs") return "content";
    return DETAIL_TABS.find(item => item === tab);
}

export function taskRowParams(view: TaskListView, id: string | null, current: URLSearchParams, tab?: TaskDetailTab) {
    const next = taskListParams(view);
    if (id) {
        next.set("run", id);
        const log = current.get("log");
        const sameRun = id === current.get("run");
        if (sameRun && log) next.set("log", log);
        const selectedTab = tab ?? (sameRun ? readTaskDetailTab(current) : undefined);
        if (selectedTab) next.set("detail", selectedTab);
    }
    return next;
}
