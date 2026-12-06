import type { ApiResult } from "./workflow-api.js";
import type { Engine } from "./engine.js";
import { assertIndependentMediaRoot, resolveComfyRoot } from "../comfyui/local-root.js";
import { engineDirs } from "../dirs.js";
import {
    effectiveComfyOfflineGraceMs, effectiveComfyOfflinePollMs, effectiveSubmitAttempts, effectiveSubmitRetryMs,
    resolveComfyOfflineGraceMs, resolveComfyOfflinePollMs, resolveSubmitAttempts, resolveSubmitRetryMs,
} from "../comfyui/offline-recovery.js";
import { effectiveProgressStallMs, resolveProgressStallMs } from "../comfyui/progress-watchdog.js";
import { effectiveStatsMaxScan, resolveStatsMaxScan } from "./log-stats.js";
import { resolveRetentionDays, retentionOf } from "../storage/retention.js";

/**
 * 杂项设置：runtime_settings 里那些没有专门页面管理的引擎级开关。
 * 有专页的（debug.mock / text.channels / models.registry / llm.settings）不在这里重复造。
 *
 * GET    /api/settings → 当前值 + 只读诊断
 * PUT    /api/settings → 白名单字段逐项校验后写 runtime_settings
 */
export const MISC_KEYS = [
    "comfyui.localRootDir",
    "comfyui.releaseBeforeRepeat",
    "text.exposeModels",
    "comfy.offlineGraceMs",
    "comfy.offlinePollMs",
    "comfy.submitAttempts",
    "comfy.submitRetryMs",
    "comfy.stallTimeoutMs",
    "stats.maxScanLogs",
    "data.retention.logDays",
    "data.retention.eventDays",
] as const;

const err = (status: number, message: string): ApiResult => ({ status, body: { error: { message } } });

function valuesOf(engine: Engine) {
    return {
        "comfyui.localRootDir": engine.settings.get("comfyui.localRootDir") ?? "",
        "comfyui.releaseBeforeRepeat": engine.settings.get("comfyui.releaseBeforeRepeat") === true,
        "text.exposeModels": engine.settings.get("text.exposeModels") === true,
        // 时延旋钮回读「生效值」（可能来自 env/默认），不是 raw 存储值。
        "comfy.offlineGraceMs": effectiveComfyOfflineGraceMs(engine.settings),
        "comfy.offlinePollMs": effectiveComfyOfflinePollMs(engine.settings),
        "comfy.submitAttempts": effectiveSubmitAttempts(engine.settings),
        "comfy.submitRetryMs": effectiveSubmitRetryMs(engine.settings),
        "comfy.stallTimeoutMs": effectiveProgressStallMs(engine.settings),
        "stats.maxScanLogs": effectiveStatsMaxScan(engine.settings),
        // 返回生效值：0 表示不清理。
        "data.retention.logDays": retentionOf(engine.settings).logDays,
        "data.retention.eventDays": retentionOf(engine.settings).eventDays,
    };
}

export async function handleSettings(engine: Engine, method: string, path: string, _url: URL, body: () => Promise<Record<string, unknown>>): Promise<ApiResult | null> {
    if (path !== "/api/settings") return null;

    if (method === "GET") {
        const direct = engine.bridge.localH3DirectConfig();
        return {
            status: 200,
            body: {
                values: valuesOf(engine),
                diagnostics: {
                    comfyuiUrl: engine.bridge.getUrl(),
                    localStagingReady: direct.ready,
                    localInputDir: direct.inputDir,
                    dataDir: engineDirs().dataDir,
                },
            },
        };
    }

    if (method === "PUT" || method === "PATCH") {
        const payload = await body();
        const applied: Record<string, unknown> = {};

        // comfyui.localRootDir：必须能 resolveComfyRoot（含 main.py + input/），且与媒体库独立。
        // 空串表示清除（回退到 HTTP 上传）——但要知道这会退化成 8188 依赖，前端会二次确认。
        if (Object.prototype.hasOwnProperty.call(payload, "comfyui.localRootDir")) {
            const raw = String(payload["comfyui.localRootDir"] ?? "").trim();
            if (!raw) {
                engine.settings.set("comfyui.localRootDir", "");
                applied["comfyui.localRootDir"] = "";
            } else {
                let resolved: string;
                try {
                    resolved = resolveComfyRoot(raw);
                    assertIndependentMediaRoot(engineDirs().mediaDir, resolved);
                } catch (error) {
                    return err(400, error instanceof Error ? error.message : `ComfyUI 根目录无效：${String(error)}`);
                }
                engine.settings.set("comfyui.localRootDir", resolved);
                applied["comfyui.localRootDir"] = resolved;
            }
        }

        // 数值旋钮：用纯函数钳制后写回规范化值，页面回读看到的即生效值。
        // 传空串/undefined 走 resolve 的默认值分支（相当于「恢复默认」）。
        const numeric: Array<[key: string, resolve: (raw: unknown) => number]> = [
            ["comfy.offlineGraceMs", resolveComfyOfflineGraceMs],
            ["comfy.offlinePollMs", resolveComfyOfflinePollMs],
            ["comfy.submitAttempts", resolveSubmitAttempts],
            ["comfy.submitRetryMs", resolveSubmitRetryMs],
            ["comfy.stallTimeoutMs", resolveProgressStallMs],
            ["stats.maxScanLogs", resolveStatsMaxScan],
            ["data.retention.logDays", resolveRetentionDays],
            ["data.retention.eventDays", resolveRetentionDays],
        ];
        for (const [key, resolve] of numeric) {
            if (!Object.prototype.hasOwnProperty.call(payload, key)) continue;
            const normalized = resolve(payload[key]);
            engine.settings.set(key, normalized);
            applied[key] = normalized;
        }

        if (Object.prototype.hasOwnProperty.call(payload, "comfyui.releaseBeforeRepeat")) {
            const value = payload["comfyui.releaseBeforeRepeat"] === true;
            engine.settings.set("comfyui.releaseBeforeRepeat", value);
            applied["comfyui.releaseBeforeRepeat"] = value;
        }

        if (Object.prototype.hasOwnProperty.call(payload, "text.exposeModels")) {
            const value = payload["text.exposeModels"] === true;
            engine.settings.set("text.exposeModels", value);
            applied["text.exposeModels"] = value;
        }

        return { status: 200, body: { applied, values: valuesOf(engine) } };
    }

    return null;
}
