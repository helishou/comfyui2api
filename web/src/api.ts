/** 引擎前端的接口层：只管 HTTP，不引任何外部状态库。令牌存 localStorage，随每个请求带上。 */

const TOKEN_KEY = "comfyui2api-token";

export function getToken(): string {
    return localStorage.getItem(TOKEN_KEY) ?? "";
}

export function setToken(value: string): void {
    localStorage.setItem(TOKEN_KEY, value.trim());
}

export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code?: string,
    ) {
        super(message);
    }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = getToken();
    const response = await fetch(path, {
        ...init,
        headers: {
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            "x-comfyui2api-local-engine": "1",
            ...(init.headers ?? {}),
        },
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        /* 非 JSON（二进制/HTML）原样返回 */
    }
    if (!response.ok) {
        const message =
            (parsed as { error?: { message?: string } } | null)?.error?.message ??
            (typeof (parsed as { error?: unknown } | null)?.error === "string" ? (parsed as { error: string }).error : undefined) ??
            (typeof parsed === "string" && parsed ? parsed : `HTTP ${response.status}`);
        const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
        throw new ApiError(String(message), response.status, typeof code === "string" ? code : undefined);
    }
    return parsed as T;
}

/** 媒体链接要带令牌，直接用 <img src> 拿不到。 */
export function mediaUrl(url: string): string {
    const token = getToken();
    if (!token || new URL(url, window.location.href).origin !== window.location.origin) return url;
    return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
}

export type LocalEngineName = "comfyui" | "tela";
export type LocalEngineUpdatePhase = "idle" | "checking" | "downloading" | "verifying" | "extracting" | "installing" | "restarting" | "done" | "error";
export type LocalEngineUpdateProgressEvent = {
    phase: LocalEngineUpdatePhase;
    label: string;
    at: string;
    percent?: number;
    receivedBytes?: number;
    totalBytes?: number;
};
export type LocalEngineUpdateProgress = LocalEngineUpdateProgressEvent & {
    driver: LocalEngineName;
    active: boolean;
    startedAt?: string;
    updatedAt?: string;
    history?: LocalEngineUpdateProgressEvent[];
};
export type LocalEngineUpdate = {
    driver: LocalEngineName;
    status: "current" | "available" | "unsupported" | "blocked" | "updated" | "unknown";
    currentVersion?: string;
    latestVersion?: string;
    message: string;
    canUpdate: boolean;
    releaseUrl?: string;
};
type CheckedVersions = { currentVersion: string; latestVersion: string };

/** Older gateways may serve the SPA for an unknown GET. Never treat that as an update result. */
async function requestLocalEngineUpdate(driver: LocalEngineName, checked?: CheckedVersions): Promise<LocalEngineUpdate> {
    const result = await call<LocalEngineUpdate | null>(`/api/local-engines/${driver}/update`, {
        method: checked ? "POST" : "GET", cache: "no-store", body: checked ? JSON.stringify(checked) : undefined,
    });
    if (!result || result.driver !== driver ||
        !["current", "available", "unsupported", "blocked", "updated", "unknown"].includes(result.status) ||
        typeof result.message !== "string" || typeof result.canUpdate !== "boolean" ||
        [result.currentVersion, result.latestVersion, result.releaseUrl].some(value => value !== undefined && typeof value !== "string")) {
        throw new Error("服务端未返回有效的引擎版本信息，请检查 Media2API 网关版本并重新检查更新");
    }
    return result;
}

/** Read-only live progress of a running Tela/ComfyUI update. */
export async function localEngineUpdateProgress(driver: LocalEngineName): Promise<LocalEngineUpdateProgress | null> {
    const result = await call<LocalEngineUpdateProgress | null>(`/api/local-engines/${driver}/update/progress`, { cache: "no-store" });
    return result && result.driver === driver && typeof result.active === "boolean" && typeof result.label === "string" &&
        typeof result.phase === "string" ? result : null;
}

export type CustomCallSpec = { method: "GET" | "POST"; url: string; timeoutMs?: number };
export type CustomCallsProfile = { enabled: boolean; before?: CustomCallSpec; after?: CustomCallSpec };
export const customCallsDefaults: CustomCallsProfile = { enabled: false };
export type LocalEngineProfile = { attention?: "auto" | "sage" | "pytorch"; reserveVramGb?: number | null; device: number | null; vram?: "auto" | "low" | "high" | "none"; idleUnload?: number | null; calls?: CustomCallsProfile };
export type LocalEngineLogTail = { revision: string; modifiedAt?: string; unchanged?: boolean; lines?: string[]; clipped?: boolean; incomplete?: boolean; available: boolean; managed: boolean; terminal: boolean };
export type LocalEngineStatus = {
    driver: LocalEngineName;
    phase: "disabled" | "offline" | "starting" | "online" | "stopping" | "unreachable" | "failed";
    managed?: boolean;
    instanceId?: string;
    canStop?: boolean;
    manualStopAvailable?: boolean;
    stopReason?: string;
    configured: boolean;
    url?: string;
    reason?: string;
    error?: string;
    notice?: string;
    profile: LocalEngineProfile;
    updateProgress?: LocalEngineUpdateProgress;
    attentionRequested?: "auto" | "sage" | "pytorch" | "other";
    modelLaunchPlan?: {model:string[];evidence:"header"|"file"|"unknown";weightBytes?:number;quantization?:string;vram?:"low";reserveVramGb?:number;checkpoint?:string;actualVram?:string;actualReserveVramGb?:number;actualCheckpoint?:string;reason:string;gpuGiB?:number};
    resources?: { observedAt: string; ramTotalBytes?: number; ramFreeBytes?: number; devices: Array<{ index: number; vramTotalBytes?: number; vramFreeBytes?: number; torchVramTotalBytes?: number; torchVramFreeBytes?: number }> };
    resourceHandoff?: { waiting: number; peer: LocalEngineName };
};
export type LocalEngineCallsHandoff = { state: "idle" | "active" | "calling-after" | "after-unknown"; pendingReturnId?: string; autoVerifying?: boolean };

export type ExposedModel = { id: string; title?: string; capability?: string; driver?: string; channel?: string; routing?: { text?: string | null; single?: string | null; multi?: string | null } };

/** 模型字段规格（引擎 /v1/models/{id} 的 parameter_spec） */
export type ModelFieldSpec = {
    id: string;
    name: string;
    type: string;
    node?: string | null;
    input?: string | null;
    default?: unknown;
    required?: boolean;
    is_prompt?: boolean;
    options?: string[];
    min?: number;
    max?: number;
    step?: number;
};

export type StandardRoleRow = {
    role: string;
    label: string;
    openai_param?: string | null;
    bound: boolean;
    field?: string | null;
    field_name?: string | null;
    via?: string | null;
};

