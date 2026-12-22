/** One in-flight browser request. Aborting the wait does not cancel a remote generation. */
export function createPlaygroundLifecycle() {
    let current: AbortController | undefined;
    return {
        begin() {
            if (current) return undefined;
            return current = new AbortController();
        },
        stop() { current?.abort(); },
        finish(owner: AbortController) {
            if (current !== owner) return false;
            current = undefined;
            return true;
        },
    };
}

export function waitForPoll(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
        signal.addEventListener("abort", abort, { once: true });
    });
}
