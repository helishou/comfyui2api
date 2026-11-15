import crypto from "node:crypto";
import type { EngineEvent, EngineEventBus } from "../events.js";

/** 进程内事件总线：独立服务没有宿主的事件系统，任务进度靠它转成 SSE/轮询。 */
export function createEngineEventBus(historyLimit = 500): EngineEventBus & { replay(after?: string): EngineEvent[] } {
    const listeners = new Set<(event: EngineEvent) => void>();
    const history: EngineEvent[] = [];

    return {
        publish(input) {
            const event: EngineEvent = { ...input, id: crypto.randomUUID(), createdAt: new Date().toISOString() };
            history.push(event);
            if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
            for (const listener of [...listeners]) {
                try { listener(event); } catch { /* 订阅方异常不得影响执行 */ }
            }
            return event;
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        replay(after?: string) {
            if (!after) return [...history];
            const index = history.findIndex((event) => event.id === after);
            return index < 0 ? [...history] : history.slice(index + 1);
        },
    };
}