export type ExposedModelDetail = {
    id: string;
    family?: "h3" | "magi2";
    title?: string;
    capability?: string;
    driver?: string;
    channel?: string;
    fields?: Array<{ id: string; name?: string; type?: string; node?: string; input?: string; default?: unknown; isPrompt?: boolean; role?: string }>;
    parameter_spec?: ModelFieldSpec[];
    standard_params?: { supported: string[]; missing: string[]; roles: StandardRoleRow[] };
    required_frame_inputs?: Array<"first_frame" | "last_frame">;
    media_inputs?: { images: string[]; videos: string[]; audios: string[] };
    image_input?: { counts?: unknown[]; field_ids?: string[] };
    run_target?: string;
    defaults?: Record<string, string | number>;
};

export type TextChannel = {
    id: string;
    name: string;
    baseUrl: string;
    models: string[];
    availableModels: string[];
    /** 渠道默认思考等级；null = 不干预 */
    reasoningEffort?: string | null;
    /** 关闭思考时的发出写法：none / thinking-disabled / enable-thinking-false / budget-zero */
    reasoningOffStyle?: string | null;
    /** 按模型覆盖的思考等级（键 = 模型名） */
    modelReasoning?: Record<string, string>;
    /** 渠道自定义请求头（如 OpenCode Go 的 x-opencode-session）；内置鉴权头优先 */
    headers?: Record<string, string>;
    enabled: boolean;
    note: string | null;
    apiKeyMasked: string | null;
    createdAt: string;
    updatedAt: string;
};

export type TextChannelTestResult = { ok: boolean; reply: string; ms: number; model: string };

export type DebugState = { enabled: boolean; delayMs: number; updatedAt: string | null };
export type DebugLogEntry = {
    at: string;
    kind: "image" | "video" | "audio" | "text" | "other";
    path: string;
    model: string | null;
    taskId: string | null;
    bytes: number;
    prompt: string | null;
    note?: string | null;
};

export type WorkflowSummary = { name: string; title?: string; fieldCount?: number; capability?: ModelCapability; imageInputCounts?: number[]; config: WorkflowConfig | null };
export type WorkflowLlmConfig = {
    enabled: boolean;
    model?: string;
    instructions?: string;
    timeoutMs?: number;
    maxOutputTokens?: number;
    reasoningEffort?: string;
    promptFormat?: "ref2va" | "t2va" | "i2va" | "fl2va" | "l2va" | "magi2-t2v" | "magi2-i2v" | "magi2-r2v" | "magi2-guide";
};

export type LlmCompileResult = {
    prompt: string;
    params: Record<string, unknown>;
    notes: string;
    llm: { model: string; channel: string; ms: number; cached: boolean; raw: string; error?: string } | null;
};

export type LlmFieldSuggestion = {
    id: string;
    node: string;
    input: string;
    name: string;
    type: string;
    role?: string;
    default?: unknown;
    options?: string[];
    isPrompt?: boolean;
    reason?: string;
};

export type WorkflowConfig = {
    title?: string;
    description?: string;
    backend?: string;
    operation?: string;
    runTarget?: "local" | "cloud" | "hybrid";
    llm?: WorkflowLlmConfig | null;
    fields: WorkflowFieldCfg[];
    outputNodes?: string[];
    previewNodeId?: string;
    durationTarget?: { nodeId: string; input: string; unit: "seconds" | "frames" } | null;
    runningHubProfileId?: string | null;
};
export type WorkflowFieldCfg = {
    id: string;
    name?: string;
    node: string;
    input: string;
    type: "text" | "number" | "boolean" | "image" | "video" | "audio" | "dropdown";
    required?: boolean;
    default?: unknown;
    options?: string[];
    randomEnabled?: boolean;
    isPrompt?: boolean;
    /** 标准角色：OpenAI 标准参数靠它落到这个字段（见 lib/roles.ts） */
    role?: string;
    min?: number;
    max?: number;
    step?: number;
    optionalWhenEmpty?: boolean;
    /** 派生公式：值由 from 声明的标准角色经 expr 算出（服务端沙箱求值） */
    derive?: { from: string[]; expr: string };
};
export type StandardFieldRole = {
    role: string;
    label: string;
    openai_param: string | null;
    bound: boolean;
    field: string | null;
    field_name: string | null;
    via: "field-role" | "heuristic" | null;
};
export type StandardFieldCoverage = {
    name?: string;
    roles: StandardFieldRole[];
    openai_params: string[];
    supported: string[];
    missing: string[];
};
export type WorkflowSourceLink = {
    instance: string;
    relativePath: string;
    syncedSha256: string;
    syncedAt: string;
    syncState?: "current" | "changed" | "missing" | "unavailable";
    ignoreSync?: boolean;
};
export type SyncCheckRow = {
    name: string;
    title: string;
    state: NonNullable<WorkflowSourceLink["syncState"]> | "no_source" | "workflow_error" | "ignored";
    source?: WorkflowSourceLink;
    error?: string;
};
export type WorkflowDetail = {
    name: string;
    workflow: Record<string, unknown>;
    config: WorkflowConfig;
    imageInputCounts?: number[];
    telaConvertible?: boolean;
    source?: WorkflowSourceLink;
};
export type TelaPresetDefaults = Partial<Record<"negative_prompt" | "size" | "seconds" | "frames" | "fps" | "seed" | "steps" | "cfg" | "audio" | "sampler" | "knots" | "preview" | "ref_image_size", string | number>>;
export type TelaPreset = { id: string; title: string; sourceWorkflow: string; copyKey?: string; family?: "h3" | "magi2"; defaults: TelaPresetDefaults; frameSlots?: Array<"first_frame" | "last_frame">; sourceCheckpoints?: string[]; sourceCheckpointKey?: string; sourceLoraKey?: string; loras?: Array<{ file: string; strength: number }>; checkpoint?: string; llm?: WorkflowLlmConfig; createdAt: string; updatedAt: string };
export type TelaConversion = { preset: Omit<TelaPreset, "createdAt" | "updatedAt">; current?: TelaPreset; enabled: boolean; warnings: string[]; revision: string; checkpoints: string[]; catalogError?: string };
export type FlatNode = { id: string; classType: string; title?: string; outputLike: boolean; inputs: Array<{ name: string; type: "text" | "number" | "boolean" | "link"; value?: string | number | boolean }> };
/** 节点图上可直接改的标量 widget 输入（与后端 listGraphNodeValues 同形）。 */
export type GraphNodeValueInput = { name: string; kind: "text" | "number" | "boolean" | "combo"; value: string | number | boolean; options?: string[] };
export type TaskMedia = { url: string; storage_key?: string; mime_type?: string; filename?: string };
export type TaskSummary = {
    remoteCancellation?: {state:string;message:string;mechanism?:"native_delete"|"managed_process_exit"};
    id: string;
    kind?: string;
    model?: string | null;
    status: string;
    progress?: number;
    error?: string | null;
    created_at?: number;
    updated_at?: number;
    media?: TaskMedia[];
};

