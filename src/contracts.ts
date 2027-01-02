import type { Readable } from "node:stream";
import type { WorkflowDurationTarget } from "./workflows/duration.js";

// ── 任务契约 ──────────────────────────────────────────────────────────────────

export type RuntimeTaskStatus = "queued" | "running" | "awaiting_confirmation" | "succeeded" | "failed" | "cancelled";

export type RuntimeTask = {
    id: string; kind: string; status: RuntimeTaskStatus; progress: number;
    input: Record<string, unknown>; params: Record<string, unknown>;
    result: Record<string, unknown> | null; error: string | null;
    createdAt: string; updatedAt: string;
    parentTaskId?: string;
    projectId?: string;
    nodeId?: string;
    segmentId?: string;
    executor?: string;
    model?: string;
    outputs: Array<Record<string, unknown>>;
};

export type RuntimeTaskEvent = {
    id: number; taskId: string; type: string;
    payload: Record<string, unknown>; createdAt: string;
};

export type TaskPatch = { status?: RuntimeTaskStatus; progress?: number; result?: Record<string, unknown> | null; error?: string | null; executor?: string; model?: string; /** 整体替换任务 input（预置任务行在执行前重写真实输入用）。 */ input?: Record<string, unknown>; /** 浅合并进任务 params（预置任务行补齐真实参数用）。 */ params?: Record<string, unknown> };

/** 生成前置阶段（本机引擎按需启动）的事件上报：event 写进任务日志，detail 随事件负载。 */
export type ProvisionNotify = ((event: string, detail?: Record<string, unknown>) => void) & { signal?: AbortSignal; launchModel?: { checkpoints: string[]; dedicatedAttention?: boolean; loader?: string } };

/** 任务 store：tasks + task_events。引擎只依赖该接口，权威实现由宿主注入。 */
export type TaskStore = {
    /**
     * 创建任务。两种重载：
     *   create(kind, input, params) — 由后端生成 UUID
     *   create(id, kind, input, params) — 客户端预生成 taskId（用于「前端能跨刷新找回任务」）
     */
    create(kindOrId: string, inputOrKind: string | Record<string, unknown>, paramsOrInput: Record<string, unknown>, maybeParams?: Record<string, unknown>): RuntimeTask;
    get(id: string): RuntimeTask | null;
    /** 只读当前状态和进度；旧宿主可沿用 get。 */
    getState?(id: string): Pick<RuntimeTask, "status" | "progress"> | null;
    /** 可选批量查询：只返回仍在排队的候选 ID，不读取大输入、参数和结果。 */
    queuedIds?(ids: readonly string[]): Set<string>;
    /** 查询已清理任务 ID 的凭据；不存在返回 null。入口在副作用前调用。 */
    getTombstone(id: string): { taskId: string; terminalStatus: string; prunedAt: string } | null;
    list(filter?: { status?: RuntimeTaskStatus; kind?: string; model?: string; scope?: "all" | "canvas" | "image" | "video"; projectId?: string; parentThreadId?: string; nodeIds?: string[]; segmentIds?: string[]; limit?: number; offset?: number }): RuntimeTask[];
    modelUsage(): Array<{ model: string; channelId: string; count: number }>;
    /** 摘要列表：同一过滤条件，但只回传卡片渲染所需的标量 + 输出媒体引用（裁掉多 MB 提示词大列）。返回结构与 RuntimeTask 兼容。 */
    listSummaries(filter?: { status?: RuntimeTaskStatus; kind?: string; model?: string; scope?: "all" | "canvas" | "image" | "video"; projectId?: string; parentThreadId?: string; nodeIds?: string[]; segmentIds?: string[]; limit?: number; offset?: number }): RuntimeTask[];
    update(id: string, patch: TaskPatch): RuntimeTask;
    transitionH3(id: string, expectedStatus: RuntimeTaskStatus, expectedRevision: number, patch: TaskPatch & { status: RuntimeTaskStatus; result: Record<string, unknown> }, event: { type: string; payload: Record<string, unknown> }): RuntimeTask | null;
    cancel(id: string): RuntimeTask;
    events(id: string, after?: number): RuntimeTaskEvent[];
    /** 追加一条任务事件（bridge 执行过程上报用）。 */
    addEvent(id: string, type: string, payload: Record<string, unknown>): RuntimeTaskEvent;
};

