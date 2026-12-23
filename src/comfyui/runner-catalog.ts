import { loadObjectInfo, type ObjectInfoMap } from "../workflows/api-to-ui.js";

// 节点很全的安装（本机 6076 个节点）object_info 有 19 MB 以上、序列化一次要 5 秒左右：
// 上限按真实安装留足，不能因为图大/答得慢就把目录当成“拿不到”而退回逐个节点探。
export const RUNNER_CATALOG_MAX_BYTES = 64 * 1024 * 1024;
export const RUNNER_CATALOG_TIMEOUT_MS = 20_000;
type Pending = { controller: AbortController; readers: number; request: Promise<ObjectInfoMap | null> };
const pending = new Map<string, Pending>();

/** Coalesce only overlapping reads of this exact runner. Never cache resolved positives or negatives across jobs. */
export async function readRunnerCatalog(url: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = url.replace(/\/+$/, "");
    let row = pending.get(key);
    if (!row) {
        const controller = new AbortController();
        const request = loadObjectInfo(key, RUNNER_CATALOG_TIMEOUT_MS, controller.signal, RUNNER_CATALOG_MAX_BYTES);
        const entry = { controller, readers: 0, request };
        row = entry;
        pending.set(key, entry);
        const clear = () => { if (pending.get(key) === entry) pending.delete(key); };
        request.then(clear, clear);
    }
    row.readers++;
    let rejectAbort!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = () => rejectAbort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
        if (signal.aborted) abort();
        return await Promise.race([row.request, aborted]);
    } finally {
        signal.removeEventListener("abort", abort);
        if (--row.readers === 0 && pending.get(key) === row) {
            pending.delete(key);
            row.controller.abort();
        }
    }
}