export type ComfyInstance = { url: string; root: string | null; ready?: boolean; device?: string; error?: string };
export type RunningHubConfigView = {
    baseUrl: string;
    mode: "workflow" | "app";
    workflowId: string;
    appId: string;
    apiKey: string;
    walletApiKey: string;
    siteApiKeys: { ai: string; cn: string };
    useWallet: boolean;
    instanceType: "default" | "plus" | "ultra";
    concurrency: number;
    uploadSite: string;
};
export type ModelCapability = "image" | "video" | "audio" | "text" | "workflow";
export type InputScenario = "text" | "single" | "multi";

export type OmniCandidate = {
    workflow: string;
    triggers: string[];
    enabled: boolean;
    reason?: string;
};

export type OmniIndexIssue = {
    level: "error" | "warn" | "info";
    code: string;
    message: string;
    workflow?: string;
    fix?: "fill-triggers" | "enable-candidate" | "fix-default" | "drop-candidate";
    suggestedTriggers?: string[];
};

export type OmniIndexDiagnosis = {
    /** 引擎侧回填的模型名（按 modelId 查询时有值） */
    model: string | null;
    score: number;
    stats: { candidates: number; enabled: number; withTriggers: number; untrigged: number; uniqueTriggers: number; duplicateTriggers: number };
    issues: OmniIndexIssue[];
    suggestedTriggers: Record<string, string[]>;
};

export type OmniTestCase = {
    inputMedia?: InputMedia;
    id: string;
    prompt: string;
    scenario: InputScenario;
    /** 期望工作流；留空 = 只记录实际路由，不判通过 */
    expected: string;
};

export type OmniConfig = {
    enabled: boolean;
    model?: string;
    indexPrompt: string;
    /** 模型专属路由规则：参与实时路由、优先级最高，且不会被「一键分析」覆盖 */
    routeRule?: string;
    /** 解析/路由的思考等级；留空跟随全局解析设置 */
    reasoningEffort?: string;
    candidates: OmniCandidate[];
    defaultByScenario?: Partial<Record<InputScenario, string>>;
    testCases?: OmniTestCase[];
};
export type EngineModel = {
    id: string;
    name: string;
    capability?: ModelCapability;
    workflows: string[];
    routing: Partial<Record<InputScenario, string>>;
    params?: Partial<Record<InputScenario, Record<string, unknown>>>;
    exposed?: boolean;
    tags?: string[];
    description?: string;
    origin?: "workflow-seed" | "manual" | "canvas-sync" | "omni" | "tela" | "text";
    omni?: OmniConfig;
    driver?: "comfyui" | "openai" | "tela" | "openai-chat";
    endpoint?: { baseUrl: string; apiFormat?: "openai" | "openai-chat"; upstreamModel?: string };
    hasApiKey?: boolean;
    createdAt: string;
    updatedAt: string;
    capability_resolved: ModelCapability;
    routing_resolved: Record<InputScenario, string | null>;
    missing: string[];
    inputs: { images: number; videos: number; audios: number; image_field_ids: string[] };
    duration: { node_id: string; input: string; unit: string } | null;
    output_nodes: Array<{ id: string; classType: string }>;
    field_count: number;
    /** 由 /v1/models 派生的只读目录行（Tela 预设 / default-text），不可编辑工作流/路由。 */
    readonly?: boolean;
    /** 只读目录行可切换对外暴露。 */
    catalog_extra?: boolean;
    /** 只读目录行是否可直接删除（Tela 预设）。 */
    deletable?: boolean;
    media_inputs?: string[];
};
export type LogSummary = { workflow: string; total: number; succeeded: number; failed: number; running: number; lastAt: string; lastStatus: string };

export type RoutingMode = "literal" | "soft" | "rule" | "default" | "none";
export type RoutingStat = { mode: RoutingMode; label: string; total: number; succeeded: number; share: number; avgMs: number | null };
export type RoutingDayRow = { day: string; total: number; literal: number; soft: number; rule: number; fallback: number; fallbackRate: number | null };
export type RoutingModelRow = { model: string; total: number; fallback: number; fallbackRate: number | null; avgMs: number | null };
export type RoutingStats = {
    routed: number;
    fallbackRate: number | null;
    modes: RoutingStat[];
    byDay: RoutingDayRow[];
    byModel: RoutingModelRow[];
};
export type RoutingStatsResponse = { data: RoutingStats; scanned: number; truncated: boolean; maxScan: number };

export type WorkflowStat = {
    workflow: string; total: number; succeeded: number; failed: number; other: number;
    successRate: number | null; avgMs: number | null; minMs: number | null; maxMs: number | null;
    timedCount: number; lastAt: string; lastStatus: string;
};
export type StandardParamOption = { key: string; label: string; values: Array<{ value: string; count: number }> };
export type WorkflowStatsResponse = {
    data: WorkflowStat[];
    availableParams: StandardParamOption[];
    summary: { workflows: number; total: number; succeeded: number; successRate: number | null; avgMs: number | null };
    total: number;
    scanned: number;
    truncated: boolean;
    maxScan: number;
};
export type RunningHubField = { id?: string; nodeId: string; fieldName: string; fieldValue?: unknown; fieldType?: string; label?: string; enabled?: boolean; required?: boolean; source?: "constant" | "prompt" | "image" | "video" | "audio" | "param"; paramKey?: string; index?: number };
export type RunningHubProfile = { id: string; name?: string; workflowId?: string; site?: string; fields?: RunningHubField[]; workflowJson?: unknown; updatedAt?: string };
export type RunningHubSession = { connected: boolean; source?: string; expiresAt?: string | null; site?: string };
/** 风格配方：底模 id 口径 = publicModel().id = name。 */
export type StyleRecipe = {
    id: string;
    label: string;
    baseModelId: string;
    loraSlots: Array<{ name: string; strength: number }>;
    missing?: string[];
    missingModel?: boolean;
    missingLoras?: string[];
};
export type RecordedResolution = {
    requestedTier?: string; requestedSize?: string; submittedSize?: string; submittedTier?: string; aspectRatio?: string; recordedSize?: string; firstPassEstimate?: string; megapixels?: number;
};
export type GenerationLog = {
    taskMode?: string;
    resolution?: RecordedResolution;
    id: string;
    status: string;
    platform: string;
    model: string | null;
    workflow: string | null;
    prompt: string | null;
    error: string | null;
    createdAt: string;
    durationMs?: number;
    /** 输入媒体：新版通过归档键播放，早期图片按已记录的文件名预览。 */
    references?: Array<{ type?: string; name?: string; fieldId?: string; file?: string; storageKey?: string; url?: string; options?: { size?: string; window?: string; prompt_only?: boolean } }>;
    outputs?: Array<{ url: string; mimeType?: string; storageKey?: string; name?: string }>;
    params?: Record<string, unknown>;
    /** 按标准角色归一化的关键参数（尺寸 size / 时长 seconds / 步数 steps 等），服务端现算，历史日志也有。 */
    standard?: Record<string, string>;
};

