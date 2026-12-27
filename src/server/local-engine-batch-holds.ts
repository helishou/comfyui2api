// A lease only suppresses automatic batch settlement. It never proves that
// a process, queue or task has exited. The last live lease expiry wakes the
// ordinary settlement checks even if its owner disappeared without releasing it.
export class BatchHolds {
    private readonly deadlines = new Map<string, number>();
    private timer?: ReturnType<typeof setTimeout>;
    private readonly listeners = new Set<() => void>();
    get size() { this.prune(); return this.deadlines.size; }
    subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
            if (!this.listeners.size) {
                this.deadlines.clear();
                if (this.timer) clearTimeout(this.timer);
                this.timer = undefined;
            }
        };
    }
    private prune() {
        const now = Date.now();
        for (const [id, end] of this.deadlines) if (end <= now) this.deadlines.delete(id);
    }
    private wake() {
        for (const listener of this.listeners) listener();
    }
    private schedule() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.deadlines.size) return;
        let next = Infinity;
        for (const end of this.deadlines.values()) next = Math.min(next, end);
        const timer = setTimeout(() => {
            if (this.timer !== timer) return;
            this.timer = undefined;
            this.prune();
            this.schedule();
            this.wake();
        }, Math.max(0, next - Date.now()));
        timer.unref();
        this.timer = timer;
    }
    renew(id: string, ttlMs: number) {
        this.prune();
        this.deadlines.set(id, Date.now() + ttlMs);
        this.schedule();
        return this.deadlines.size;
    }
    release(id: string) {
        this.deadlines.delete(id);
        this.prune();
        this.schedule();
        this.wake();
        return this.deadlines.size;
    }
}
