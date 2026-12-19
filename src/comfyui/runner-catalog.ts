import { loadObjectInfo, type ObjectInfoMap } from "../workflows/api-to-ui.js";

export const RUNNER_CATALOG_MAX_BYTES = 8 * 1024 * 1024;
type Pending = { controller: AbortController; readers: number; request: Promise<ObjectInfoMap | null> };
const pending = new Map<string, Pending>();

/** Coalesce only overlapping reads of this exact runner. Never cache resolved positives or negatives across jobs. */
export async function readRunnerCatalog(url: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = url.replace(/\/+$/, "");
    let row = pending.get(key);
    if (!row) {
        const controller = new AbortController();
        const request = loadObjectInfo(key, 2000, controller.signal, RUNNER_CATALOG_MAX_BYTES);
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
