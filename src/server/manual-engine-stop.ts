import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { identifyLocalEngine, stopLocalEngine, type LocalEngineTarget } from "./external-engine-stop.js";

type Driver = "comfyui" | "tela";
type Lookup = Parameters<typeof identifyLocalEngine>[0];
export class ManualStopError extends Error {
    constructor(readonly status: number, message: string, readonly code: string) { super(message); }
}
function changed(): never { throw new ManualStopError(409, "引擎已变更，未关闭其他进程。请重新打开关闭确认。", "local_engine_target_changed"); }
type Managed = { id: string; child?: ChildProcess };
type Ticket = { id: string; base: string; expires: number; managed?: Managed; external?: LocalEngineTarget };
type Context = {
    driver: Driver; lookup(): Lookup | undefined; managed(): Managed | undefined;
    busy(): boolean; reserve(): () => void; markStopping(): void;
    cancelBoot(): void; interruptPending(): void;
    jobs(base: string, instanceId?: string): { onStopped(): number; abort(): void };
};
const ttl = 60_000;
/** Two separate requests: preview only inspects; confirm never accepts a PID, path or shell command. */
export function manualStopControl() {
    const tickets = new Map<string, Ticket>();
    function discardExpired() { for (const [id, t] of tickets) if (t.expires <= Date.now()) tickets.delete(id); }
    async function preview(context: Context) {
        discardExpired();
        const lookup = context.lookup();
        if (!lookup) throw new ManualStopError(409, "只能关闭当前配置的本机引擎，未对远程服务执行操作。", "local_engine_not_local");
        const managed = context.managed();
        const external = managed ? undefined : await identifyLocalEngine(lookup);
        if (context.lookup()?.base !== lookup.base || context.managed()?.id !== managed?.id) changed();
        if (!managed && !external) throw new ManualStopError(409, "无法从本机监听端口核实这个引擎的进程身份，未关闭任何进程。请核对实例地址及启动配置。", "local_engine_identity_unknown");
        const ticket: Ticket = { id: randomUUID(), base: lookup.base, expires: Date.now() + ttl, managed, external: external || undefined };
        // Bound stale dialogs without invalidating another browser's fresh confirmation.
        if (tickets.size >= 64) tickets.delete(tickets.keys().next().value!);
        tickets.set(ticket.id, ticket);
        return { confirmationId: ticket.id, managed: !!managed, busy: context.busy(), base: ticket.base };
    }
    async function confirm(context: Context, id: string) {
        const lookup = context.lookup(), ticket = tickets.get(id); tickets.delete(id);
        if (!ticket || !lookup || ticket.expires <= Date.now() || ticket.base !== lookup.base) changed();
        const current = context.managed();
        if (current?.id !== ticket.managed?.id || ticket.managed?.child && current?.child !== ticket.managed.child) changed();
        const release = context.reserve();
        let work: ReturnType<Context["jobs"]> | undefined;
        try {
            work=context.jobs(ticket.base, current?.id);
            if (current) {
                context.interruptPending();
                const child = current.child;
                if (!child) {
                    // A spawn not yet past preflight can be cancelled synchronously.
                    context.cancelBoot();
                } else {
                    if (child.exitCode !== null || child.signalCode !== null) changed();
                    if (!child.kill("SIGTERM")) throw new ManualStopError(409, "系统未接受关闭请求。", "local_engine_stop_failed");
                    context.markStopping();
                    let escalated=false;
                    const start=Date.now();
                    while (child.exitCode===null && child.signalCode===null) {
                        if (Date.now()-start>7000) throw new ManualStopError(409,"已请求关闭，但进程尚未退出。","local_engine_exit_unverified");
                        if (!escalated && Date.now()-start>=2000) {
                            if (context.managed()?.child !== child) changed();
                            child.kill("SIGKILL"); escalated=true;
                        }
                        await delay(35);
                    }
                }
            } else {
                if (!ticket.external) changed();
                context.interruptPending();
                try { await stopLocalEngine(lookup, ticket.external); }
                catch (error) { throw new ManualStopError(409, error instanceof Error ? error.message : "未能验证该进程已经关闭。", "local_engine_external_stop_failed"); }
            }
            return { stopped: true, interruptedJobs: work.onStopped() };
        } catch(error) { work?.abort(); throw error; }
        finally { release(); }
    }
    return { preview, confirm };
}
