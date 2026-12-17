import type { RuntimeTask, TaskStore } from "../contracts.js";

/** 每次重新读库，不能在排队或取消检查之间缓存状态。 */
export function readTaskState(tasks: TaskStore, id: string): Pick<RuntimeTask, "status" | "progress"> | null {
    return tasks.getState ? tasks.getState(id) : tasks.get(id);
}
