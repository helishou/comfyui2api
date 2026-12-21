import { Tabs } from "antd";
import { useNavigate } from "react-router-dom";
import { TASK_VIEWS, type TaskViewPath } from "../lib/task-views";
import { TasksPage } from "./TasksPage";
import { LogsPage } from "./LogsPage";
import OutputGalleryPage from "./OutputGalleryPage";

const PAGES = {
    "/tasks": TasksPage,
    "/logs": LogsPage,
    "/tasks/gallery": OutputGalleryPage,
} satisfies Record<TaskViewPath, () => React.ReactNode>;

// Selection comes from the router, so Back, reload and old bookmarks open the same view.
// Unmount inactive panels: the queue and log timers must not keep polling in the gallery.
export function TaskHubPage({ activePath }: { activePath: TaskViewPath }) {
    const navigate = useNavigate();
    return (
        <Tabs
            aria-label="任务视图"
            activeKey={activePath}
            onChange={(path) => navigate(path)}
            destroyOnHidden
            items={TASK_VIEWS.map(({ path, label }) => {
                const Page = PAGES[path];
                return { key: path, label, children: <Page /> };
            })}
        />
    );
}