// ── 媒体契约 ──────────────────────────────────────────────────────────────────

export type MediaFile = {
    storageKey: string; filePath: string; mimeType: string;
    bytes: number; width: number | null; height: number | null; durationMs: number | null;
    createdAt: string; sha256?: string | null;
};

export type MediaStats = { width?: number | null; height?: number | null; durationMs?: number | null };
export type MediaCategory = "input" | "output" | "library";

/** runtime 媒体（H3 ref 落地等）：按 name 幂等读写。 */
export type RuntimeMedia = {
    name: string;
    path: string;
    size: number;
    bytes?: number;
};

export type NamedMedia = RuntimeMedia & { id: string; mimeType: string; url: string };

/** 画布/引擎共用的媒体引用契约（原 canvas/image-dispatcher 定义，权威归引擎）。 */
export type CanvasImageReference = {
    id?: string;
    name?: string;
    dataUrl?: string;
    url?: string;
    storageKey?: string;
    mimeType?: string;
    sha256?: string;
};

/** 媒体 store：media_files 表 + runtime-media/ 文件系统统一入口。 */
export type MediaStore = {
    /** 入库媒体（web 双写 / 生成结果落地），storageKey 由后台生成。 */
    store(data: Buffer, options: { name?: string; mimeType?: string; storageKey?: string; category?: MediaCategory } & MediaStats): MediaFile;
    /** 流式归档媒体，避免视频下载与落盘期间同时保留整文件 Buffer。 */
    storeStream(source: Readable, options: { name?: string; mimeType?: string; storageKey?: string; category?: MediaCategory; resolveMimeType?: (prefix: Buffer, bytes: number) => string } & MediaStats): Promise<MediaFile & { sha256: string; prefix: Buffer }>;
    /** 按 base64 dataUrl 落地（兼容旧 Agent /runtime/media 与 H3 ref），返回带本地路径的完整记录。 */
    storeDataUrl(dataUrl: string, name: string, extra?: MediaStats & { storageKey?: string; category?: MediaCategory }): MediaFile & { path: string; url: string };
    /** 按 name 幂等读写 runtime 媒体（H3 ref 落地），对应旧 Agent 的 storeRuntimeMedia。 */
    storeNamed(name: string, data: Buffer, mimeType?: string): NamedMedia;
    meta(storageKey: string): MediaFile | null;
    list(): MediaFile[];
    read(storageKey: string): Promise<Buffer>;
    /** runtime 媒体按文件名读（对应旧 Agent /runtime/media-file）。 */
    readNamed(name: string): Buffer;
    /** 代理 URL（相对宿主服务根路径）。 */
    url(m: MediaFile): string;
    delete(storageKey: string): number;
};

// ── 生成日志契约 ──────────────────────────────────────────────────────────────

export type GenerationLogStatus = "queued" | "running" | "success" | "failed" | "cancelled";

export type GenerationLog = {
    id: string; projectId: string; nodeId?: string; segmentId?: string;
    status: GenerationLogStatus; platform: string;
    workflow?: string; model?: string; taskMode?: string; prompt?: string;
    references: Array<Record<string, unknown>>; inputCounts: Record<string, number>;
    runtimeTaskId?: string; promptId?: string;
    startedAt: string; finishedAt?: string; durationMs: number;
    outputs: Array<Record<string, unknown>>; error?: string;
    params: Record<string, unknown>; createdAt: string; updatedAt: string;
};

