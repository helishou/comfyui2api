// Short FIFO turns cover admission / transfer only. A driver keeps a separate use
// lease through submission and persisted jobs keep it busy after HTTP has returned.
export class EngineTurns {
    private held = false;
    get busy() { return this.held; }
    private queue: Array<() => void> = [];
    async take(signal: AbortSignal): Promise<() => void> {
        signal.throwIfAborted();
        if (this.held) await new Promise<void>((resolve, reject) => {
            const next = () => { signal.removeEventListener("abort", aborted); resolve(); };
            const aborted = () => {
                const index = this.queue.indexOf(next);
                if (index !== -1) this.queue.splice(index, 1);
                reject(signal.reason);
            };
            this.queue.push(next);
            signal.addEventListener("abort", aborted, { once: true });
        });
        this.held = true;
        return () => {
            const next = this.queue.shift();
            if (next) next(); else this.held = false;
        };
    }
}
