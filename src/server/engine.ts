import { videoSubmissions } from "./video-submissions.js";
import { cancelProvision } from "../runtime/provision-admission.js";
import fs from "node:fs";
import path from "node:path";
import type { RuntimeTask } from "../contracts.js";
import { createWorkflowLogRecovery } from "../storage/workflow-log-recovery.js";
import type { EngineEventBus } from "../events.js";
import { resolveEngineDirs, setEngineDirs, type EngineDirs } from "../dirs.js";
import { ComfyUiBackend } from "../comfyui/bridge.js";
import { createEngineMediaStore } from "../storage/media-store.js";
import { createEnginePersistence } from "../storage/persistence.js";
import { createEngineSettingStore } from "../storage/settings-store.js";
import { createEngineTaskStore } from "../storage/task-store.js";
import { openEngineDatabase, type EngineDatabase } from "../storage/database.js";
import { createLongVideoRecovery, pinnedChildReceipt, persistableComfyEndpoint } from "../workflows/long-video-recovery.js";
import { WorkflowExecutor } from "../workflows/executor.js";
import { WorkflowStore } from "../workflows/store.js";
import { RunningHubBackend } from "../runtime/runninghub.js";
import { TelaH3, TELA_TASK_KIND, type TelaFamily, type TelaOptions } from "../runtime/tela-h3.js";
import { defaultTelaMagiServiceConfig, ensureTelaMagiService, isLoopbackUrl, telaMagiWindowLogOffset, telaMagiWindowPlanSince } from "../runtime/tela-magi-service.js";
import { migrateMagi2PresetSamplersToUniPc, telaTargetFamily } from "../workflows/tela-preset.js";
import { hasQueuedComfyReceipt } from "../comfyui/prompt-client.js";
import { ordinaryWorkflow, workflowObservation } from "../workflows/workflow-observation.js";
import { createEngineEventBus } from "./event-bus.js";

export type EngineBuildOptions = {
    dirs?: Partial<EngineDirs>;
    /** ComfyUI 地址；不传则用设置里已有的值或 http://127.0.0.1:8188。 */
    comfyUrl?: string;
    /** 引擎对媒体回拉用的自身基址（宿主媒体引用解析用），独立服务一般留空。 */
    mediaBaseUrl?: string;
    databaseFile?: string;
    tela?: TelaOptions;
    /** 第二个 Tela 端点：AIwood MAGI-2（``tela-magi2`` / ``tela-magi2-preset-*``）。 */
    telaMagi?: TelaOptions;
};

