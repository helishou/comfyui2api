import type { TaskStore } from "../contracts.js";

/** Only live, locally proved pre-submit reservations qualify; persisted queued rows
 * after a restart must still be reconciled rather than assumed unsubmitted. */
const reservations = new WeakMap<TaskStore, Map<string, AbortController>>();
export function registerProvision(tasks: TaskStore, id: string, controller: AbortController): () => void {
    let rows = reservations.get(tasks);
    if (!rows) { rows = new Map(); reservations.set(tasks, rows); }
    rows.set(id, controller);
    return () => { if (rows.get(id) === controller) rows.delete(id); };
}
export function isProvisionWaiting(tasks: TaskStore, id: string): boolean {
    return reservations.get(tasks)?.has(id) ?? false;
}
export function cancelProvision(tasks: TaskStore, id: string): boolean {
    const controller = reservations.get(tasks)?.get(id);
    if (!controller) return false;
    controller.abort(new Error("本机资源等待已取消，未提交生成"));
    return true;
}