export type GenerationLogInput = Omit<GenerationLog, "id" | "createdAt" | "updatedAt">;
export type GenerationLogFilter = { projectId?: string; nodeId?: string; segmentId?: string; runtimeTaskId?: string; platform?: string; model?: string; status?: GenerationLogStatus; from?: string; to?: string; /** 关键词：提示词 / 工作流 / 模型 / 错误信息 里任一命中 */ q?: string; limit?: number; offset?: number;
    /** 排序列：只认这几个语义键，真实 SQL 表达式由 persistence 决定（不外传列名，防注入） */
    sort?: 'createdAt' | 'durationMs' | 'status' | 'model' | 'platform' | 'workflow';
    /** 排序方向，缺省 DESC */
    order?: 'asc' | 'desc' };

// ── 工作流契约 ────────────────────────────────────────────────────────────────

export type WorkflowFieldType = 'text' | 'number' | 'slider' | 'boolean' | 'dropdown' | 'image' | 'audio' | 'video';

export type WorkflowField = {
    id: string;
    node: string;
    input: string;
    name: string;
    type: WorkflowFieldType;
    required?: boolean;
    default?: unknown;
    min?: number;
    max?: number;
    step?: number;
    options?: string[];
    randomEnabled?: boolean;
    isPrompt?: boolean;
    /**
     * 标准角色（prompt / width / height / seed / size_option / aspect_ratio / voice …）。
     * OpenAI 标准参数靠它落到具体节点输入，而不是靠猜字段名。存在 fields_json 里，不需要新列。
     */
    role?: string;
    /**
     * 可选媒体字段：值为空时直接把加载器节点从提交图里剪掉（连同悬空连线），
     * 让下游的“可选输入”分支退回原始行为。用于视频续写这类“有就用、没有就当首段”的加载器。
     */
    optionalWhenEmpty?: boolean;
    /**
     * 复用另一个字段的值：本字段为空、来源字段有值时，自动把来源值复制过来。
     * 用于“各司其职的双槽”流（如终极资产图：头部+全身）——只传一张图时两槽共用同一张，
     * 传两张时各自用各自的。只影响显式声明了 reuseFrom 的字段，其它工作流零影响。
     */
    reuseFrom?: string;
    /**
     * 派生公式：本字段的值不由同名 OpenAI 参数直接写入，而是由 from 声明的**标准角色**
     * 的原始请求值，经受限表达式 expr 计算得到。用于工作流需要的参数可由标准参数推导的场景：
     * - 帧数 = 秒数 × 帧率：{ from:["duration","fps"], expr:"round(duration*fps)" }
     * - 宽/高 = 从 size 解析：{ from:["size"], expr:"size.width" }
     *
     * expr 在服务端沙箱求值（白名单函数 + 白名单变量，非任意 JS），见 derive-expr.ts。
     * 只影响显式声明 derive 的字段，其它工作流零影响；与 role/reuseFrom 独立。
     */
    derive?: { from: string[]; expr: string };
};

export type WorkflowRunTarget = "local" | "cloud" | "hybrid";

/**
 * 工作流的 LLM 前置解析配置。
 * enabled=true 时，生成前先用文字模型把用户输入编译成「优化提示词 + 字段值」，再执行工作流。
 */
export type WorkflowLlmConfig = {
    enabled: boolean;
    /** 文字模型（`模型名` 或 `渠道名::模型名`）；留空用全局默认 */
    model?: string;
    /** 额外指令（风格偏好、必须保留的元素等） */
    instructions?: string;
    timeoutMs?: number;
    maxOutputTokens?: number;
    /** 解析专用思考等级（off/minimal/low/medium/high）；留空跟随全局/渠道默认 */
    reasoningEffort?: string;
    /** 提示词输出格式：ref2va=官方六段；t2va/i2va/fl2va/l2va=基础三段；留空为普通自然语言 */
    promptFormat?: "ref2va" | "t2va" | "i2va" | "fl2va" | "l2va" | "magi2-t2v" | "magi2-i2v" | "magi2-r2v" | "magi2-guide";
};

