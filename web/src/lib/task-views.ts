import { matchPath } from "react-router-dom";

// Keep the existing queue, log and gallery bookmarks. Only queue and logs belong to the task hub.
export const OUTPUT_GALLERY_PATH = "/tasks/gallery";
export const TASK_VIEWS = [
    { path: "/tasks", label: "任务队列" },
    { path: "/logs", label: "生成日志" },
] as const;

export type TaskViewPath = typeof TASK_VIEWS[number]["path"];

export function findTaskView(pathname: string) {
    return TASK_VIEWS.find(({ path }) => matchPath(path, pathname));
}

export function isOutputGalleryPath(pathname: string) {
    return matchPath(OUTPUT_GALLERY_PATH, pathname) !== null;
}