export type RunOutput = { width?: number; height?: number; url: string; mimeType?: string; storageKey?: string; name?: string };
export type RunStatus = "awaiting_confirmation" | "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type InputMedia = { images: number; videos: number; audios: number; firstFrame: number; lastFrame: number };
export type RouteConfidence = "high" | "medium" | "low";
export type OmniPreview = {
    workflow: string | null; matchedTriggers?: string[]; reason: string;
    llm: { model: string; ms: number; error?: string }; match?: string; confidence?: RouteConfidence;
    inputMedia?: InputMedia; excluded?: { workflow: string; reason: string }[];
};
export type ExecutionRoute = {
    version: 1; requestedModel: string; modelId?: string; modelName?: string;
    workflowId: string; workflowTitle?: string; sourceWorkflow?: string; nativeModel?: string; observedModel?: string;
    engine: "comfyui" | "tela" | "runninghub";
    scenario: "text" | "single" | "multi"; requestedScenario: "text" | "single" | "multi";
    referenceCount: number; inputMedia?: InputMedia; match: "llm" | "direct" | "scene" | "literal" | "soft" | "rule" | "default";
    confidence?: RouteConfidence;
    matchedTriggers?: string[]; reason?: string; resolverModel?: string;
};
/** id is the opaque identity of an execution, not necessarily a task or a log ID. */
export type CanvasBatch = {
    id: string; createdAt: string; queuePolicy?:"exclusive"; admission?:{state:string;expiresAt:number};
    segments: { key: string; label: string; model: string; dependsOn?: string; externalDependency?: {key:string;kind:"tail_frame"|"video"|"motion_context";label:string}; canvasState: string; canvasError?: string | null;
        attempts: {requestId:string;taskId?:string|null;hasTask?:boolean;status:string;progress?:number;error?:string|null;executor?:string;continuation?:Record<string,unknown>}[] }[];
};
export type RunSummary = {
    executionRoute?: ExecutionRoute;
    historicalOmni?: boolean;
    workflowPhase?: string;
    lifecyclePhase?: string;
    telaObservation?: "checking"|"archived";
    id: string; taskId: string | null; runtimeTaskId: string | null; logId: string | null;
    kind: string | null; status: RunStatus; progress: number | null; model: string | null;
    workflow: string | null; platform: string | null; prompt: string | null; error: string | null;
    createdAt: string; updatedAt: string; durationMs: number | null; logCount: number;
    previewOutputs: RunOutput[]; outputCount: number; canCancel: boolean; canReclaim: boolean;
};
type RuntimeTaskEvent = { id: number; taskId: string; type: string; payload: Record<string, unknown>; createdAt: string };
export type TaskDetail = TaskSummary & {
    createdAt?: string; updatedAt?: string;
    events?: RuntimeTaskEvent[]; longVideoRecovery?: Record<string, unknown>;
    preview?: { dataUrl: string; mime?: string; step?: number; total?: number; promptId?: string };
};
export type RunDetail = RunSummary & {
    batchContext?: {batchId:string;segmentKey:string;label:string;index:number;segmentCount:number};
    taskResolution?: RecordedResolution;
    /** The task-owned prompt, never a fallback from a linked generation log. */
    taskPrompt?: string | null;
    telaPreviewAvailable?: true;
    telaPreviewMode?: "enabled" | "disabled" | "inherited";
    /** Allowlisted final bridge JSON fields, with media payloads and secrets omitted. */
    requestParameters?: Record<string, unknown>;
    /** Read-only continuation summary (auto format, latent/video, Tela prefix trim) from this task's saved parameters. */
    continuation?: Record<string, unknown>;
    /** Consecutive-submission decision captured when this task was accepted. */
    canvasVideoStream?: { consecutive?: boolean; mode?: string };
    taskParameters?: Record<string, unknown>;
    submittedReferences?: GenerationLog["references"];
    task: TaskDetail | null;
    logs: GenerationLog[]; outputs: RunOutput[];
};
export type BatchListSummary = {
    batchId: string; segmentCount: number; modelLabel: string; completed: number; writtenBack: number;
    problems: number; cancelled: number; running: number; queued: number; awaitingWriteback: number; waiting: number;
    admission?: {state:string;expiresAt:number}; runIds: string[];
};
export type TaskListRow = RunSummary & { entryType?: "run"|"batch"; batch?: BatchListSummary };
export type GroupedRunEntry = (RunSummary & {entryType:"run"}) |
    {entryType:"batch";id:string;createdAt:string;status:RunStatus;progress:number;model:string|null;platform:string|null;batch:BatchListSummary};
export type BatchRunDetail = {batch:CanvasBatch;runs:RunSummary[]};
export type RunQuery = Record<string, string | number | undefined>;

export type GalleryOutputParameters = {
    source: "generation_log" | "task" | "unavailable";
    runId?: string;
    logId?: string;
    taskId?: string;
    workflow?: string;
    model?: string;
    parameters: Record<string, unknown>;
};

export type GalleryOutput = {
    id: string; kind: "image" | "video"; url: string; poster?: string;
    name: string; bytes: number; createdAt: string; durationMs: number | null;
};

