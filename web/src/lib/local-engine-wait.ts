import type { LocalEngineStatus } from "../api";

const names = {comfyui: "ComfyUI", tela: "Tela"};

export function localEngineWait(row?: Pick<LocalEngineStatus, "driver" | "resourceHandoff">) {
    const h = row?.resourceHandoff;
    if (!row || !h || !Number.isSafeInteger(h.waiting) || h.waiting < 1 ||
        (h.peer !== "comfyui" && h.peer !== "tela") || h.peer === row.driver) return;
    return {
        label: `等资源 · ${h.waiting}`,
        detail: `${h.waiting} 个请求在等 ${names[h.peer]} 释放显存和内存，尚未提交给 ${names[row.driver]}。等待期间不用重复点击。`,
    };
}
