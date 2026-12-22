import { useEffect, useState } from "react";

/** 运行中耗时的时钟：只有 active 时才每秒刷新，页面隐藏时暂停，不留下空转的定时器。 */
export function useNow(active: boolean, intervalMs = 1000) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        let timer: ReturnType<typeof setInterval> | undefined;
        const stop = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
        const start = () => { stop(); timer = setInterval(() => setNow(Date.now()), intervalMs); };
        const onVisibility = () => {
            if (document.hidden) stop();
            else { setNow(Date.now()); start(); }
        };
        if (!document.hidden) start();
        document.addEventListener("visibilitychange", onVisibility);
        return () => { stop(); document.removeEventListener("visibilitychange", onVisibility); };
    }, [active, intervalMs]);
    return now;
}
