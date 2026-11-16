import fs from "node:fs";
import path from "node:path";
import type { EngineEventBus } from "../events.js";
import { resolveEngineDirs, setEngineDirs, type EngineDirs } from "../dirs.js";
import { ComfyUiBackend } from "../comfyui/bridge.js";
import { createEngineMediaStore } from "../storage/media-store.js";
import { createEnginePersistence } from "../storage/persistence.js";
import { createEngineSettingStore } from "../storage/settings-store.js";
import { createEngineTaskStore } from "../storage/task-store.js";
import { openEngineDatabase, type EngineDatabase } from "../storage/database.js";
import { WorkflowExecutor } from "../workflows/executor.js";
import { WorkflowStore } from "../workflows/store.js";
import { RunningHubBackend } from "../runtime/runninghub.js";
import { createEngineEventBus } from "./event-bus.js";

export type EngineBuildOptions = {
    dirs?: Partial<EngineDirs>;
    /** ComfyUI 地址；不传则用设置里已有的值或 http://127.0.0.1:8188。 */
    comfyUrl?: string;
    /** 引擎对媒体回拉用的自身基址（宿主媒体引用解析用），独立服务一般留空。 */
    mediaBaseUrl?: string;
    databaseFile?: string;
};

/** 独立服务的组合根：库 + 四个 store + 执行器，一个进程一套。 */
export function createEngine(options: EngineBuildOptions = {}) {
    const dirs = resolveEngineDirs(options.dirs);
    setEngineDirs(dirs);
    fs.mkdirSync(dirs.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dirs.mediaDir, { recursive: true, mode: 0o700 });

    const db: EngineDatabase = openEngineDatabase(options.databaseFile);
    const tasks = createEngineTaskStore(db);
    const media = createEngineMediaStore(db);
    const settings = createEngineSettingStore(db);
    const persistence = createEnginePersistence(db);
    const bus: EngineEventBus = createEngineEventBus();

    if (options.comfyUrl && !settings.get("comfyui.url")) settings.set("comfyui.url", options.comfyUrl);
    const bridge = new ComfyUiBackend({ tasks, settings, media, events: bus });
    const workflows = new WorkflowStore(persistence);
    // 云端一路：RunningHub 客户端（配置与档案存 settings，任务落同一个 TaskStore）。
    // 先建好再注入 executor：运行位置=cloud 的工作流由它整条执行。
    const runningHub = new RunningHubBackend(tasks, settings, bus, media);
    const executor = new WorkflowExecutor(bridge, tasks, media, bus, persistence, options.mediaBaseUrl, runningHub);

    return {
        dirs, db, tasks, media, settings, persistence, workflows, bridge, executor, runningHub, bus,
        workflowsDir: path.join(dirs.dataDir, "workflows"),
        close() {
            try { db.close(); } catch { /* 已关闭 */ }
        },
    };
}

export type Engine = ReturnType<typeof createEngine>;
