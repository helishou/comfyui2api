import { useEffect, useState } from "react";

/** A resource is keyed by the complete request, so a slow page/filter can never overwrite a newer one.
 * The background timer schedules after settlement and never blanks existing rows while polling. */
export function useRunResource<T>(
    fetcher: (signal: AbortSignal) => Promise<T>,
    options: { auto?: boolean; enabled?: boolean; revision?: number; shouldPoll?: (data: T) => boolean; intervalMs?: number } = {},
): { data?: T; error?: string; loading: boolean } {
    const { auto = false, enabled = true, revision = 0, shouldPoll, intervalMs = 5000 } = options;
    const [snapshot, setSnapshot] = useState<{ owner: typeof fetcher; data?: T; error?: string; loading: boolean } | null>(null);
    useEffect(() => {
        if (!enabled) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        const load = async (initial = false) => {
            if (initial) setSnapshot((old) => ({ owner: fetcher, data: old?.owner === fetcher ? old.data : undefined, loading: true }));
            let again = auto;
            try {
                const data = await fetcher(controller.signal);
                if (shouldPoll && !shouldPoll(data)) again = false;
                if (!controller.signal.aborted) setSnapshot({ owner: fetcher, data, loading: false });
            } catch (error) {
                if (!controller.signal.aborted) setSnapshot((old) => ({
                    owner: fetcher, data: old?.owner === fetcher ? old.data : undefined,
                    error: error instanceof Error ? error.message : String(error), loading: false,
                }));
            } finally {
                if (again && !controller.signal.aborted) timer = setTimeout(tick, intervalMs);
            }
        };
        const tick = () => {
            if (document.hidden) timer = setTimeout(tick, intervalMs);
            else void load();
        };
        void load(true);
        return () => { controller.abort(); clearTimeout(timer); };
    }, [fetcher, auto, enabled, revision, shouldPoll, intervalMs]);
    if (!enabled) return { loading: false };
    return snapshot && snapshot.owner === fetcher ? snapshot : { loading: true };
}
