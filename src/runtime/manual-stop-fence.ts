import type { TaskStore } from "../contracts.js";

export const MANUAL_STOP_REASON = "manual_local_engine_shutdown";
export type LocalDriver = "comfyui" | "tela";

// Do not collapse arbitrary hosts or proxy paths onto the local process.
export function localStopEndpoint(raw: unknown, driver: LocalDriver): string | undefined {
    if (typeof raw !== "string") return;
    try {
        const u = new URL(raw);
        if (u.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(u.hostname) || u.username || u.password || u.search || u.hash) return;
        if (!(driver === "tela" ? /^\/(?:v1(?:\/videos)?\/?)?$/ : /^\/$/).test(u.pathname)) return;
        return `http://127.0.0.1:${u.port || 80}`;
    } catch { return; }
}

type Stop = { epoch: number; pending: number };
const scopes = new WeakMap<TaskStore, Map<string, Stop>>();
function scope(tasks: TaskStore, driver: LocalDriver, url: string) {
    const base = localStopEndpoint(url, driver);
    if (!base) return;
    let map = scopes.get(tasks);
    if (!map) scopes.set(tasks, map = new Map());
    const key = driver + ":" + base;
    let state = map.get(key);
    if (!state) map.set(key, state = { epoch: 0, pending: 0 });
    return state;
}

export function captureManualStopFence(tasks: TaskStore, driver: LocalDriver, base: string) {
    const state = scope(tasks, driver, base);
    const epoch = state?.epoch;
    const check = () => {
        if (state && (state.epoch !== epoch || state.pending)) {
            throw Object.assign(new Error("此请求对应的引擎已被手动关闭；如需运行，请重新发起任务"), { code: "local_engine_stopped" });
        }
    };
    check();
    return check;
}

export function holdManualStopFence(tasks: TaskStore, driver: LocalDriver, base: string) {
    const state = scope(tasks, driver, base);
    if (!state) throw new Error("无法核实手动关闭的本机引擎地址");
    state.pending++;
    let open = true;
    return (stopped: boolean) => {
        if (!open) return;
        open = false;
        state.pending--;
        if (stopped) state.epoch++;
    };
}

export function isExplicitRemoteEngine(raw: unknown) {
    if (typeof raw !== "string") return false;
    try {
        const url = new URL(raw);
        return ["http:", "https:"].includes(url.protocol) && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    } catch { return false; }
}

export function pinLocalTask(tasks: TaskStore, id: string, driver: LocalDriver, raw: string, instanceId?: string) {
    const base = localStopEndpoint(raw, driver);
    if (base) tasks.addEvent(id, "local_engine.bound", { driver, base, ...(instanceId ? { instanceId } : {}) });
    else if (isExplicitRemoteEngine(raw)) tasks.addEvent(id, "engine_resource.remote", { driver });
}
