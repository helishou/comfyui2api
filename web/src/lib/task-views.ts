import { matchPath } from "react-router-dom";

// These are bookmarkable pages: keep both original URLs, including /logs.
export const TASK_VIEWS = [
    { path: "/tasks", label: "任务队列" },
    { path: "/logs", label: "生成日志" },
    { path: "/tasks/gallery", label: "输出图库" },
] as const;

export type TaskViewPath = typeof TASK_VIEWS[number]["path"];

export function findTaskView(pathname: string) {
    return TASK_VIEWS.find(({ path }) => matchPath(path, pathname));
}