/** 独立服务的组合根：库 + 四个 store + 执行器，一个进程一套。 */
export function createEngine(options: EngineBuildOptions = {}) {
    const dirs = resolveEngineDirs(options.dirs);
    setEngineDirs(dirs);
    fs.mkdirSync(dirs.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dirs.mediaDir, { recursive: true, mode: 0o700 });

    const db: EngineDatabase = openEngineDatabase(options.databaseFile);
    // Complete only durable pre-admission reservations before starting any recovery.
    videoSubmissions(db).recoverInterruptedProvision();
    const tasks = createEngineTaskStore(db);
    const media = createEngineMediaStore(db);
    const settings = createEngineSettingStore(db);
    migrateMagi2PresetSamplersToUniPc(settings);
    const persistence = createEnginePersistence(db);
    const bus: EngineEventBus = createEngineEventBus();

    if (options.comfyUrl && !settings.get("comfyui.url")) settings.set("comfyui.url", options.comfyUrl);
    const workflowLogRecovery = createWorkflowLogRecovery(db);
    // A restart after committing a terminal task must also settle its old log.
    try { workflowLogRecovery.onStartup(); }
    catch (error) { console.warn("[workflows:recover] 启动日志修复失败", error); }

    const longVideos = createLongVideoRecovery(tasks, media, task => {
        bus.publish({ type: task.status === "succeeded" ? "task.completed" : "task.failed", entityId: task.id, payload: task });
        finishRecoveredLog(task);
    });
    function finishRecoveredLog(task: RuntimeTask) {
        if (task.kind !== "workflow") return;
        if (task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled") return;
        longVideos.childTerminal(task);
        try { workflowLogRecovery.forTask(task.id); }
        catch (error) { console.warn("[workflows:recover] 运行日志更新失败", error); }
    }
    const bridge: ComfyUiBackend = new ComfyUiBackend({ tasks, settings, media, events: bus, onTaskTerminal: finishRecoveredLog, workflowOwned: (id): boolean => executor.owns(id) });
    const workflows = new WorkflowStore(persistence);
    // 云端一路：RunningHub 客户端（配置与档案存 settings，任务落同一个 TaskStore）。
    // 先建好再注入 executor：运行位置=cloud 的工作流由它整条执行。
    const runningHub = new RunningHubBackend(tasks, settings, bus, media);
    const executor = new WorkflowExecutor(bridge, tasks, media, bus, persistence, options.mediaBaseUrl, runningHub);

    const publishTelaTask = (task: RuntimeTask) => {
        bus.publish({ type: "task.updated", entityId: task.id, payload: task });
    };
    const tela = options.tela ? new TelaH3(options.tela, tasks, media, publishTelaTask) : undefined;
    // MAGI-2 端点：优先启动参数/环境变量，其次运行时设置（便于已运行的网关不改启动环境就接入）。
    const magiUrl = options.telaMagi?.url ?? (typeof settings.get("tela.magi.url") === "string" ? (settings.get("tela.magi.url") as string).trim() : undefined);
    const magiModel = options.telaMagi?.model ?? (typeof settings.get("tela.magi.model") === "string" ? (settings.get("tela.magi.model") as string) : undefined);
    const magiBaseUrl = magiUrl || options.telaMagi?.url;
    // 本机 MAGI-2 端点按需拉起：外部调用 magi2 时若服务不在线，网关自动启动并等待就绪。
    // 显式传入 options.telaMagi 的测试/嵌入方默认不拉起，除非声明 autostart。
    const magiAutostartEnv = (process.env.COMFYUI2API_TELA_MAGI_AUTOSTART ?? "").trim().toLowerCase();
    const magiAutostart = !(magiAutostartEnv === "0" || magiAutostartEnv === "false" || magiAutostartEnv === "off")
        && settings.get("tela.magi.autostart") !== false;
    const magiEnsureService = options.telaMagi?.ensureService
        ?? (magiBaseUrl && magiAutostart && (!options.telaMagi || options.telaMagi.autostart === true)
            // When MAGI-2 shares the single official Tela endpoint, its managed process
            // is prepared through local-engines like H3; never launch the legacy tela-next.exe.
            && (!tela || magiBaseUrl !== tela.serviceUrl())
            ? (signal?: AbortSignal) => ensureTelaMagiService(magiBaseUrl, { signal })
            : undefined);
    const magiLogConfig = magiEnsureService && !options.telaMagi?.ensureService && magiBaseUrl && isLoopbackUrl(magiBaseUrl)
        ? defaultTelaMagiServiceConfig() : undefined;
    const telaMagi = magiBaseUrl ? new TelaH3({ url: magiBaseUrl, model: magiModel, key: options.telaMagi?.key, family: "magi2", ensureService: magiEnsureService,
        ...(magiLogConfig ? { captureWindowLogOffset: () => telaMagiWindowLogOffset(magiLogConfig), readWindowPlanSince: (offset: number) => telaMagiWindowPlanSince(magiLogConfig, offset) } : {}) }, tasks, media, publishTelaTask) : undefined;
    const telaForFamily = (family: TelaFamily | undefined) => family === "magi2" ? telaMagi : tela;
    const telaForTarget = (target: string | undefined) => telaForFamily(telaTargetFamily(target ?? ""));
    const telaForTask = (task: RuntimeTask | undefined) => telaForFamily(task?.params?.telaFamily === "magi2" ? "magi2" : "h3");

    const cancelLifetime = new AbortController();
    /** After restart the in-memory execution may not exist yet. Only a matched
     * live queue entry on the original submission endpoint permits a stop. */
    async function deliverDetachedStop(task: RuntimeTask) {
        if (!ordinaryWorkflow(task, tasks)) return;
        const id = task.id;
        const note = (state: string, promptId?:string) => {
            if (!cancelLifetime.signal.aborted) tasks.addEvent(id, "detached_cancel", { state, ...(promptId ? {promptId} : {}) });
        };
        // Both fields must come from the very same persisted submission row.
        const events = tasks.events(id), receipt = pinnedChildReceipt(events);
        if (!receipt) { note("missing_receipt"); return; }
        const {comfyUrl,promptId} = receipt;
        const state = workflowObservation(task);
        const binding = events.findLast(e=>e.type==="local_engine.bound");
        const endpoint = (u:unknown) => persistableComfyEndpoint(u)?.replace(/\/+$/, "");
        if (state?.previousPromptIds?.includes(promptId) || (state?.promptId && state.promptId !== promptId)
            || (state?.url && endpoint(state.url) !== endpoint(comfyUrl))
            || (binding && (binding.payload.driver!=="comfyui" || endpoint(binding.payload.base)!==endpoint(comfyUrl)))) {
            note("receipt_conflict",promptId); return;
        }
        try {
            const live = await hasQueuedComfyReceipt(comfyUrl,id,promptId,AbortSignal.any([cancelLifetime.signal,AbortSignal.timeout(5000)]));
            if (cancelLifetime.signal.aborted) return;
            if (!live) { note("not_in_queue",promptId); return; }
            if (tasks.getSummary(id)?.status !== "cancelled") return;
            note("sending",promptId);
            // No /interrupt without prompt_id; no process-wide stop or resubmission.
            await bridge.cancelPromptExecution(comfyUrl,promptId,id);
        } catch { note("unverified",promptId); }
    }

    function cancelOne(id: string) {
        if (cancelProvision(tasks, id)) {
            tasks.addEvent(id, "cancelled_before_submission", { driver: "comfyui" });
            const cancelled = tasks.cancel(id);
            bus.publish({ type: "task.updated", entityId: id, payload: cancelled });
            return cancelled;
        }
        if (executor.owns(id)) return executor.cancel(id);
        if (runningHub.owns(id)) return runningHub.cancel(id);
        if (bridge.owns(id)) return bridge.cancel(id);
        // The local stop is immediate even if the original instance cannot be contacted.
        const cancelled = tasks.cancel(id);
        void deliverDetachedStop(cancelled).catch(() => {});
        finishRecoveredLog(cancelled);
        bus.publish({ type: "task.updated", entityId: id, payload: cancelled });
        return cancelled;
    }

    // Snapshot only active coordinators at startup; do not race fresh HTTP runs.
    const interruptedLongVideos = db.prepare(`SELECT id FROM tasks WHERE kind = 'workflow'
        AND status IN ('queued','running') AND json_valid(input_json) AND json_valid(params_json)
        AND json_type(input_json, '$.longVideo') = 'object' AND json_type(params_json, '$.longVideo') = 'object'`).all();
    for (const row of interruptedLongVideos) void longVideos.reconcile(String(row.id));

    // 正在等待另一引擎释放显存/内存的 HTTP 准入请求：按任务行 ID 绑定到它的取消控制器。
    // 只把任务表改成 cancelled 不会中止 acquire() 的轮询，slot.waiting 会泄漏，
    // 让顶部「等资源 · N」和 callsHandoff 一直卡住。
    const admissionWaits = new Map<string, () => void>();
    const abortAdmissionWait = (id: string): boolean => {
        const abort = admissionWaits.get(id);
        if (!abort) return false;
        admissionWaits.delete(id);
        const current = tasks.get(id);
        // 先收敛为 cancelled，避免等待中止后的 provision.fail 把已取消任务改写成 failed。
        if (current && ["queued", "running"].includes(current.status)) tasks.cancel(id);
        abort();
        return true;
    };

    return {
        dirs, db, tasks, media, settings, persistence, workflows, bridge, executor, runningHub, bus, tela, telaMagi, telaForTarget, telaForTask,
        workflowsDir: path.join(dirs.dataDir, "workflows"),
        bindAdmissionWait(id: string, abort: () => void): () => void {
            admissionWaits.set(id, abort);
            return () => { if (admissionWaits.get(id) === abort) admissionWaits.delete(id); };
        },
        /**
         * 取消任务的唯一入口。
         *
         * 三条执行路径各自持有 controller 与 promptId：工作流在 executor、内置预设与直接调用在 bridge、
         * 云端在 runningHub。只调 `tasks.cancel` 改状态、再随手 abort 一个不存在的 controller，
         * 结果是任务表显示已取消、ComfyUI 里的 prompt 照旧跑满显存直到自己结束
         * （实测：21:19:28 标记取消，同一 prompt 一直跑到 21:27:26 才被外部中断）。
         * 所以这里按「谁在跟踪这个任务」分发，匹配不到才退化为只收敛状态。
         */
        async requestCancelTask(id: string, allowManagedExit = false): Promise<RuntimeTask | undefined> {
            abortAdmissionWait(id);
            const task = tasks.get(id);
            if (task?.kind === TELA_TASK_KIND) { const owner = telaForTask(task); return owner ? owner.cancel(task, allowManagedExit) : task; }
            return this.cancelTask(id);
        },
        cancelTask(id: string): RuntimeTask | undefined {
            abortAdmissionWait(id);
            const task = tasks.get(id);
            if (!task) return undefined;
            if (!["queued", "running"].includes(task.status)) return task;
            if (task.kind === TELA_TASK_KIND) return task;
            const cancelled = cancelOne(id);
            // 长片父任务不直接提交给 ComfyUI。按计划精确寻址分段并核对归属，
            // 两个 HTTP 入口都不依赖默认只返回最近 100 条的列表或 ID 前缀猜测。
            const plan = task.params.longVideo as { segments?: Array<{ index: number }> } | undefined;
            if (task.kind === "workflow" && Array.isArray(plan?.segments)) {
                for (const segment of plan.segments) {
                    if (!Number.isSafeInteger(segment?.index) || segment.index < 0) continue;
                    const child = tasks.get(`${id}-seg${segment.index + 1}`);
                    if (child?.kind !== "workflow" || child.params.parentTaskId !== id) continue;
                    if (child.status === "running" || child.status === "queued") cancelOne(child.id);
                }
            }
            return cancelled;
        },
        close() {
            admissionWaits.clear();
            cancelLifetime.abort();
            bridge.closeRecovery();
            longVideos.close();
            runningHub.closeArchiveRecovery();
            tela?.close();
            telaMagi?.close();
            try { db.close(); } catch { /* 已关闭 */ }
        },
    };
}

export type Engine = ReturnType<typeof createEngine>;