export type WorkflowConfig = {
    title: string;
    backend: string;
    operation: string;
    description: string;
    fields: WorkflowField[];
    /** 指定输出节点：只保留这些节点的产物；留空表示不过滤。 */
    outputNodes?: string[];
    /**
     * 预览桥节点（单值）：该节点发出的预览帧会推送到画布节点的生成态画面。
     * 只影响展示，不参与产物筛选、归档与生成日志。留空表示不采集预览。
     */
    previewNodeId?: string;
    /**
     * 时长输入节点（单值）：画布视频生成时，把制作台的秒数换算后写入这个节点输入。
     * 与提示词 isPrompt 的自动注入同构，不要求该输入同时是一个可填字段。
     * 未配置 / null 表示不注入，旧工作流行为不变。仅本地 ComfyUI 链生效。
     */
    durationTarget?: WorkflowDurationTarget | null;
    mediaInputs?: Record<string, unknown>;
    miniCards?: Record<string, unknown>;
    /** 绑定的 RunningHub 云端档案 id（本地工作流 ↔ 云端工作流）。留空表示没绑定。 */
    runningHubProfileId?: string;
    /** 运行位置：本地 ComfyUI / 云端 RunningHub / 两者自动（本地并发占满时上云）。 */
    runTarget?: WorkflowRunTarget;
    /** LLM 前置解析（可选）。null = 明确关闭，undefined = 没配过。 */
    llm?: WorkflowLlmConfig | null;
};

export type WorkflowConfigRow = {
    name: string; title: string; backend: string; description: string; operation: string;
    fieldsJson: string; mediaInputsJson: string; miniCardsJson: string; updatedAt: string;
    runningHubProfileId: string; runTarget: string;
    /** 输出节点选择的原始 JSON；空串表示从未配置过（此时前端会默认勾选链路末端的输出节点）。 */
    outputNodesJson: string;
    /** 预览桥节点 id；空串表示未选择。 */
    previewNodeId: string;
    /** LLM 前置解析配置 JSON；空串表示未配置。 */
    llmJson: string;
    /** 时长输入目标的原始 JSON；空串表示未配置（含显式清空）。 */
    durationTargetJson: string;
};

export type WorkflowConfigPatch = {
    title?: string; backend?: string; description?: string; operation?: string;
    fieldsJson?: string; mediaInputsJson?: string; miniCardsJson?: string;
    runningHubProfileId?: string; runTarget?: string; outputNodesJson?: string; previewNodeId?: string;
    durationTargetJson?: string; llmJson?: string;
};

/**
 * 引擎需要的最小持久化接口：工作流配置 + 生成日志。
 * 画布宿主由 BackendDatabase 结构化满足；独立服务用自己的 SQLite 实现。
 */
export type EnginePersistence = {
    getWorkflowConfig(name: string): WorkflowConfigRow | null;
    upsertWorkflowConfig(name: string, config: WorkflowConfigPatch): void;
    deleteWorkflowConfig(name: string): number;
    listWorkflowNamesByRunningHubProfile(profileId: string): string[];
    getWorkflowFieldDefinitionsByIds(ids: string[]): Array<{ workflowName: string; field: WorkflowField }>;
    createGenerationLog(input: GenerationLogInput): GenerationLog;
    updateGenerationLog(id: string, patch: Partial<Omit<GenerationLog, "id" | "projectId" | "createdAt">>): GenerationLog;
    listGenerationLogs(options?: GenerationLogFilter): GenerationLog[];
    countGenerationLogs(options?: GenerationLogFilter): number;
    deleteGenerationLogs(ids: string[]): number;
};

// ── 设置契约 ──────────────────────────────────────────────────────────────────

/** 运行时设置 store（runtime_settings 表）。 */
export type SettingStore = {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    delete(key: string): void;
};