export const api = {
    outputGallery: ({ kind, q, after }: { kind: "all" | GalleryOutput["kind"]; q?: string; after?: string | null }, signal?: AbortSignal) =>
        call<{ data: GalleryOutput[]; next: string | null }>(
            `/api/output-gallery?${new URLSearchParams({ kind, ...(q ? { q } : {}), ...(after ? { after } : {}) })}`, { signal }),
    outputGalleryParameters: (id: string, signal?: AbortSignal) =>
        call<GalleryOutputParameters>(`/api/output-gallery/${encodeURIComponent(id)}/parameters`, { signal }),
    deleteGalleryOutput: (id: string) =>
        call<{ deleted: true; id: string }>(`/api/output-gallery/${encodeURIComponent(id)}`, {
            method: "DELETE", body: JSON.stringify({ confirmId: id, permanent: true }),
        }),
    health: () =>
        call<{ ok: boolean; service?: string; comfyui: string; data_dir: string; media_dir?: string; started_at?: string; dist_mtime?: string | null; stale?: boolean; stats_max_scan_logs?: number }>("/health"),
    workflows: (options?: { imageInputCounts?: boolean }) => call<{ data: WorkflowSummary[] }>(
        options?.imageInputCounts ? "/api/workflows?imageInputCounts=1" : "/api/workflows",
    ),
    workflow: (name: string) => call<WorkflowDetail>(`/api/workflows/${encodeURIComponent(name)}`),
    telaWorkflows: () => call<{ data: TelaPreset[]; enabled: boolean }>("/api/tela-workflows"),
    telaCheckpoints: (signal?: AbortSignal, family?: "h3" | "magi2") => call<{
        data: string[]; loras: string[]; samplers: string[]; enabled: boolean; error?: string; stale?: boolean; observedAt?: string;
        sources?: { tela: { data: string[]; loras: string[] }; comfyui: { models: Array<{ name: string; path: string }>; loras: Array<{ name: string; path: string }>; root?: string; error?: string } };
    }>(`/api/tela-workflows/checkpoints${family ? `?family=${family}` : ""}`, { signal }),
    createTelaWorkflow: (payload: {family:"h3"|"magi2"; title:string; checkpoint:string; llm?:WorkflowLlmConfig}) =>
        call<{preset:TelaPreset;enabled:boolean}>("/api/tela-workflows",{method:"POST",body:JSON.stringify(payload)}),
    duplicateTelaWorkflow: (id: string, title?: string) => call<{ preset: TelaPreset; enabled: boolean }>(`/api/tela-workflows/${encodeURIComponent(id)}/duplicate`, { method: "POST", body: JSON.stringify({ title }) }),
    updateTelaWorkflow: (id: string, patch: { title?: string; checkpoint?: string; defaults?: TelaPresetDefaults; loras?: Array<{ file: string; strength: number }>; llm?: WorkflowLlmConfig }) =>
        call<{ preset: TelaPreset; enabled: boolean }>(`/api/tela-workflows/${encodeURIComponent(id)}`, {
            method: "PUT", body: JSON.stringify(patch),
        }),
    previewTelaLlm: (id: string, payload: { prompt: string; llm: WorkflowLlmConfig; defaults: TelaPresetDefaults; media: { images: number; videos: number; audios: number; firstFrame: number; lastFrame: number } }) =>
        call<{ report: { promptBefore: string; promptAfter: string; promptFormat?: string; model: string; ms: number; params: Record<string, unknown>; error?: string; notes?: string } | null }>(`/api/tela-workflows/${encodeURIComponent(id)}/llm/preview`, {method:"POST", body:JSON.stringify(payload)}),
    telaConversion: (name: string) => call<TelaConversion>(`/api/workflows/${encodeURIComponent(name)}/tela-conversion`),
    saveTelaConversion: (name: string, revision: string, checkpoint?: string) =>
        call<{ preset: TelaPreset; enabled: boolean }>(`/api/workflows/${encodeURIComponent(name)}/tela-conversion`, {
            method: "POST", body: JSON.stringify({ revision, checkpoint }),
        }),
    removeTelaWorkflow: (id: string) => call<{ ok: boolean }>(`/api/tela-workflows/${encodeURIComponent(id)}`, { method: "DELETE" }),
    /** 节点图布局（旁挂 .layout.json，不写 workflow 本体）。 */
    graphLayout: (name: string) => call<{ layout: Record<string, { x: number; y: number; w: number; h: number }> }>(`/api/workflows/${encodeURIComponent(name)}/layout`),
    saveGraphLayout: (name: string, layout: Record<string, { x: number; y: number; w: number; h: number }>) =>
        call<{ ok: boolean; count: number }>(`/api/workflows/${encodeURIComponent(name)}/layout`, { method: "PUT", body: JSON.stringify({ layout }) }),
    /** 节点图连线：列出 / 增删（写回 workflow，改执行语义）。 */
    graphLinks: (name: string) => call<{ links: Array<{ key: string; from: string; to: string; inputName: string }> }>(`/api/workflows/${encodeURIComponent(name)}/graph-links`),
    editGraphLink: (name: string, edit: { op: "add" | "remove"; from: string; to: string; inputName: string; fromSlot?: number }) =>
        call<{ ok?: boolean; links: Array<{ key: string; from: string; to: string; inputName: string }> }>(`/api/workflows/${encodeURIComponent(name)}/graph-links`, { method: "PUT", body: JSON.stringify({ edit }) }),
    /** 节点 widget 直改值：列出每个节点的标量输入（带 combo 选项）/ 改单个值写回工作流文件。 */
    graphNodeValues: (name: string) => call<{ values: Record<string, GraphNodeValueInput[]> }>(`/api/workflows/${encodeURIComponent(name)}/node-values`),
    editGraphNodeValue: (name: string, edit: { nodeId: string; inputName: string; value: string | number | boolean }) =>
        call<{ ok?: boolean; nodeId: string; inputName: string; value: string | number | boolean; values: GraphNodeValueInput[] }>(`/api/workflows/${encodeURIComponent(name)}/node-value`, { method: "PUT", body: JSON.stringify(edit) }),
    nodes: (name: string) => call<{ nodes: FlatNode[] }>(`/api/workflows/${encodeURIComponent(name)}/nodes`),
    upload: (name: string, workflow: unknown) => call<{ name: string }>("/api/workflows", { method: "POST", body: JSON.stringify({ name, workflow }) }),
    saveConfig: (name: string, config: WorkflowConfig) => call<{ name: string }>(`/api/workflows/${encodeURIComponent(name)}/config`, { method: "PUT", body: JSON.stringify(config) }),
    rename: (name: string, title: string) => call<{ name: string; title: string }>(`/api/workflows/${encodeURIComponent(name)}/title`, { method: "PUT", body: JSON.stringify({ title }) }),
    remove: (name: string) => call<{ ok: boolean }>(`/api/workflows/${encodeURIComponent(name)}`, { method: "DELETE" }),
    /** 复制工作流（图 + 字段配置 + 布局）到 custom/ 下；同名已占用时自动顺延 (2)(3)… */
    duplicateWorkflow: (name: string, options?: { name?: string; title?: string }) => call<{ name: string; title: string }>(`/api/workflows/${encodeURIComponent(name)}/duplicate`, { method: "POST", body: JSON.stringify(options ?? {}) }),
    /** ComfyUI 可直接 File→Load 的 UI 格式工作流。 */
    exportWorkflowUi: (name: string) => call<{ name: string; format: string; workflow: Record<string, unknown> }>(`/api/workflows/${encodeURIComponent(name)}/export?format=ui`),
    exportPackage: (name: string) => call<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(name)}/export?format=package`),
    syncFromComfy: (name: string) =>
        call<{ name: string; source: WorkflowSourceLink }>(`/api/workflows/${encodeURIComponent(name)}/sync-comfyui`, { method: "POST", body: JSON.stringify({}) }),
    syncCheck: () =>
        call<{ data: SyncCheckRow[]; counts: Record<string, number> }>("/api/workflows/sync-check", { method: "POST", body: JSON.stringify({}) }),
    syncApply: (names: string[]) =>
        call<{ results: Array<{ name: string; ok: boolean; error?: string }>; synced: number }>("/api/workflows/sync-apply", { method: "POST", body: JSON.stringify({ names }) }),
    setIgnoreSync: (name: string, ignore: boolean) =>
        call<{ ok: boolean; source?: WorkflowSourceLink }>(`/api/workflows/${encodeURIComponent(name)}/source`, { method: "PUT", body: JSON.stringify({ source: { ignoreSync: ignore } }) }),
    /** LoRA 管理：列可用文件 + 当前链。 */
    loras: (name: string) => call<{
        available: string[];
        current: Array<{ id: string; name: string; strength: number }>;
    }>(`/api/workflows/${encodeURIComponent(name)}/loras`),
    /** LoRA 管理：按槽位重建链（增/删/改权重）。 */
    setLoras: (name: string, slots: Array<{ name: string; strength: number }>) => call<{
        current: Array<{ id: string; name: string; strength: number }>;
    }>(`/api/workflows/${encodeURIComponent(name)}/loras`, { method: "PUT", body: JSON.stringify({ slots }) }),
    convertGraph: (workflow: unknown) =>
        call<{ workflow: Record<string, unknown>; uiWorkflow?: Record<string, unknown> }>("/api/workflows/convert-graph", {
            method: "POST",
            body: JSON.stringify({ workflow }),
        }),
    openInComfy: (name: string) =>
        call<{ ok: boolean; url?: string; file?: string; path?: string; written?: boolean; pushed?: boolean; pushError?: string; reason?: string; error?: string }>(
            `/api/workflows/${encodeURIComponent(name)}/open-in-comfyui`,
            { method: "POST", body: JSON.stringify({}) },
        ),
    standardFields: (name: string) =>
        call<StandardFieldCoverage>(`/api/workflows/${encodeURIComponent(name)}/standard-fields`),
    detectStandardFields: (name: string, apply: boolean) =>
        call<StandardFieldCoverage & { applied: boolean; proposals: Array<{ fieldId: string; role: string; confidence: number; reason: string }> }>(
            `/api/workflows/${encodeURIComponent(name)}/standard-fields/detect`,
            { method: "POST", body: JSON.stringify({ apply }) },
        ),
    fillStandardFields: (name: string) =>
        call<StandardFieldCoverage & { applied?: boolean; added: Array<{ id: string; role: string; node: string; input: string }> }>(
            `/api/workflows/${encodeURIComponent(name)}/standard-fields/fill`,
            { method: "POST", body: JSON.stringify({}) },
        ),
    saveStandardFields: (name: string, bindings: Record<string, string | null>) =>
        call<StandardFieldCoverage>(`/api/workflows/${encodeURIComponent(name)}/standard-fields`, { method: "PUT", body: JSON.stringify({ bindings }) }),
    run: (name: string, fields: Record<string, unknown>) => call<{ taskId: string }>(`/api/workflows/${encodeURIComponent(name)}/run`, { method: "POST", body: JSON.stringify({ fields }) }),
    task: (id: string) => call<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`),
    cancelTask: (id: string) => call<TaskSummary>(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" }),

    canvasBatches: (signal?:AbortSignal) => call<{data:CanvasBatch[];admission?:{owner:string|null;expiresAt:number|null;waiting:number}}>("/api/canvas-video-batches",{signal}),
    runs: (filter: RunQuery = {}, signal?: AbortSignal) => {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(filter)) {
            if (value !== undefined && value !== "") query.set(key, String(value));
        }
        return call<{ data: RunSummary[]; total: number; limit: number; offset: number }>(`/api/runs?${query}`, { signal });
    },
    groupedRuns: (filter: RunQuery = {}, signal?: AbortSignal) => {
        const query = new URLSearchParams({group:"batch"});
        for (const [key, value] of Object.entries(filter)) if (value !== undefined && value !== "") query.set(key,String(value));
        return call<{data:GroupedRunEntry[];total:number;limit:number;offset:number}>(`/api/runs?${query}`,{signal});
    },
    batchRunDetail: (id:string,signal?:AbortSignal) => call<BatchRunDetail>(`/api/runs/${encodeURIComponent(id)}`,{signal}),
    runDetail: (id: string, signal?: AbortSignal) => call<RunDetail>(`/api/runs/${encodeURIComponent(id)}`, { signal }),
    telaPreview: async (id: string, signal: AbortSignal) => {
        const token = getToken();
        const response = await fetch(`/v1/videos/${encodeURIComponent(id)}/preview`, {
            signal, cache: "no-store",
            headers: token ? { authorization: `Bearer ${token}` } : {},
        });
        if (response.status === 404) return null;
        if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/png") {
            await response.body?.cancel().catch(() => {});
            throw new Error("暂时读不到预览帧");
        }
        return { image: await response.blob(), step: response.headers.get("x-tela-preview-step"),
            total: response.headers.get("x-tela-preview-steps"), seq: response.headers.get("x-tela-preview-seq") };
    },
    runtimeRunCounts: (signal?: AbortSignal) => call<{running:number;queued:number;reconciling:number;archiveFailed:number;failed:number}>("/api/runs/counts", {signal}),
    runsSummary: (signal?: AbortSignal) => call<{ data: LogSummary[]; platforms: string[] }>("/api/runs/summary", { signal }),
    removeRunLogs: (ids: string[]) => call<{ removed: number }>("/api/runs/logs", { method: "DELETE", body: JSON.stringify({ ids }) }),
    reclaimTask: (id: string) => call<TaskSummary & { reclaim: { status: "running" | "noop" } }>(`/api/tasks/${encodeURIComponent(id)}/reclaim`, { method: "POST" }),

    localEngineLog: (name: LocalEngineName, revision: string, signal: AbortSignal) =>
        call<LocalEngineLogTail>(`/api/local-engines/${name}/logs?revision=${encodeURIComponent(revision)}`, { cache: "no-store", signal }),
    openEngineTerminal: (name: LocalEngineName) => call<{ opened: boolean }>(`/api/local-engines/${name}/terminal`, { method: "POST", body: "{}" }),
    localEngines: (signal?: AbortSignal) => call<{ data: LocalEngineStatus[]; calls: CustomCallsProfile; callsHandoff: LocalEngineCallsHandoff }>("/api/local-engines", {signal}),
    checkLocalEngineUpdate: (name: LocalEngineName) => requestLocalEngineUpdate(name),
    applyLocalEngineUpdate: (name: LocalEngineName, checked: CheckedVersions) => requestLocalEngineUpdate(name, checked),
    localEngineUpdateProgress,
    saveLocalEngineSettings: (name: LocalEngineName, profile: LocalEngineProfile) =>
        call<LocalEngineStatus>(`/api/local-engines/${name}/settings`, { method: "PUT", body: JSON.stringify(profile) }),
    saveLocalEngineCalls: (calls: CustomCallsProfile) =>
        call<{ calls: CustomCallsProfile; callsHandoff: LocalEngineCallsHandoff }>("/api/local-engines/calls", { method: "PUT", body: JSON.stringify(calls) }),
    stopLocalEngine: (name: LocalEngineName, instanceId: string, force = false) =>
        call<LocalEngineStatus>(`/api/local-engines/${name}/stop`, { method: "POST", body: JSON.stringify(force ? { instanceId, force: true } : { instanceId }) }),
    restartLocalEngine: (name: LocalEngineName, instanceId?: string, force = false) =>
        call<LocalEngineStatus>(`/api/local-engines/${name}/restart`, { method: "POST", body: JSON.stringify({ ...(instanceId ? { instanceId } : {}), ...(force ? { force: true } : {}) }) }),
    previewManualStop: (name: LocalEngineName) => call<{confirmationId:string; managed:boolean; busy:boolean; base:string}>(
        `/api/local-engines/${name}/manual-stop-preview`, {method:"POST",body:"{}"}),
    confirmManualStop: (name: LocalEngineName, confirmationId:string) => call<{stopped:boolean; interruptedJobs:number}>(
        `/api/local-engines/${name}/manual-stop`, {method:"POST",body:JSON.stringify({confirmationId})}),

    confirmLocalEngineReturn: (pendingReturnId: string) =>
        call<{ calls: CustomCallsProfile; callsHandoff: LocalEngineCallsHandoff }>("/api/local-engines/calls/confirm-return", { method: "POST", body: JSON.stringify({ pendingReturnId }) }),
    startLocalEngine: (name: LocalEngineName) =>
        call<LocalEngineStatus>(`/api/local-engines/${name}/start`, { method: "POST" }),
    instances: (probe = false) => call<{ data: ComfyInstance[]; comfyUrl: string }>(`/api/instances?probe=${probe ? "1" : "0"}`),
    addInstance: (url: string, root: string) => call<{ url: string }>("/api/instances", { method: "POST", body: JSON.stringify({ url, root }) }),
    setInstanceRoot: (url: string, root: string) => call<{ url: string; root: string | null }>("/api/instances/root", { method: "PUT", body: JSON.stringify({ url, root }) }),
    removeInstance: (url: string) => call<{ ok: boolean }>(`/api/instances?url=${encodeURIComponent(url)}`, { method: "DELETE" }),

    stats: (filter: Record<string, string | undefined> = {}) => {
        const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== undefined && value !== "") as Array<[string, string]>).toString();
        return call<WorkflowStatsResponse>(`/api/stats/workflows${query ? `?${query}` : ""}`);
    },
    runCounts: () => call<{ data: Array<{ model: string; runs: number }> }>("/api/stats/runs"),
    statsRouting: (filter: Record<string, string | undefined> = {}) => {
        const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== undefined && value !== "") as Array<[string, string]>).toString();
        return call<RoutingStatsResponse>(`/api/stats/routing${query ? `?${query}` : ""}`);
    },
    statsParams: (filter: Record<string, string | undefined> = {}) => {
        const query = new URLSearchParams(Object.entries(filter).filter(([, value]) => value !== undefined && value !== "") as Array<[string, string]>).toString();
        return call<{ data: StandardParamOption[] }>(`/api/stats/params${query ? `?${query}` : ""}`);
    },
    models: (capability?: string) => call<{ data: EngineModel[] }>(`/api/models${capability ? `?capability=${capability}` : ""}`),
    saveModel: (id: string, patch: Partial<Pick<EngineModel, "name" | "exposed" | "description" | "tags" | "capability" | "workflows" | "routing" | "params" | "omni">>) =>
        call<EngineModel>(`/api/models/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(patch) }),
    createModel: (payload: { name: string; workflows: string[]; capability?: ModelCapability; routing?: Partial<Record<InputScenario, string>>; params?: Partial<Record<InputScenario, Record<string, unknown>>>; exposed?: boolean; description?: string; origin?: "omni"; omni?: OmniConfig }) =>
        call<EngineModel>("/api/models", { method: "POST", body: JSON.stringify(payload) }),
    analyzeOmni: (payload: { workflows?: string[]; hint?: string; model?: string; capability?: ModelCapability; reasoningEffort?: string }) =>
        call<{ recommendations: OmniCandidate[]; indexPrompt: string; llm: { model: string; ms: number; error?: string }; scope?: { capability: string | null; requested: number; matched: number } }>("/api/models/omni/analyze", { method: "POST", body: JSON.stringify(payload) }),
    routeOmni: (payload: { prompt: string; scenario: InputScenario; inputMedia?: InputMedia; candidates: OmniCandidate[]; defaultByScenario?: Partial<Record<InputScenario, string>>; model?: string; reasoningEffort?: string; routeRule?: string }) =>
        call<OmniPreview>("/api/models/omni/route-preview", { method: "POST", body: JSON.stringify(payload) }),
    /** 索引体检：只读检查候选覆盖/默认工作流/触发词重复，返回问题清单与补齐建议 */
    diagnoseOmni: (payload: { modelId?: string; candidates?: OmniCandidate[]; defaultByScenario?: Partial<Record<InputScenario, string>>; indexPrompt?: string; routeRule?: string }) =>
        call<OmniIndexDiagnosis>("/api/models/omni/diagnose", { method: "POST", body: JSON.stringify(payload) }),
    deleteModel: (id: string) => call<{ ok: boolean }>(`/api/models/${encodeURIComponent(id)}`, { method: "DELETE" }),
    duplicateModel: (id: string) => call<EngineModel>(`/api/models/${encodeURIComponent(id)}/duplicate`, { method: "POST", body: JSON.stringify({}) }),

    /** 风格配方库：按底模 id 隔离（publicModel().id = name）。 */
    styleRecipes: (baseModelId?: string) =>
        call<{ data: StyleRecipe[] }>(`/api/style-recipes${baseModelId ? `?baseModelId=${encodeURIComponent(baseModelId)}` : ""}`),
    saveStyleRecipe: (recipe: { id?: string; label: string; baseModelId: string; loraSlots: Array<{ name: string; strength: number }> }) =>
        call<StyleRecipe>("/api/style-recipes", { method: "POST", body: JSON.stringify(recipe) }),
    deleteStyleRecipe: (id: string) =>
        call<{ ok: boolean; id: string }>(`/api/style-recipes/${encodeURIComponent(id)}`, { method: "DELETE" }),
    runninghub: () => call<{ config: RunningHubConfigView; status: Record<string, unknown>; session: RunningHubSession }>("/api/runninghub"),
    saveRunningHub: (config: Partial<RunningHubConfigView>) => call<{ config: RunningHubConfigView; status: Record<string, unknown> }>("/api/runninghub/config", { method: "PUT", body: JSON.stringify(config) }),
    runningHubSession: (action: "import" | { token: string } | "disconnect", site?: string) =>
        action === "disconnect"
            ? call<RunningHubSession>(`/api/runninghub/session${site ? `?site=${site}` : ""}`, { method: "DELETE" })
            : call<RunningHubSession>("/api/runninghub/session", { method: "POST", body: JSON.stringify(action === "import" ? { import: true, site } : { token: action.token, site }) }),
    runningHubProfiles: () => call<{ data: RunningHubProfile[] }>("/api/runninghub/profiles"),
    saveRunningHubProfile: (profile: RunningHubProfile) => call<RunningHubProfile>("/api/runninghub/profiles", { method: "PUT", body: JSON.stringify(profile) }),
    removeRunningHubProfile: (id: string) => call<{ ok: boolean }>(`/api/runninghub/profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
    publishRunningHub: (workflow: string, site?: string) => call<Record<string, unknown>>("/api/runninghub/publish", { method: "POST", body: JSON.stringify({ workflow, site }) }),
    applyRunningHubFields: (id: string, workflow: string) => call<RunningHubProfile>(`/api/runninghub/profiles/${encodeURIComponent(id)}/apply-fields`, { method: "POST", body: JSON.stringify({ workflow }) }),
    uploadMedia: async (file: File) => {
        const token = getToken();
        const response = await fetch("/api/media", {
            method: "POST",
            body: file,
            headers: { "x-filename": encodeURIComponent(file.name), ...(file.type ? { "content-type": file.type } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        });
        const text = await response.text();
        const parsed = text ? JSON.parse(text) : {};
        if (!response.ok) throw new ApiError(parsed?.error?.message ?? `HTTP ${response.status}`, response.status);
        return parsed as { storageKey: string; url: string; filename: string; mimeType: string; bytes: number };
    },
    /** 试用页要用「客户端看到的」模型列表，所以直接打 /v1/models，不走 /api/models。 */
    exposedModels: () => call<{ object: string; data: ExposedModel[] }>("/v1/models"),
    exposedModelDetail: (id: string) => call<ExposedModelDetail>(`/v1/models/${encodeURIComponent(id)}`),
    llmState: () => call<{ settings: { defaultModel: string; timeoutMs: number; reasoningEffort: string; omniAnalyzePrompt?: string; omniIndexPrompt?: string; omniRoutePrompt?: string }; defaults: { analyze: string; index: string; route: string }; models: Array<{ id: string; qualifiedId: string; channel: string }> }>("/api/llm"),
    saveLlmSettings: (payload: { defaultModel?: string; timeoutMs?: number; reasoningEffort?: string; omniAnalyzePrompt?: string | null; omniIndexPrompt?: string | null; omniRoutePrompt?: string | null }) =>
        call<{ defaultModel: string; timeoutMs: number; reasoningEffort: string }>("/api/llm", { method: "PUT", body: JSON.stringify(payload) }),
    llmPreview: (name: string, payload: { prompt: string; model?: string }) =>
        call<{ compiled: LlmCompileResult; paramsByDisplayName?: Record<string, unknown> }>(`/api/workflows/${encodeURIComponent(name)}/llm/preview`, { method: "POST", body: JSON.stringify(payload) }),
    llmFields: (name: string, payload: { model?: string; apply?: boolean; maxFields?: number }) =>
        call<{ fields: LlmFieldSuggestion[]; applied?: boolean; added?: number; fieldCount?: number; llm: { model: string; ms: number; error?: string } | null }>(
            `/api/workflows/${encodeURIComponent(name)}/llm/fields`,
            { method: "POST", body: JSON.stringify(payload) },
        ),
    textChannels: () => call<{ data: TextChannel[] }>("/api/text-channels"),
    createTextChannel: (payload: { name: string; baseUrl: string; apiKey?: string; models?: string[]; reasoningEffort?: string | null; reasoningOffStyle?: string | null; modelReasoning?: Record<string, string> | null; headers?: Record<string, string> | null }) =>
        call<{ channel: TextChannel; modelsError: string | null }>("/api/text-channels", { method: "POST", body: JSON.stringify(payload) }),
    updateTextChannel: (id: string, payload: Partial<{ name: string; baseUrl: string; apiKey?: string | null; models: string[]; availableModels: string[]; reasoningEffort: string | null; reasoningOffStyle: string | null; modelReasoning: Record<string, string> | null; headers: Record<string, string> | null; enabled: boolean }>) =>
        call<{ channel: TextChannel }>(`/api/text-channels/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(payload) }),
    deleteTextChannel: (id: string) => call<{ ok: true }>(`/api/text-channels/${encodeURIComponent(id)}`, { method: "DELETE" }),
    refreshTextChannelModels: (id: string) =>
        call<{ channel: TextChannel; models: string[] }>(`/api/text-channels/${encodeURIComponent(id)}/models`, { method: "POST" }),
    testTextChannel: (id: string, payload: { model?: string; message?: string }) =>
        call<TextChannelTestResult>(`/api/text-channels/${encodeURIComponent(id)}/test`, { method: "POST", body: JSON.stringify(payload) }),
    debugState: () => call<DebugState & { logPath: string; total: number; recent: DebugLogEntry[] }>("/api/debug"),
    setDebug: (patch: { enabled?: boolean; delayMs?: number }) => call<DebugState>("/api/debug", { method: "PUT", body: JSON.stringify(patch) }),
    debugLogs: (limit = 200) => call<{ data: DebugLogEntry[]; total: number; path: string }>(`/api/debug/logs?limit=${limit}`),
    clearDebugLogs: () => call<{ ok: true }>("/api/debug/logs", { method: "DELETE" }),
    debugPreview: (kind: "image" | "video" | "audio") => call<{ file: { url: string; mimeType: string; bytes: number } }>("/api/debug/preview", { method: "POST", body: JSON.stringify({ kind }) }),
    settingsState: () => call<{
        values: {
            "comfyui.localRootDir": string;
            "comfyui.releaseBeforeRepeat": boolean;
            "text.exposeModels": boolean;
            "comfy.offlineGraceMs": number;
            "comfy.offlinePollMs": number;
            "comfy.submitAttempts": number;
            "comfy.submitRetryMs": number;
            "comfy.stallTimeoutMs": number;
            "stats.maxScanLogs": number;
            "data.retention.logDays": number;
            "data.retention.eventDays": number;
        };
        diagnostics: {
            comfyuiUrl: string;
            localStagingReady: boolean;
            localInputDir: string;
            dataDir: string;
        };
    }>("/api/settings"),
    saveSettings: (payload: Partial<{
        "comfyui.localRootDir": string;
        "comfyui.releaseBeforeRepeat": boolean;
        "text.exposeModels": boolean;
        "comfy.offlineGraceMs": number;
        "comfy.offlinePollMs": number;
        "comfy.submitAttempts": number;
        "comfy.submitRetryMs": number;
        "comfy.stallTimeoutMs": number;
        "stats.maxScanLogs": number;
    }>) => call<{
        applied: Record<string, unknown>;
        values: { "comfyui.localRootDir": string; "comfyui.releaseBeforeRepeat": boolean; "text.exposeModels": boolean; "comfy.offlineGraceMs": number; "comfy.offlinePollMs": number; "comfy.submitAttempts": number; "comfy.submitRetryMs": number; "comfy.stallTimeoutMs": number; "stats.maxScanLogs": number; "data.retention.logDays": number; "data.retention.eventDays": number };
    }>("/api/settings", { method: "PUT", body: JSON.stringify(payload) }),
    localComfyWorkflows: () => call<{ data: Array<{ instance: string; relativePath: string; name: string; bytes: number; modifiedAt: number; ui: boolean }> }>("/api/comfyui/local-workflows"),
    importComfyui: (instance: string, relativePath: string) => call<{ name: string }>("/api/workflows/import-comfyui", { method: "POST", body: JSON.stringify({ instance, relativePath }) }),
    importPackage: (name: string, workflowPackage: unknown) => call<{ name: string }>("/api/workflows/import", { method: "POST", body: JSON.stringify({ name, package: workflowPackage }) }),
    refreshRunningHubGraph: (id: string) => call<RunningHubProfile>(`/api/runninghub/profiles/${encodeURIComponent(id)}/graph`),
    inspectRunningHub: (workflowId: string, site?: string) => call<Record<string, unknown>>("/api/runninghub/inspect", { method: "POST", body: JSON.stringify({ workflowId, site }) }),
};

