import { gpuCapacityGiB, modelLaunchPlan, resolveLaunchModels, telaQuantConflict, type ModelLaunchPlan, type LaunchModel } from "./model-launch-plan.js";
import { isProvisionWaiting } from "../runtime/provision-admission.js";
import { engineConsoleTail, nativeConsoleSpec, openNativeConsole } from "./local-engine-console.js";
import { randomUUID } from "node:crypto";
import { manualStopControl, ManualStopError } from "./manual-engine-stop.js";
import { identifyLocalEngine, stopLocalEngine } from "./external-engine-stop.js";
import { beginManualJobStop } from "./manual-engine-stop-jobs.js";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, constants, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isExplicitRemoteEngine } from "../runtime/manual-stop-fence.js";
import { BatchHolds } from "./local-engine-batch-holds.js";
import { CanvasVideoStream } from "./canvas-video-stream.js";
import { EngineTurns } from "./local-engine-turns.js";
import path from "node:path";

import type { Engine } from "./engine.js";
import {issuePrivateTelaKey, readPrivateTelaKey, forgetPrivateTelaKey} from "./managed-tela-identity.js";
import type {ManagedTelaStop} from "../runtime/tela-h3.js";
import { localEngineUpdate, updateResult, type UpdateDependencies, type UpdatePair, type UpdateProgressEvent, type UpdateProgressPhase } from "./local-engine-updates.js";
import type { ApiResult } from "./workflow-api.js";
import type { ProvisionNotify } from "../contracts.js";
import { createCustomCalls, defaultCustomCalls, UnknownHandoffError, type CallSpec, type CustomCallRecord, type CustomCalls } from "./custom-calls.js";
import { createStrataReturnVerifier } from "./strata-return-verifier.js";
import { TELA_TASK_KIND } from "../runtime/tela-h3.js";
import { withSharedTelaBudgetArgs } from "../runtime/tela-budget.js";
type JsonResult = Extract<ApiResult, { body: unknown }>; 

type Driver = "comfyui" | "tela";
type Attention = "auto" | "sage" | "pytorch";
type Profile = { attention?: Attention; reserveVramGb?: number | null; device: number | null; vram: "auto" | "low" | "high" | "none"; idleUnload: number | null; calls?: CustomCalls };
type Phase = "disabled" | "offline" | "starting" | "online" | "stopping" | "unreachable" | "failed";
type Destination = { base: string; port: number };
type State = { launchPlan?: ModelLaunchPlan; launchFamily?: "h3" | "magi2"; port?: number; base?: string; instanceId?: string; child?: ChildProcess; pending?: Promise<void>;
    startedAt?: number; error?: string; uses: number; waiting: number; evicted?: boolean; stopping?: boolean; stopLock?: "manual" | "coordination" | "handoff" | "cancel"; stopRequestedBy?: "manual" | "coordination" | "handoff" | "cancel"; privateInstance?: string; exitUnproven?: boolean; seenOnline?: boolean; cancelled?: boolean; stoppingSince?: number; updating?: boolean; updatePort?: number; manualStopActive?: boolean; stopEpoch?: AbortController };
const handoffs = new WeakMap<Engine, ReturnType<typeof createCustomCalls>>();
const pendingReturnKey = "local-engines.tela-pending-return";
const pendingReturnStartedAtKey = "local-engines.tela-pending-return-at";
type ReadinessFlight = { promise: Promise<void>; controller: AbortController; subscribers: Set<ProvisionNotify>; waiters: number };
type UpdateProgressSnapshot = { driver: Driver; active: boolean; phase: UpdateProgressPhase | "idle"; label: string; percent?: number; receivedBytes?: number; totalBytes?: number; startedAt?: string; updatedAt?: string; history?: UpdateProgressEvent[] };
type Slots = Record<Driver, State> & { flights: Map<string, ReadinessFlight>; admissions: number; unclassified: number; lane: EngineTurns; telaSubmissionTurn: EngineTurns; onDrained: Set<() => void>; batchHolds: BatchHolds; canvasVideoStream: CanvasVideoStream; updateProgress: Record<Driver, UpdateProgressSnapshot> };
const engineSlots = new WeakMap<Engine, Slots>();
// This documented server address is a read-only discovery hint, never a launch or dispatch target.
const defaultTelaBase = "http://127.0.0.1:8765";
const defaults: Profile = { device: null, vram: "auto", idleUnload: null };
const callsKey = "local-engines.calls";

export class LaunchError extends Error {
    constructor(readonly status: number, message: string, readonly code = "local_engine_start_failed") { super(message); }
}
const errorResult = (status: number, message: string, code?: string): JsonResult => ({ status, body: { error: { message, ...(code ? { code } : {}) } } });

// A managed child that dies within seconds of spawn is almost always an environment or
// bootstrap failure (e.g. a foreign site-packages PIL). Persist a short, path-sanitized
// summary alongside the exit code so the panel still explains it after a gateway restart.
const bootFailureKey = (driver: Driver) => `local-engines.boot-failure.${driver}`;
type BootFailureRecord = { at: string; base: string; code: number | null; signal: string | null; codeHex?: string; uptimeMs: number; message: string; summary?: string };
function bootLogSummary(logFile: string): string | undefined {
    try {
        const lines = readFileSync(logFile, "utf8").slice(-16_384).split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
            const match = /^([A-Za-z_][\w.]*(?:Error|Exception): .+)$/.exec(lines[i].trim());
            if (match) return match[1].replace(/[A-Za-z]:\\(?:[^)\r\n]*)/g, "<path>").slice(0, 220);
        }
    } catch { /* 日志不可读时只保留退出码 */ }
    return undefined;
}

// Windows recycles PIDs quickly. A stale managed-child PID can belong to an unrelated
// process (e.g. Vite/node), so PID liveness alone must never be read as "old engine alive".
type PidIdentity = { probed: true; executable: string | null } | { probed: false };
async function inspectWindowsPid(pid: number): Promise<PidIdentity> {
    if (process.platform !== "win32") return { probed: false };
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; `
        + `if ($null -eq $p) { 'MISSING' } else { 'OK|' + [string]$p.ExecutablePath }`;
    return new Promise((resolve) => {
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
            { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        let out = "", done = false;
        const timer = setTimeout(() => { done = true; child.kill(); resolve({ probed: false }); }, 5000);
        child.stdout?.on("data", chunk => { out += chunk.toString(); });
        child.once("error", () => { if (!done) { done = true; clearTimeout(timer); resolve({ probed: false }); } });
        child.once("close", () => {
            if (done) return;
            done = true; clearTimeout(timer);
            const text = out.trim();
            if (text === "MISSING") resolve({ probed: true, executable: null });
            else if (text.startsWith("OK|")) resolve({ probed: true, executable: text.slice(3).trim() || null });
            else resolve({ probed: false });
        });
    });
}

function parseCallSpec(input: unknown, which: string): CallSpec {
    const source = input as Record<string, unknown>;
    if (!source || typeof source !== "object" || Array.isArray(source)) throw new LaunchError(400, `${which} 调用必须是对象`);
    if (Object.keys(source).some((key) => !["method", "url", "timeoutMs"].includes(key))) throw new LaunchError(400, `${which} 调用包含不支持的参数`);
    const { method = "POST", url, timeoutMs } = source;
    if (!["GET", "POST"].includes(method as string)) throw new LaunchError(400, `${which} 调用方法只支持 GET 或 POST`);
    if (typeof url !== "string") throw new LaunchError(400, `${which} 调用缺少地址`);
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new LaunchError(400, `${which} 调用地址无效`); }
    if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.hash
        || !["127.0.0.1", "localhost"].includes(parsed.hostname)) {
        throw new LaunchError(400, `${which} 调用地址必须是同机回环 HTTP 地址（可带查询参数）`);
    }
    if (timeoutMs !== undefined && !(typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 600_000)) {
        throw new LaunchError(400, `${which} 调用超时无效（100-600000 毫秒）`);
    }
    return { method: method as CallSpec["method"], url, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

function parseCalls(input: unknown): CustomCalls {
    const source = (input === undefined || input === null ? {} : input) as Record<string, unknown>;
    if (typeof source !== "object" || Array.isArray(source)) throw new LaunchError(400, "自定义调用设置必须是对象");
    if (Object.keys(source).some((key) => !["enabled", "before", "after"].includes(key))) throw new LaunchError(400, "自定义调用设置包含不支持的参数");
    const { enabled = defaultCustomCalls.enabled, before, after } = source;
    if (typeof enabled !== "boolean") throw new LaunchError(400, "自定义调用开关无效");
    const parsedBefore = before === undefined ? undefined : parseCallSpec(before, "before");
    const parsedAfter = after === undefined ? undefined : parseCallSpec(after, "after");
    if (enabled && !parsedBefore && !parsedAfter) throw new LaunchError(400, "启用自定义调用时必须至少配置 before 或 after");
    return { enabled, ...(parsedBefore ? { before: parsedBefore } : {}), ...(parsedAfter ? { after: parsedAfter } : {}) };
}

function parseProfile(driver: Driver, input: Record<string, unknown>): Profile {
    const { device = null, vram = "auto", idleUnload = null, attention = "auto", reserveVramGb = null } = input;
    const allowed = driver === "comfyui" ? ["device", "vram", "attention", "reserveVramGb"] : ["device", "idleUnload", "calls"];
    if (Object.keys(input).some((key) => !allowed.includes(key))) throw new LaunchError(400, "包含不支持的启动参数");
    const integer = (x: unknown, max: number) => x === null || (typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max);
    if (!integer(device, 255) || !integer(idleUnload, 86_400) || !["auto", "low", "high", "none"].includes(vram as string)) {
        throw new LaunchError(400, "GPU 编号、显存模式或空闲卸载秒数无效");
    }
    if (driver === "comfyui" && (!(typeof attention === "string" && ["auto", "sage", "pytorch"].includes(attention))
        || !(reserveVramGb === null || typeof reserveVramGb === "number" && Number.isFinite(reserveVramGb) && reserveVramGb >= 0 && reserveVramGb <= 128))) {
        throw new LaunchError(400, "注意力后端或预留显存无效");
    }
    return { device, vram, idleUnload, ...(driver === "comfyui" ? { attention, reserveVramGb } : {}), ...(driver === "tela" && input.calls !== undefined ? { calls: parseCalls(input.calls) } : {}) } as Profile;
}

function targetOf(raw: string | undefined, driver: Driver) {
    if (!raw) return null;
    try {
        const u = new URL(raw);
        if (u.protocol !== "http:" || u.username || u.password || u.search || u.hash || !["127.0.0.1", "localhost"].includes(u.hostname)
            || !(driver === "tela" ? /^\/(?:v1\/?)?$/.test(u.pathname) : u.pathname === "/")) return null;
        return { base: `http://${u.hostname}:${u.port || "80"}`, port: Number(u.port || 80) };
    } catch { return null; }
}

const queueCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type EngineResources = { observedAt: string; ramTotalBytes?: number; ramFreeBytes?: number; devices: Array<{ index: number; vramTotalBytes?: number; vramFreeBytes?: number; torchVramTotalBytes?: number; torchVramFreeBytes?: number }> };
const byteCount = (v: unknown): number | undefined => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
function observedResources(system: Record<string, unknown>, devices: unknown[]): EngineResources {
    return { observedAt: new Date().toISOString(), ramTotalBytes: byteCount(system.ram_total), ramFreeBytes: byteCount(system.ram_free),
        devices: devices.flatMap((value, index) => {
            if (!value || typeof value !== "object") return [];
            const row = value as Record<string, unknown>;
            const vramTotalBytes = byteCount(row.vram_total), vramFreeBytes = byteCount(row.vram_free);
            const torchVramTotalBytes = byteCount(row.torch_vram_total), torchVramFreeBytes = byteCount(row.torch_vram_free);
            if ([vramTotalBytes, vramFreeBytes, torchVramTotalBytes, torchVramFreeBytes].every(v=>v===undefined)) return [];
            return [{ index: byteCount(row.index) ?? index, vramTotalBytes, vramFreeBytes, torchVramTotalBytes, torchVramFreeBytes }];
        }) };
}
type Health = { resources?: EngineResources; attentionRequested?: Attention | "other"; phase: "online" | "starting" | "stopping"; idle?: boolean };
type ProbeOptions = { signal?: AbortSignal; discovering?: boolean; timeoutMs?: number; headers?: HeadersInit };
async function observeHealth(base: string, driver: Driver, opts: ProbeOptions = {}): Promise<Health | null> {
    const { signal, discovering, timeoutMs = 900, headers } = opts;
    try {
        const response = await fetch(base + (driver === "tela" ? "/health" : "/system_stats"), {
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), redirect: "error", headers,
        });
        if (!response.ok) { await response.body?.cancel(); return null; }
        const body = await response.json();
        if (driver === "tela") {
            if (body?.ok !== true || typeof body.ready !== "boolean") return null;
            const knownQueue = queueCount(body.jobs_queued) && queueCount(body.jobs_in_progress);
            const idle = body.ready && knownQueue ? body.jobs_queued === 0 && body.jobs_in_progress === 0 : undefined;
            if (discovering && !knownQueue) return null;
            return { phase: body.status === "draining" ? "stopping" : body.ready ? "online" : "starting", idle };
        }
        if (!body?.system || !Array.isArray(body.devices)) return null;
        // Never return argv/paths/credentials to the UI; report only observed flag status.
        const argv = body.system.argv;
        const attentionRequested = Array.isArray(argv) ? (
            argv.includes("--use-sage-attention") ? "sage" :
            argv.includes("--use-pytorch-cross-attention") ? "pytorch" :
            argv.some((arg: unknown) => typeof arg === "string" && /^--use-(?:split-cross-attention|quad-cross-attention|flash-attention|ck-attention)$/.test(arg)) ? "other" : "auto"
        ) : undefined;
        return { phase: "online", ...(attentionRequested ? { attentionRequested } : {}), resources: observedResources(body.system, body.devices) };
    } catch { return null; }
}
const probe = async (base: string, driver: Driver, opts?: ProbeOptions) => (await observeHealth(base, driver, opts))?.phase ?? null;

/** Queue observations are conservative: missing/ill-typed data never authorizes exit. */
async function idleQueue(destination: Destination, driver: Driver): Promise<boolean | null> {
    if (driver === "tela") return (await observeHealth(destination.base, driver))?.idle ?? null;
    try {
        const response = await fetch(destination.base + "/queue", {
            signal: AbortSignal.timeout(1000), redirect: "error",
        });
        if (!response.ok) { await response.body?.cancel(); return null; }
        const body = await response.json();
        return Array.isArray(body?.queue_running) && Array.isArray(body?.queue_pending)
            ? body.queue_running.length === 0 && body.queue_pending.length === 0 : null;
    } catch { return null; }
}

async function occupied(port: number, host = "127.0.0.1"): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.connect(port, host);
        const done = (value: boolean) => { socket.destroy(); resolve(value); };
        socket.once("connect", () => done(true));
        socket.once("error", (error: NodeJS.ErrnoException) => done(!["ECONNREFUSED", "EAFNOSUPPORT", "ENETUNREACH", "EADDRNOTAVAIL"].includes(error.code ?? "")));
        socket.setTimeout(800, () => done(true)); // Unknown ownership: never start a competing process.
    });
}

function launchPortOccupied(destination: Destination) {
    return occupied(destination.port).then(inUse => inUse || (new URL(destination.base).hostname === "localhost" && occupied(destination.port, "::1")));
}

export function configuredCommand(driver: Driver, profile: Profile, port: number, env: NodeJS.ProcessEnv, plan?: ModelLaunchPlan, launchFamily?: "h3" | "magi2") {
    const effective = { ...profile, ...(driver === "comfyui" && plan && profile.vram === "auto" ? {vram: plan.vram ?? "auto", reserveVramGb: profile.reserveVramGb ?? plan.reserveVramGb} : {}) };
    const prefix = `COMFYUI2API_LAUNCH_${driver.toUpperCase()}`;
    const executable = env[prefix + "_EXE"]?.trim();
    const root = env.COMFYUI2API_LAUNCH_COMFYUI_ROOT?.trim();
    if (!executable) throw new LaunchError(409, `服务进程中未设置 ${prefix}_EXE`);
    if (!path.isAbsolute(executable)) throw new LaunchError(409, `${prefix}_EXE 必须是可执行文件的绝对路径`);
    if (driver === "comfyui" && (!root || !path.isAbsolute(root))) {
        throw new LaunchError(409, "请在服务进程中设置 COMFYUI2API_LAUNCH_COMFYUI_ROOT，指向包含 main.py 的目录（绝对路径）");
    }
    if (process.platform === "win32" && path.extname(executable).toLowerCase() !== ".exe") {
        throw new LaunchError(409, "Windows 只支持直接启动 .exe，不运行批处理或脚本外壳");
    }
    // A single Tela endpoint can serve both H3 and MAGI-2 by restarting with the
    // family-specific launch arguments; fall back to the generic args when unset.
    const familyArgsKey = driver === "tela" && launchFamily
        ? `COMFYUI2API_LAUNCH_TELA_${launchFamily === "magi2" ? "MAGI2" : "H3"}_ARGS` : "";
    const argsEnv = (familyArgsKey && env[familyArgsKey] !== undefined ? env[familyArgsKey] : env[prefix + "_ARGS"]) || "[]";
    let extra: unknown;
    try { extra = JSON.parse(argsEnv); } catch { throw new LaunchError(409, "服务端附加参数必须是 JSON 字符串数组"); }
    if (!Array.isArray(extra) || extra.some((v) => typeof v !== "string" || v.includes("\0") || v === "--" || /^--(?:listen|port|cuda-device|device|idle-unload-seconds|lowvram|normalvram|highvram|novram|gpu-only|cpu)(?:=|$)/.test(v))) {
        throw new LaunchError(409, "服务端附加参数无效；监听地址、端口和可在页面设置的参数不能在这里覆盖");
    }
    // A typed UI selection overrides only the corresponding legacy flag group.
    // Auto / blank preserves existing deployment arguments exactly.
    const attentionFlags = /^--use-(?:sage-attention|pytorch-cross-attention|split-cross-attention|quad-cross-attention|flash-attention|ck-attention)(?:=|$)/;
    const attention = effective.attention ?? "auto";
    const extraArgs = extra as string[];
    if (profile.reserveVramGb == null && extraArgs.some(arg => /^--reserve-vram(?:=|$)/.test(arg))) effective.reserveVramGb = null;
    const telaCheckpoint = driver === "tela" && plan?.checkpoint && plan.evidence !== "unknown" && !extraArgs.some(arg => /^--checkpoint(?:=|$)/.test(arg)) ? plan.checkpoint : undefined;
    const effectiveExtra = driver === "comfyui" ? extraArgs.filter((arg, i) =>
        !(attention !== "auto" && attentionFlags.test(arg))
        && !(effective.reserveVramGb != null && (/^--reserve-vram(?:=|$)/.test(arg) || extraArgs[i - 1] === "--reserve-vram"))
    ) : driver === "tela" ? withSharedTelaBudgetArgs(extraArgs, env) : extraArgs;
    const args = driver === "comfyui"
        ? [path.join(root!, "main.py"), ...effectiveExtra,
            ...(attention === "sage" ? ["--use-sage-attention"] : attention === "pytorch" ? ["--use-pytorch-cross-attention"] : []),
            ...(effective.reserveVramGb == null ? [] : ["--reserve-vram", String(effective.reserveVramGb)]),
            "--disable-auto-launch", "--listen", "127.0.0.1", "--port", String(port),
            ...(profile.device === null ? [] : ["--cuda-device", String(profile.device)]),
            ...(effective.vram === "auto" ? [] : [effective.vram === "none" ? "--novram" : `--${effective.vram}vram`])]
        : ["serve", ...effectiveExtra, ...(telaCheckpoint ? ["--checkpoint",telaCheckpoint] : []), "--listen", `127.0.0.1:${port}`,
            ...(profile.device === null ? [] : ["--device", String(profile.device)]),
            ...(profile.idleUnload === null ? [] : ["--idle-unload-seconds", String(profile.idleUnload)])];
    // Do not inherit the gateway's bearer credentials or unrelated service secrets.
    // PYTHONPATH/PYTHONHOME/VIRTUAL_ENV from an IDE, Hermes kernel or venv parent would
    // hijack the portable ComfyUI interpreter (e.g. PIL _imaging ImportError from a
    // foreign Python 3.14 venv), so only interpreter-agnostic Python flags survive.
    // ProgramFiles must survive too: nvidia-smi (the engine's NVML probe) fails NVML
    // init without it, and Tela 0.6.1 turns that probe into "cannot upgrade shared
    // ledger gate" on every job (2026-12-27 incident).
    const childEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_.*|LD_LIBRARY_PATH|CUDA_.*|NVIDIA_.*|HF_HOME|HF_HUB_CACHE|XDG_CACHE_HOME|COMFYUI_MODELS)$/i.test(key)
        || (driver === "tela" && /^TELA_/i.test(key))));
    const safePythonKeys = new Set(["PYTHONIOENCODING", "PYTHONUTF8", "PYTHONDONTWRITEBYTECODE", "PYTHONNOUSERSITE"]);
    for (const [key, value] of Object.entries(env)) if (safePythonKeys.has(key.toUpperCase()) && value !== undefined) childEnv[key] = value;
    if (driver === "tela" && env.COMFYUI2API_TELA_API_KEY) childEnv.TELA_API_KEY = env.COMFYUI2API_TELA_API_KEY;
    return { executable, args, cwd: driver === "comfyui" ? root : path.dirname(executable), env: childEnv };
}

/** Windows 上 nvidia-smi/NVML 需要 ProgramFiles 系列变量；白名单若漏掉则从父进程补齐，仍缺则拒绝启动。 */
/** 实测：仅 PROGRAMFILES 为 nvidia-smi/NVML 初始化必需；其余 ProgramFiles 变体不做强制要求。 */
export const WINDOWS_ENGINE_ENV_KEYS = ["PROGRAMFILES"] as const;

export function assertWindowsEngineEnv(
    driver: Driver, command: { env: NodeJS.ProcessEnv }, parentEnv: NodeJS.ProcessEnv = process.env, platform:NodeJS.Platform=process.platform,
): void {
    if (platform !== "win32" || driver !== "tela") return;
    const lookup = (env: NodeJS.ProcessEnv, key: string) => {
        const upper = key.toUpperCase();
        const found = Object.keys(env).find(candidate => candidate.toUpperCase() === upper);
        return found ? env[found] : undefined;
    };
    const missing: string[] = [];
    for (const key of WINDOWS_ENGINE_ENV_KEYS) {
        if (lookup(command.env, key)) continue;
        const inherited = lookup(parentEnv, key);
        if (inherited) command.env[key] = inherited;
        else missing.push(key);
    }
    if (missing.length) throw new LaunchError(409,
        `Tela 启动环境缺少 ${missing.join("、")}，NVML 初始化会失败（cannot upgrade shared ledger gate）；请修复服务进程环境后重启。`);
}

/** 启动前用实际子进程环境做一次无费用 NVML 探测：端口可用不等于具备生成能力。 */
export async function probeWindowsNvml(childEnv: NodeJS.ProcessEnv, timeoutMs = 5000): Promise<void> {
    if (process.platform !== "win32") return;
    await new Promise<void>((resolve, reject) => {
        const child = spawn("nvidia-smi", ["--query-gpu=index,name,memory.free", "--format=csv,noheader,nounits"], {
            env: childEnv, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        const timer = setTimeout(() => { child.kill(); reject(new LaunchError(409, "Tela 启动前 NVML 探测超时，未拉起引擎")); }, timeoutMs);
        child.stdout.on("data", chunk => { output += String(chunk); });
        child.stderr.on("data", chunk => { output += String(chunk); });
        child.on("error", error => { clearTimeout(timer); reject(new LaunchError(409, `Tela 启动前 NVML 探测失败：${error.message}`)); });
        child.on("close", code => {
            clearTimeout(timer);
            if (code !== 0 || !output.trim()) reject(new LaunchError(409,
                `Tela 启动前 NVML 探测失败（code=${code}，${output.trim().slice(0, 200)}）：请检查 ProgramFiles 与显卡驱动，未拉起引擎`));
            else resolve();
        });
    });
}

// GET and POST use the same preflight. Only inspect trusted deployment paths; never echo their values.
async function requireFile(file: string, mode: number, hint: string) {
    try {
        if (!(await fs.stat(file)).isFile()) throw new Error();
        await fs.access(file, mode);
    } catch { throw new LaunchError(409, hint); }
}

/** 托管引擎进程意外退出（崩溃）时，把绑定在该引擎上的运行中任务立即收敛为失败。
 * 2026-12-24 实录：ComfyUI 硬崩溃后任务仍挂 running，执行器要等无进展看门狗（默认 30 分钟）才落终态，
 * 其间后端只能按「无进展」收敛并把任务标成 cancelled——看起来像人为取消，误导排查。
 * 这里按最后一次 local_engine.bound 事件的 driver/base 匹配归属，写 failed + engine_crashed 事件。
 * queued 任务不动：它们尚未提交，引擎按需拉起后可正常执行。 */
export function failTasksBoundToEngineCrash(
    tasks: Pick<Engine["tasks"], "list" | "events" | "update" | "addEvent">,
    publish: (event: { type: string; entityId: string; payload: Record<string, unknown> }) => void,
    driver: Driver,
    base: string,
    message: string,
): string[] {
    const endpoint = (value: unknown) => typeof value === "string" ? value.replace(/\/+$/, "") : "";
    const target = endpoint(base);
    const affected: string[] = [];
    let running: Array<{ id: string }> = [];
    try { running = tasks.list({ status: "running", limit: 500 }); } catch { return affected; }
    for (const task of running) {
        try {
            let bound: { driver?: unknown; base?: unknown } | undefined;
            for (const event of tasks.events(task.id)) {
                if (event.type === "local_engine.bound") bound = event.payload as { driver?: unknown; base?: unknown };
            }
            if (!bound || bound.driver !== driver || endpoint(bound.base) !== target) continue;
            const error = `engine_crashed: ${message}`;
            tasks.update(task.id, { status: "failed", error });
            tasks.addEvent(task.id, "engine_crashed", { driver, base: target, message });
            publish({ type: "task.failed", entityId: task.id, payload: { error } });
            affected.push(task.id);
        } catch { /* 单个任务收敛失败不影响其余任务与引擎状态机。 */ }
    }
    return affected;
}

export function localEngineApi(engine: Engine, env = process.env, updateDependencies?: Partial<UpdateDependencies>) {
    let shared = engineSlots.get(engine);
    if (!shared) { const batchHolds = new BatchHolds(); shared = { comfyui: { uses: 0, waiting: 0 }, tela: { uses: 0, waiting: 0 }, admissions: 0, unclassified: 0, flights: new Map(), lane: new EngineTurns(), telaSubmissionTurn: new EngineTurns(), onDrained: new Set(), batchHolds, canvasVideoStream: new CanvasVideoStream(batchHolds, env),
        updateProgress: { comfyui: { driver: "comfyui", active: false, phase: "idle", label: "" }, tela: { driver: "tela", active: false, phase: "idle", label: "" } } }; engineSlots.set(engine, shared); }
    const slots = shared;
    const manual = { tela: manualStopControl(), comfyui: manualStopControl() };
    const stopInterrupt = () => new LaunchError(409, "本机引擎已手动关闭，本次等待已结束，未重新提交。", "local_engine_manually_stopped");
    function stopEpoch(driver: Driver) { return (slots[driver].stopEpoch ??= new AbortController()).signal; }
    const optionsFor = (base: string, driver: Driver, options?: ProbeOptions): ProbeOptions => ({ ...options,
        ...(driver === "tela" ? { headers: engine.tela?.healthHeaders(base) } : {}) });
    const probeTarget = (base: string, driver: Driver, options?: ProbeOptions) => probe(base, driver, optionsFor(base, driver, options));
    const observeTarget = (base: string, driver: Driver, options?: ProbeOptions) => observeHealth(base, driver, optionsFor(base, driver, options));
    const idleTarget = (destination: Destination, driver: Driver) => driver === "tela" ? observeTarget(destination.base, driver).then(health => health?.idle ?? null) : idleQueue(destination, driver);
    const target = (driver: Driver) => targetOf(driver === "comfyui" ? engine.bridge.getUrl() : engine.tela?.serviceUrl(), driver);
    // ComfyUI considers itself ready only when the actual system-stats endpoint responds.
    const profileOf = (driver: Driver): Profile => {
        const stored = { ...defaults, ...(engine.settings.get(`local-engines.${driver}`) as Partial<Profile> ?? {}) };
        return driver === "tela" ? { ...stored, calls: { ...defaultCustomCalls, ...(stored.calls ?? {}) } } : stored;
    };
    // Calls predate the global setting and were stored under Tela. Read that value
    // as a migration fallback, but apply the effective setting to every local driver.
    const callsOf = (): CustomCalls => {
        const global = engine.settings.get(callsKey);
        return global === undefined ? profileOf("tela").calls ?? defaultCustomCalls : parseCalls(global);
    };
    async function config(driver: Driver, destination = target(driver), plan?:ModelLaunchPlan, launchFamily?: "h3" | "magi2") {
        if (!destination) return { destination, reason: driver === "tela"
            ? "请为服务端 COMFYUI2API_TELA_URL 设置同机回环 HTTP 地址（可带 /v1）"
            : "当前 ComfyUI 默认实例不是同机回环 HTTP 地址；远程实例需独立启动" };
        try {
            const command = configuredCommand(driver, profileOf(driver), destination.port, env, plan, launchFamily);
            const key = `COMFYUI2API_LAUNCH_${driver.toUpperCase()}_EXE`;
            await requireFile(command.executable, constants.X_OK, `${key} 未指向当前服务账户可执行的文件，请核对路径和运行权限`);
            if (driver === "comfyui") await requireFile(path.join(command.cwd!, "main.py"), constants.R_OK,
                "COMFYUI2API_LAUNCH_COMFYUI_ROOT 下没有可读取的 main.py；请选 ComfyUI 根目录而非便携包的上一级");
            return { destination, command };
        } catch (error) {
            if (!(error instanceof LaunchError)) throw error;
            return { destination, reason: error.message };
        }
    }
    // Existing receipts and new scope markers are authoritative for remote work;
    // missing/ambiguous provenance must never be used as proof of local idleness.
    const resourceRouting = engine.db.prepare(`
        SELECT type, json_extract(payload_json,'$.driver') AS driver,
            json_extract(payload_json,'$.provider') AS provider,
            json_extract(payload_json,'$.origin') AS origin,
            json_extract(payload_json,'$.comfyUrl') AS comfyUrl
        FROM task_events WHERE task_id = ? AND type IN ('local_engine.bound', 'engine_resource.remote', 'submitted', 'h3_queued')
        AND json_valid(payload_json) ORDER BY id DESC`);
    function provedRemote(id: string, driver: Driver) {
        for (const row of resourceRouting.all(id)) {
            if (row.type === "local_engine.bound" || row.type === "engine_resource.remote") {
                if (row.driver === driver) return row.type === "engine_resource.remote";
                continue;
            }
            if (typeof row.provider === "string" && row.provider !== (driver === "tela" ? "tela" : "local")) continue;
            const address = driver === "tela" ? row.origin : row.comfyUrl;
            if (typeof address === "string") return isExplicitRemoteEngine(address);
        }
        return false;
    }
    function hasWork(driver: Driver, exceptId?:string) {
        for (const status of ["queued", "running"] as const) {
            for (let offset = 0;; offset += 100) {
                const rows = engine.tasks.listSummaries({ status, offset, limit: 100 });
                const match = rows.some(row => row.id!==exceptId && !isProvisionWaiting(engine.tasks, row.id) && (driver === "tela" ? row.executor === "tela" || row.kind === "tela:video"
                    : row.executor === "comfyui" || row.kind === "workflow" && row.executor !== "runninghub" || row.kind.startsWith("comfyui:")) && !provedRemote(row.id, driver));
                if (match) return true;
                if (rows.length < 100) break;
            }
        }
        return false;
    }

    // 强制关闭：操作者明确要求立即结束受管进程。先如实收敛受该引擎驱动的本机任务，
    // 避免它们继续显示运行中并阻塞下一次引擎交接。
    function settleForcedStop(driver: Driver, reason: string) {
        try {
            if (driver === "tela") {
                engine.tela?.abandon(reason);
                return;
            }
            const rows: Array<{ id: string }> = [];
            for (const status of ["queued", "running"] as const) {
                for (let offset = 0;; offset += 100) {
                    const page = engine.tasks.listSummaries({ status, offset, limit: 100 });
                    rows.push(...page.filter(row => (row.executor === "comfyui" || row.kind === "workflow" && row.executor !== "runninghub" || row.kind.startsWith("comfyui:")) && !provedRemote(row.id, driver)));
                    if (page.length < 100) break;
                }
            }
            for (const row of rows) {
                try { engine.cancelTask(row.id); }
                catch { /* 任务可能已在这期间收敛；进程仍按操作者要求退出。 */ }
            }
        } catch { /* 收账失败不能阻止已经确认的强制退出。 */ }
    }

    function manualContext(driver: Driver) {
        const slot=slots[driver];
        const lookup=() => {
            const dest=driver==="tela" && !engine.tela ? targetOf(defaultTelaBase,driver) : target(driver);
            if (!dest) return undefined;
            return { driver, base:dest.base, executable:env[`COMFYUI2API_LAUNCH_${driver.toUpperCase()}_EXE`], root:env.COMFYUI2API_LAUNCH_COMFYUI_ROOT };
        };
        const managed=() => {
            if (!(slot.pending || slot.child) || slot.base!==lookup()?.base || !slot.instanceId) return undefined;
            return { id:slot.instanceId, child:slot.child };
        };
        return { driver, lookup, managed, busy:()=>Boolean(stopProblem(driver)),
            reserve:()=>{
                if (slot.manualStopActive) throw new ManualStopError(409,"正在关闭这个引擎。","local_engine_stopping");
                slot.manualStopActive=true;
                return ()=>{slot.manualStopActive=false; checkSettlement();};
            },
            interruptPending:()=>{slot.stopEpoch?.abort(stopInterrupt()); slot.stopEpoch=new AbortController();},
            markStopping:()=>{slot.stopRequestedBy="manual";slot.stopping=true;slot.stoppingSince=Date.now();},
            cancelBoot:()=>{slot.cancelled=true;slot.stopRequestedBy="manual";slot.stopping=true;slot.stoppingSince=Date.now();},
            jobs:(base:string,instanceId?:string)=>beginManualJobStop(engine,driver,base,instanceId),
        };
    }

    function unavailableStop(reason: "busy" | "unknown" | "identity" | "external" | "checking" | "stopping") {
        return {
            busy: "引擎还有正在准备、排队或执行的任务。",
            unknown: "无法确认引擎队列为空。",
            identity: "当前引擎地址已变更，请在原启动器管理旧进程。",
            external: "这个进程不是本服务启动的，请用原启动器管理。",
            checking: "正在核对当前进程和引擎队列。",
            stopping: "正在等待进程退出。",
        }[reason];
    }

    const stopProblem = (driver: Driver, handoff = false): "busy" | "unknown" | undefined => {
        // FIFO owns the dispatch fence. An unfinished upload has not acquired
        // either driver and cannot submit without joining the lane; otherwise a
        // later request that is still reading its body can starve the head.
        try { return (!handoff && slots.admissions) || slots[driver].uses || hasWork(driver) ? "busy" : undefined; }
        catch { return "unknown"; }
    };

    // 自定义协调调用：引擎只在生命周期点发调用，资源判断由对端当场做（如 strata /router/load 的内存闸门）。引擎不做 RAM 轮询。
    const callRecords: CustomCallRecord[] = [];
    const attachCallRecords = (taskId?: string, notify?: ProvisionNotify) => {
        if (!notify && !taskId) return;
        for (const record of callRecords.splice(0)) {
            try {
                if (notify) notify("custom_http_call", record);
                else if (taskId) engine.tasks.addEvent(taskId, "custom_http_call", record);
            } catch { /* an audit event must never block the generation lifecycle */ }
        }
    };
    const calls = handoffs.get(engine) ?? createCustomCalls({
        settings: callsOf,
        pendingReturn: {
            read: () => {
                const id = engine.settings.get(pendingReturnKey);
                return typeof id === "string" && id ? id : undefined;
            },
            write: id => id ? engine.settings.set(pendingReturnKey, id) : engine.settings.delete(pendingReturnKey),
        },
        pendingReturnStartedAt: {
            read: () => {
                const at = engine.settings.get(pendingReturnStartedAtKey);
                return typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : undefined;
            },
            write: at => at ? engine.settings.set(pendingReturnStartedAtKey, at) : engine.settings.delete(pendingReturnStartedAtKey),
        },
        verifyReturn: createStrataReturnVerifier(),
        log: (line) => console.log(line),
        onCall: record => callRecords.push(record),
    });
    handoffs.set(engine, calls);
    async function fireCustomBefore() {
        try { await calls.fireBefore(); }
        catch (error) {
            if (error instanceof UnknownHandoffError) throw new LaunchError(409, error.message, "local_engine_handoff_unknown");
            throw error;
        }
    }
    // 任务终态且两个引擎都没有排队/执行中的任务（一批跑完）时：
    // 先停掉受管的 tela 与 comfyui 等进程退出（释放内存），再发 after 让对端重载。
    // 外部实例停不了就跳过，由对端闸门决定；任何失败只记日志，不抛错。
    const noteCalls = (line: string) => console.log(`[custom-calls] ${line}`);
    let disposed = false;
    let settlementRequested = false;
    let lastLocalCallTaskId: string | undefined;
    let settling = false;
    let wakeAgain = false;
    // 状态化归还：只停「自本次启动以来确实跑完过任务且此后无新任务进入」的那个进程实例，
    // 取代原先按启动时长一刀切禁停的 60s 时间补丁。批次持有标志由外层批量调度器显式登记/释放。
    const settledInstances: Partial<Record<Driver, string>> = {};
    const batchHolds = slots.batchHolds;
    const canvasVideoStream = slots.canvasVideoStream;

    // stop() 对刚启动的进程留一段闸（local_engine_starting，默认 60 s），防止把刚载完权重的
    // 新进程误杀成 exit 15。结算撞上这道闸时，之前只记一行日志就结束：after 再没事件来重试，一直挂着
    // （实测 2026-12-24 14:44 那次 tela 55 s 成功 → before 已让卡，after 没发，直到服务重启才弄清）。
    // 下面按闸门剩余时间排一次重试，闸一过就重进 checkSettlement。
    const freshEngineGuardMs = (() => {
        const raw = Number(env.COMFYUI2API_FRESH_ENGINE_GUARD_MS);
        return Number.isFinite(raw) && raw >= 0 && raw <= 600_000 ? raw : 60_000;
    })();
    const bootFailureUptimeMs = (() => {
        const raw = Number(env.COMFYUI2API_BOOT_FAILURE_MS);
        return Number.isFinite(raw) && raw >= 100 && raw <= 60_000 ? raw : 10_000;
    })();
    const settleRetryTimers: Partial<Record<Driver, ReturnType<typeof setTimeout>>> = {};
    const queueRetry: Partial<Record<Driver, { instance: string; delayMs: number }>> = {};
    function clearSettleRetry(driver: Driver) {
        const timer = settleRetryTimers[driver];
        if (timer) clearTimeout(timer);
        delete settleRetryTimers[driver];
        delete queueRetry[driver];
    }
    function scheduleSettleRetry(driver: Driver, delayMs: number) {
        if (disposed) return;
        const pending = settleRetryTimers[driver];
        if (pending) clearTimeout(pending);
        const timer = setTimeout(() => {
            if (settleRetryTimers[driver] === timer) delete settleRetryTimers[driver];
            if (!disposed) checkSettlement();
        }, delayMs);
        timer.unref?.();
        settleRetryTimers[driver] = timer;
    }

    async function requestManagedStop(driver: Driver) {
        const slot = slots[driver];
        if (!slot.child || !slot.instanceId || slot.stopping) return;
        if (settledInstances[driver] !== slot.instanceId) return;
        const instance = slot.instanceId;
        try {
            await stop(driver, instance, "coordination");
            clearSettleRetry(driver);
        } catch (error) {
            // Queue probes may time out, or native jobs may still be finishing
            // outside the gateway. No further task event is guaranteed. Retry
            // the read-only check, never treat timeout as idle or force a stop.
            if (error instanceof LaunchError && ["local_engine_stop_busy", "local_engine_stop_unknown", "local_engine_stopping"].includes(error.code)) {
                if (slot.instanceId !== instance || settledInstances[driver] !== instance || disposed) return;
                const previous = queueRetry[driver];
                const wait = previous?.instance === instance ? Math.min(previous.delayMs * 2, 30_000) : 1000;
                queueRetry[driver] = { instance, delayMs: wait };
                if (!previous || previous.instance !== instance || previous.delayMs !== wait)
                    noteCalls(`${driver} 暂未证明可安全归还（${error.message}），${wait / 1000} s 后重新核对`);
                scheduleSettleRetry(driver, wait);
                return;
            }
            noteCalls(`${driver} 停止被拒：${error instanceof Error ? error.message : String(error)}`);
            if (error instanceof LaunchError && error.code === "local_engine_starting") {
                delete queueRetry[driver];
                const elapsed = slot.startedAt !== undefined ? Date.now() - slot.startedAt : 0;
                const wait = Math.max(0, freshEngineGuardMs - elapsed) + 250;
                noteCalls(`${driver} 刚到 ${Math.round(elapsed / 1000)} s，${Math.ceil(wait / 1000)} s 后重试归还`);
                scheduleSettleRetry(driver, wait);
            }
        }
    }

    // Task termination, failed preparation and actual process exit all converge
    // through the same resource-return barrier. A timeout alone is never exit evidence.
    function armSettlement(driver: Driver, taskId?: string, allowStop = true) {
        if (disposed || calls.state !== "active") return;
        settlementRequested = true;
        if (allowStop) settledInstances[driver] = slots[driver].instanceId;
        if (taskId) lastLocalCallTaskId = taskId;
    }
    const settlingBlocked = () => {
        return batchHolds.size > 0 || slots.tela.exitUnproven || slots.tela.stopLock==="cancel" || slots.tela.waiting || slots.comfyui.waiting || slots.tela.pending || slots.comfyui.pending || stopProblem("tela") || stopProblem("comfyui");
    };
    function checkSettlement() {
        if (disposed || !settlementRequested) return;
        if (settling) { wakeAgain = true; return; }
        if (calls.state !== "active") { settlementRequested = false; return; }
        // A child can exit after engine.close() has closed SQLite. No hook
        // should cross the process boundary from a disposed gateway.
        try { if (!callsOf().enabled) { settlementRequested = false; return; } }
        catch { return; }
        if (settlingBlocked()) return;
        settling = true;
        void Promise.all([requestManagedStop("tela"), requestManagedStop("comfyui")]).then(async () => {
            // Checking upstream queues and stopping are asynchronous. Recheck work,
            // process identity/exit and settings after those awaits, before sending after.
            if (disposed || slots.tela.child || slots.comfyui.child || settlingBlocked()) return;
            settlementRequested = false;
            delete settledInstances.tela;
            delete settledInstances.comfyui;
            clearSettleRetry("tela");
            clearSettleRetry("comfyui");
            await calls.fireAfter();
            attachCallRecords(lastLocalCallTaskId);
            lastLocalCallTaskId = undefined;
        }).catch(error => { noteCalls(`归还资源前检查失败：${String(error)}`); }).finally(() => {
            settling = false;
            if (wakeAgain) { wakeAgain = false; checkSettlement(); }
        });
    }
    const recheckAfterAdmissions = () => { checkSettlement(); };
    // A half-read request has no known provider or task row yet. Share this
    // barrier with every gateway and the activity probe for this engine.
    function beginMediaSubmission() {
        slots.admissions++;
        slots.unclassified++;
        let unknown = true, released = false;
        // A fully read request still owns the global maintenance/after barrier.
        // From here every new local submission must pass through the same FIFO.
        const classified = () => { if (unknown) { unknown = false; slots.unclassified--; } };
        return Object.assign(() => {
            if (released) return;
            released = true;
            classified();
            if (--slots.admissions === 0) for (const wake of slots.onDrained) wake();
        }, { classified });
    }
    slots.onDrained.add(recheckAfterAdmissions);
    const unsubscribeBatchHolds = batchHolds.subscribe(recheckAfterAdmissions);
    const unsubscribeCalls = engine.bus.subscribe((event) => {
        if (event.type !== "task.updated" && event.type !== "task.completed" && event.type !== "task.failed") return;
        // Workflow executor publishes task.completed/failed with only a result/error
        // payload, not the task row. Read the persisted row by entityId so those
        // terminal events still settle the custom-call handoff (otherwise a batch
        // whose last task is a ComfyUI workflow never triggers after).
        const payloadTask = event.payload as { kind?: string; executor?: string; status?: string; result?: { telaObservationArchived?: boolean } } | null;
        const entityId = String((event as { entityId?: unknown }).entityId || "");
        const stored = entityId ? engine.tasks.get(entityId) : null;
        const task = stored ? stored as { kind?: string; executor?: string; status?: string; result?: { telaObservationArchived?: boolean } | null } : payloadTask;
        // A local observation timeout is not evidence that native work or GPU use
        // ended. Only a real terminal receipt (including one recovered later) arms after.
        if (!task || !["succeeded", "failed", "cancelled"].includes(String(task.status))) return;
        if ((task.kind === TELA_TASK_KIND || task.executor === "tela" || task.executor === "comfyui") && calls.state === "active") {
            const driver: Driver = task.executor === "comfyui" && task.kind !== TELA_TASK_KIND ? "comfyui" : "tela";
            if (entityId && provedRemote(entityId, driver)) return;
            if (task.result?.telaObservationArchived === true) {
                // Preserve the audit destination, but cannot stop a still-live
                // worker on a local timeout. Its actual exit will arm settlement.
                if (entityId) lastLocalCallTaskId = entityId;
                return;
            }
            canvasVideoStream.noteTerminal();
            armSettlement(driver, entityId || undefined);
        }
        checkSettlement();
    });

    async function status(driver: Driver, canStartOnDemand?: boolean) {
        const slot = slots[driver];
        const { destination, reason } = await config(driver);
        // An absent adapter permits discovery of Tela's default listener. An explicit
        // remote/non-launchable adapter never falls back to an unrelated local service.
        const discovering = driver === "tela" && !engine.tela;
        const probeBase = discovering ? defaultTelaBase : destination?.base;
        const probeInstance = slot.instanceId, probeChild = slot.child;
        const activeTasks = hasWork(driver);
        const health = probeBase ? await observeTarget(probeBase, driver, { discovering, timeoutMs: activeTasks ? 2500 : 900 }) : null;
        const actual = health?.phase ?? null;
        const same = destination?.base === slot.base;
        const owns = same && !!(slot.child || slot.pending);
        const readBootFailure = (base: string) => {
            const record = engine.settings.get(bootFailureKey(driver)) as BootFailureRecord | undefined;
            return record?.base === base ? record : undefined;
        };
        const bootFailure = !owns && !actual && destination && !slot.child && !slot.pending ? readBootFailure(destination.base) : undefined;
        // A busy, externally started engine can keep listening while health times out.
        // Offer identity verification; an occupied port alone never authorizes a signal.
        const lookup = !owns && !actual && !reason && destination && await launchPortOccupied(destination)
            ? manualContext(driver).lookup() : undefined;
        const listeningWithoutHealth = lookup ? Boolean(await identifyLocalEngine(lookup)) : false;
        const instanceId = slot.instanceId;
        if (owns && actual === "online") slot.seenOnline = true;
        const phase: Phase = slot.manualStopActive || owns && slot.stopping ? "stopping"
            : actual ?? (owns ? slot.seenOnline ? "unreachable" : "starting" : reason ? "disabled" : listeningWithoutHealth ? "unreachable" : (same && slot.error || bootFailure) ? "failed" : activeTasks ? "unreachable" : "offline");
        let blocked: Parameters<typeof unavailableStop>[0] | undefined;
        if (!same && (slot.child || slot.pending)) blocked = "identity";
        else if (!owns && actual) blocked = "external";
        else if (owns) {
            blocked = phase === "stopping" ? "stopping" : slot.stopLock ? "checking" : stopProblem(driver);
            if (!blocked && slot.child && destination) {
                // One Tela health response covers both readiness and the queue for this display.
                // Never lend an observation to a different process; stop() always checks afresh.
                const idle = driver === "tela"
                    ? (probeChild === slot.child && probeInstance === slot.instanceId ? health?.idle : null)
                    : await idleTarget(destination, driver);
                if (idle !== true) blocked = idle === false ? "busy" : "unknown";
            }
        }
        const profile = profileOf(driver);
        const notice = phase === "starting" && owns && slot.startedAt !== undefined && Date.now() - slot.startedAt >= 120_000
            ? "进程启动已超过 2 分钟，健康检查仍未就绪。请查看引擎日志。"
            : undefined;
        const managed = owns && (slot.child || slot.pending) !== undefined && slot.instanceId === instanceId
            && destination?.base === target(driver)?.base;
        const slowExit = phase === "stopping" && slot.stoppingSince !== undefined && Date.now() - slot.stoppingSince >= 10_000;
        const launchReason = discovering && actual
            ? "默认端口已检测到外部 Tela。若要提交生成任务，请为服务端设置 COMFYUI2API_TELA_URL。"
            : reason;
        const other = slots[driver === "tela" ? "comfyui" : "tela"];
        const onDemand = canStartOnDemand === true && !reason && !!destination && !slot.updating && !slot.stopLock && !slot.stopping
            && (phase === "starting" || (phase === "offline" && !slot.pending && !slot.child
                && !((other.pending || other.child) && other.port === destination.port) && other.updatePort !== destination.port && !(await launchPortOccupied(destination))))
            && target(driver)?.base === destination.base;
        return { driver, phase, updateProgress: slots.updateProgress[driver], resourceHandoff: { waiting: slot.waiting, peer: driver === "tela" ? "comfyui" : "tela" }, configured: !reason, ...(canStartOnDemand === undefined ? {} : { onDemand }),
            reason: launchReason, notice: phase === "unreachable" && activeTasks ? "引擎健康检查未响应；仍有本地任务等待核实，进度可能是上次记录。系统会继续查询原任务。" : notice, error: phase === "failed" ? slot.error ?? bootFailure?.message : undefined,
            managed, instanceId: managed ? slot.instanceId : undefined, canStop: managed && !blocked,
            manualStopAvailable: Boolean((managed || actual || listeningWithoutHealth || probeBase && activeTasks) && !slot.manualStopActive),
            stopReason: slowExit ? "进程还未退出，未再次发送终止请求；请检查引擎或原启动器。" : blocked ? unavailableStop(blocked) : undefined,
            url: probeBase, ...(managed && slot.launchPlan ? {modelLaunchPlan:slot.launchPlan}:{}), ...(health?.resources ? { resources: health.resources } : {}), ...(driver === "comfyui" && health?.attentionRequested ? { attentionRequested: health.attentionRequested } : {}), profile: driver === "comfyui" ? { device: profile.device, vram: profile.vram, attention: profile.attention ?? "auto", reserveVramGb: profile.reserveVramGb ?? null } : { device: profile.device, idleUnload: profile.idleUnload } };
    }
    function rejectDraining(phase: Health["phase"] | null) {
        if (phase === "stopping") throw new LaunchError(409, "引擎正在退出，本次未提交；请在退出后重试", "local_engine_stopping");
        return phase;
    }

    function checkTarget(driver: Driver, expected: Destination) {
        if (target(driver)?.base !== expected.base) throw new LaunchError(409, "引擎地址已变更，本次未提交，请重试", "local_engine_target_changed");
    }

    // A detached child can be alive but not listening while models load, also
    // after its gateway restarts. PID liveness is only a reason to REFUSE, never
    // an ownership proof or a signal target. The only termination path uses the
    // ChildProcess object returned to this gateway by spawn().
    const processKey = (driver: Driver) => `local-engines.managed-child.${driver}`;
    type ManagedRecord = { instanceId: string; pid: number; base: string };
    const recordFor = (driver: Driver) => engine.settings.get(processKey(driver)) as ManagedRecord | undefined;
    // Older gateways/externally started services have no private launch identity.
    // A recovered capability restores reads, never the right to signal an old PID.
    const oldTela=recordFor("tela");
    if (engine.tela && oldTela?.base===target("tela")?.base && oldTela?.instanceId)
        engine.tela.managedKey(readPrivateTelaKey(engine.dirs.dataDir,oldTela.instanceId));

    const handoffError = (driver: Driver) => new LaunchError(409,
        `${driver} 的上次启动进程可能仍在运行或载入。请在系统或原启动器核对并安全关闭旧引擎，再由本机引擎面板启动；本服务不会按旧 PID 终止进程。`,
        "local_engine_handoff_external");
    const expectedExecutableFor = (driver: Driver, port?: number) => {
        try { return configuredCommand(driver, profileOf(driver), port ?? 0, env).executable; }
        catch { return undefined; }
    };
    async function guardOldChild(driver: Driver, expectedExecutable?: string) {
        const old = recordFor(driver);
        if (!old || slots[driver].child && old.instanceId === slots[driver].instanceId) return;
        if (!Number.isSafeInteger(old.pid) || old.pid <= 0) {
            engine.settings.delete(processKey(driver));
            return;
        }
        try { process.kill(old.pid, 0); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") {
                // The recorded process really exited; drop the stale record (e.g. gateway restart lost its exit event).
                engine.settings.delete(processKey(driver));
                return;
            }
            // Unknown access error: fall through to process identity verification.
        }
        if (process.platform === "win32") {
            const identity = await inspectWindowsPid(old.pid);
            if (identity.probed && !identity.executable) {
                engine.settings.delete(processKey(driver));
                return;
            }
            if (identity.probed && expectedExecutable && identity.executable) {
                const sameImage = path.resolve(identity.executable).toLowerCase() === path.resolve(expectedExecutable).toLowerCase();
                if (!sameImage) {
                    // Recycled PID: never adopt or signal it; clear the stale record.
                    engine.settings.delete(processKey(driver));
                    return;
                }
            }
        }
        throw handoffError(driver);
    }

    function start(driver: Driver, destination: Destination | null, signal?: AbortSignal, notify?: ProvisionNotify, options?: { allowUpdating?: boolean; launchPlan?:ModelLaunchPlan; launchFamily?: "h3" | "magi2" }): Promise<void> {
        if (!destination) throw new LaunchError(409, "只能启动已配置的同机回环 HTTP 引擎");
        checkTarget(driver, destination);
        const slot = slots[driver];
        if (slot.updating && !options?.allowUpdating) throw new LaunchError(409, "引擎正在更新，请稍后重试。", "local_engine_updating");
        if (slot.manualStopActive || slot.stopping || slot.stopLock) throw new LaunchError(409, unavailableStop(slot.stopping ? "stopping" : "checking"), "local_engine_stopping");
        if (slot.pending || slot.child) {
            if (slot.base !== destination.base) throw new LaunchError(409, "原地址的引擎仍在启动或运行，未启动其他端口");
            return slot.pending ?? Promise.resolve();
        }
        const other = slots[driver === "comfyui" ? "tela" : "comfyui"];
        if (other.updatePort === destination.port || ((other.pending || other.child) && other.port === destination.port)) throw new LaunchError(409, "另一个引擎正在使用该端口");
        // Reserve before the first await, including against the other driver and manual starts.
        slot.launchPlan = options?.launchPlan;
        slot.launchFamily = options?.launchFamily;
        slot.port = destination.port;
        slot.base = destination.base;
        slot.instanceId = randomUUID();
        slot.cancelled = false;
        slot.stopRequestedBy = undefined;
        slot.seenOnline = false;
        slot.error = undefined;
        try { engine.settings.delete(bootFailureKey(driver)); } catch { /* 清理旧诊断失败不影响启动 */ }
        let coordinated = false;
        const launching = Promise.resolve().then(async () => {
            const { command, reason } = await config(driver, destination, options?.launchPlan, options?.launchFamily);
            if (!command) throw new LaunchError(409, reason ?? "引擎未配置", "local_engine_not_configured");
            if (rejectDraining(await probeTarget(destination.base, driver, { signal }))) return;
            // The launcher binds v4; localhost clients may prefer ::1. Neither may have a foreign listener.
            if (await launchPortOccupied(destination)) throw new LaunchError(409, "端口已被占用，未重复启动");
            await guardOldChild(driver, command.executable);
            const logDir = path.join(engine.dirs.dataDir, "engine-logs");
            await fs.mkdir(logDir, { recursive: true });
            const log = await fs.open(path.join(logDir, `${driver}.log`), "a", 0o600);
            try {
                checkTarget(driver, destination);
                if (slot.cancelled) return;
                signal?.throwIfAborted();
                // The global before hook applies before either local engine starts.
                await fireCustomBefore();
                coordinated = calls.state === "active";
                {
                    // A slow coordination hook can yield the port to a completely different
                    // process. The first socket check no longer describes the spawn boundary.
                    if (!slot.cancelled && !signal?.aborted && await launchPortOccupied(destination)) {
                        checkTarget(driver, destination);
                        if (rejectDraining(await probeTarget(destination.base, driver, { signal }))) return;
                        throw new LaunchError(409, "端口已被占用，未重复启动");
                    }
                    if (slot.cancelled) return;
                    signal?.throwIfAborted();
                    checkTarget(driver, destination);
                }
                if (driver==="tela" && (engine.tela || engine.telaMagi)) {
                    const dedicated=env.COMFYUI2API_TELA_SHARED!=="1" && !engine.tela?.hasConfiguredKey() && !engine.telaMagi?.hasConfiguredKey() &&
                        !command.env.TELA_API_KEY && !command.args.some(a=>/^--api-key(?:=|$)/.test(a));
                    const id=slot.instanceId!;
                    const key=dedicated?issuePrivateTelaKey(engine.dirs.dataDir,id):undefined;
                    slot.privateInstance=dedicated?id:undefined;
                    if(key) command.env.TELA_API_KEY=key;
                    engine.tela?.managedKey(key);
                    engine.telaMagi?.managedKey(key);
                }
                // Windows 上不能 detached：detached 子进程没有控制台，引擎/自定义节点再启动
                // 任何控制台子进程（nvidia-smi、powershell、ffmpeg 等）都会新开可见窗口弹窗。
                // 非 detached + windowsHide 会得到隐藏控制台，子进程继承它，不再弹窗。
                if (driver === "tela") {
                    assertWindowsEngineEnv(driver, command, env);
                    await probeWindowsNvml(command.env);
                }
                const child = spawn(command.executable, command.args, { cwd: command.cwd, env: command.env, shell: false,
                    detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", log.fd, log.fd] });
                slot.child = child;
                if (slot.launchPlan) {
                    const requestedVram = command.args.includes("--lowvram") ? "low" : command.args.includes("--highvram") ? "high" : command.args.includes("--novram") ? "none" : "auto";
                    const reserveFlag = command.args.findIndex(a=>a==="--reserve-vram"||a.startsWith("--reserve-vram="));
                    const actualReserve = reserveFlag===-1 ? undefined : Number(command.args[reserveFlag].includes("=")?command.args[reserveFlag].split("=")[1]:command.args[reserveFlag+1]);
                    slot.launchPlan = {...slot.launchPlan, ...(driver==="comfyui" ? {actualVram:requestedVram, ...(Number.isFinite(actualReserve)?{actualReserveVramGb:actualReserve}:{})}:{}), ...(driver==="tela" && command.args.includes("--checkpoint") ? {actualCheckpoint:path.basename(command.args[command.args.indexOf("--checkpoint")+1].replaceAll("\\","/"))}:{})};
                }
                delete settledInstances[driver];
                clearSettleRetry(driver);
                if (child.pid) engine.settings.set(processKey(driver), { instanceId: slot.instanceId, pid: child.pid, base: destination.base });
                slot.evicted = false;
                slot.startedAt = Date.now();
                const recordExit = (event: "exit" | "spawn-error", code: number | null, signal: NodeJS.Signals | null) => {
                    // Parent-side evidence survives restart. Never record args, env or job data.
                    const record = { event, at: new Date().toISOString(), instanceId: slot.instanceId,
                        pid: child.pid ?? null, uptimeMs: Date.now() - (slot.startedAt ?? Date.now()),
                        requestedBy: slot.stopRequestedBy ?? null, code, signal,
                        ...(process.platform === "win32" && code !== null ? { codeHex: "0x" + (code >>> 0).toString(16).toUpperCase().padStart(8, "0") } : {}) };
                    try { appendFileSync(path.join(logDir, `${driver}.log`), `\n[comfyui2api:managed-child] ${JSON.stringify(record)}\n`); }
                    catch { /* Diagnostics must not affect process/queue accounting. */ }
                };
                const ended = (message: string, code: number | null, signal: NodeJS.Signals | null) => {
                    if (slot.child !== child) return;
                    try {
                        if (recordFor(driver)?.instanceId === slot.instanceId) engine.settings.delete(processKey(driver));
                    } catch { /* A stopped gateway may already have closed its database. */ }
                    if (driver==="tela" && slot.privateInstance) {
                        forgetPrivateTelaKey(engine.dirs.dataDir,slot.privateInstance);
                        engine.tela?.managedKey(undefined); slot.privateInstance=undefined;
                    }
                    const uptimeMs = Date.now() - (slot.startedAt ?? Date.now());
                    slot.child = undefined; slot.startedAt = undefined;
                    const crashed = !slot.stopping;
                    slot.error = crashed ? message : undefined; slot.stopping = false;
                    if (crashed) {
                        if (uptimeMs < bootFailureUptimeMs) {
                            const summary = bootLogSummary(path.join(logDir, `${driver}.log`));
                            const codeHex = process.platform === "win32" && code !== null
                                ? "0x" + (code >>> 0).toString(16).toUpperCase().padStart(8, "0") : undefined;
                            slot.error = `${message}；启动 ${Math.round(uptimeMs)} 毫秒即退出${summary ? `；日志摘要：${summary}` : ""}`;
                            const failure: BootFailureRecord = { at: new Date().toISOString(), base: destination.base,
                                code, signal, ...(codeHex ? { codeHex } : {}), uptimeMs, message: slot.error,
                                ...(summary ? { summary } : {}) };
                            try { engine.settings.set(bootFailureKey(driver), failure); }
                            catch { /* 诊断写入失败不影响状态机 */ }
                        }
                        try { failTasksBoundToEngineCrash(engine.tasks, event => engine.bus.publish(event as never), driver, destination.base, message); }
                        catch { /* 崩溃收敛不得影响引擎槽位状态机。 */ }
                    }
                    // A crash after observation has already retired its task may
                    // have no task.failed event at all. The exact child exit is
                    // independent evidence for returning this handoff.
                    if (crashed || slot.stopRequestedBy === "manual" || slot.stopRequestedBy === "cancel")
                        armSettlement(driver, undefined, false);
                    checkSettlement();
                };
                child.once("exit", (code, signal) => {
                    if (slot.child !== child) return;
                    recordExit("exit", code, signal);
                    ended(`引擎已退出（${code ?? signal}）；请查看 engine-logs/${driver}.log`, code, signal);
                });
                child.on("error", () => {
                    if (slot.child === child && child.pid === undefined) {
                        recordExit("spawn-error", null, null);
                        ended(`无法启动引擎；请查看 engine-logs/${driver}.log`, null, null);
                    }
                });
                await new Promise<void>((resolve, reject) => {
                    child.once("spawn", resolve);
                    child.once("error", () => reject(new LaunchError(409, "无法启动已配置的引擎，请检查运行权限")));
                });
                child.unref();
                notify?.("engine_spawned", { driver, pid: child.pid ?? null, base: destination.base, ...(slot.launchPlan ? { launchPlan:slot.launchPlan } : {}) });
            } finally { await log.close(); }
        }).catch(error => {
            if (slot.cancelled) return;
            if (error instanceof LaunchError) slot.error = error.message;
            throw error;
        }).finally(() => {
            slot.pending = undefined;
            if (!slot.child) {
                slot.stopping = false;
                if(driver==="tela"&&slot.privateInstance) {
                    forgetPrivateTelaKey(engine.dirs.dataDir,slot.privateInstance); slot.privateInstance=undefined;
                    engine.tela?.managedKey(undefined);
                }
            }
            if (coordinated && !slot.child && !slot.seenOnline) armSettlement(driver, undefined, false);
            checkSettlement();
        });
        slot.pending = launching;
        return launching;
    }

    function beginUse(driver: Driver, url: string, allowUpdating = false): () => void {
        const destination = targetOf(url, driver);
        if (!destination) return () => {};
        const slot = slots[driver], other = slots[driver === "tela" ? "comfyui" : "tela"];
        if ((slot.updating && !allowUpdating) || other.updatePort === destination.port) throw new LaunchError(409, "引擎正在更新，请稍后重试。", "local_engine_updating");
        // An automatic stop still checking the queue can yield to new work.
        // Its last synchronous rejectBusy() will observe this lease before TERM.
        if (slot.manualStopActive || slot.stopping || slot.stopLock === "manual" || slot.stopLock === "handoff" || slot.stopLock === "cancel" || slot.exitUnproven) throw new LaunchError(409, unavailableStop(slot.stopping ? "stopping" : "checking"), "local_engine_stopping");
        delete settledInstances[driver];
        clearSettleRetry(driver);
        slot.uses++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            slot.uses--;
            checkSettlement();
        };
    }

    async function stop(driver: Driver, expected: string, requestedBy: "manual" | "coordination" | "handoff" = "manual", signal?: AbortSignal, force = false) {
        const slot = slots[driver];
        const destination = target(driver);
        const forcedReason = "引擎已被手动强制关闭，任务已中断；如需继续请重新提交。";
        const checkIdentity = () => {
            if (!destination || slot.base !== destination.base || target(driver)?.base !== slot.base
                || slot.instanceId !== expected || (!slot.child && !slot.pending)) {
                throw new LaunchError(409, "本服务未管理这个确切进程；请刷新后确认，或使用原启动器。", "local_engine_not_owned");
            }
        };
        const rejectBusy = () => {
            if (force) return;
            if (requestedBy === "coordination" && batchHolds.size)
                throw new LaunchError(409, "批次持有仍有效，暂不自动归还资源。", "local_engine_batch_held");
            const problem = stopProblem(driver, requestedBy === "handoff");
            if (problem) throw new LaunchError(409, unavailableStop(problem), "local_engine_stop_" + problem);
        };
        checkIdentity();
        if (slot.stopping) {
            if (!force) return;
            const alive = slot.child;
            if (alive && alive.exitCode === null && alive.signalCode === null) alive.kill("SIGKILL");
            settleForcedStop(driver, forcedReason);
            return;
        }
        if (slot.stopLock && !force) throw new LaunchError(409, unavailableStop("checking"), "local_engine_stopping");
        rejectBusy();
        const child = slot.child;
        // Reserve before the first await: no new gateway submission or launch can
        // enter while queue state and ownership are rechecked.
        slot.stopLock = requestedBy;
        try {
            if (!child) {
                // In preflight no process has been spawned. Cancellation is safe
                // even without an upstream queue, provided no generation owns it.
                slot.cancelled = true;
                slot.stopping = true;
                slot.stoppingSince = Date.now();
                if (force) settleForcedStop(driver, forcedReason);
                return;
            }
            if (force) {
                // 操作者明确强制关闭：跳过队列放行条件，但进程所有权仍按同一子进程对象核对。
                if (slot.child !== child || child.exitCode !== null || child.signalCode !== null || child.killed) {
                    throw new LaunchError(409, "原引擎进程已更换，未执行关闭。", "local_engine_not_owned");
                }
            } else {
                const idle = await idleTarget(destination!, driver);
                checkIdentity();
                rejectBusy();
                if (slot.child !== child || child.exitCode !== null || child.signalCode !== null || child.killed) {
                    throw new LaunchError(409, "原引擎进程已更换，未执行关闭。", "local_engine_not_owned");
                }
                if (idle !== true) throw new LaunchError(409, unavailableStop(idle === false ? "busy" : "unknown"),
                    idle === false ? "local_engine_stop_busy" : "local_engine_stop_unknown");
                // 刚启动的进程尚未证明空闲：上个任务终态武装的归还检查会在新进程
                // ready 后误判空闲并提前停掉它，表现为加载完权重就 exit 15。
                if (slot.startedAt !== undefined && Date.now() - slot.startedAt < freshEngineGuardMs)
                    throw new LaunchError(409, unavailableStop("checking"), "local_engine_starting");
                signal?.throwIfAborted();
            }
            if (!child.kill("SIGTERM")) throw new LaunchError(409, "系统未接受退出请求，未强制关闭。", "local_engine_stop_failed");
            slot.stopRequestedBy = requestedBy;
            if (requestedBy === "handoff" || requestedBy === "coordination") slot.evicted = true;
            slot.stopping = true;
            slot.stoppingSince = Date.now();
            if (force) {
                // Windows 上 Node 的 SIGTERM 直接终止进程；其他平台若忽略信号，稍后升级 SIGKILL。
                setTimeout(() => {
                    if (slot.child === child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
                }, 1500).unref?.();
                settleForcedStop(driver, forcedReason);
            }
        } finally {
            if (slot.stopLock === requestedBy) slot.stopLock = undefined;
        }
    }

    /** 受控重启本服务持有的实例：受控停 → 等确切子进程与端口释放 → 受管拉起 → 等健康。
     *  外部自启进程与队列/在途任务一律门禁；永不自动重提被中断的任务。 */
    async function restart(driver: Driver, input: { instanceId?: unknown; force?: unknown }, signal?: AbortSignal) {
        const slot = slots[driver], destination = target(driver);
        if (!destination) throw new LaunchError(409, "只能重启已配置的同机回环 HTTP 引擎", "local_engine_not_configured");
        checkTarget(driver, destination);
        const { instanceId, force } = input;
        if (instanceId !== undefined && (typeof instanceId !== "string" || !instanceId))
            throw new LaunchError(400, "重启请求中的实例标识无效", "local_engine_restart_invalid");
        if (force !== undefined && typeof force !== "boolean")
            throw new LaunchError(400, "重启请求只接受 force 布尔值", "local_engine_restart_invalid");
        if (destination.base !== slot.base || !slot.child || !slot.instanceId || (instanceId && instanceId !== slot.instanceId))
            throw new LaunchError(409, "本服务未管理这个确切进程；请从原启动器或本机引擎面板启动受管实例。", "local_engine_not_owned");
        if (slot.updating) throw new LaunchError(409, "引擎正在更新，请稍后重试。", "local_engine_updating");
        if (slot.manualStopActive || slot.stopLock || slot.stopping || slot.pending)
            throw new LaunchError(409, unavailableStop("stopping"), "local_engine_stopping");
        if (!force && stopProblem(driver)) throw new LaunchError(409, unavailableStop("busy"), "local_engine_stop_busy");
        const expected = slot.instanceId, child = slot.child;
        // 显式重启走强制退出以跨越「刚启动保护闸」与卡死时队列探活超时；
        // 非 force 调用已先经 stopProblem 门禁确认无在途任务，force 调用也只收敛不重投。
        await stop(driver, expected, "manual", signal, true);
        // stop() only requests exit; wait for this exact child and the port to be released.
        const deadline = Date.now() + 30_000;
        while (slot.child === child || slot.stopping || await launchPortOccupied(destination)) {
            signal?.throwIfAborted();
            checkTarget(driver, destination);
            if ((slot.child && slot.child !== child) || (slot.child && slot.instanceId !== expected))
                throw new LaunchError(409, "原引擎进程已更换，未执行重启。", "local_engine_not_owned");
            if (Date.now() >= deadline)
                throw new LaunchError(504, "等待原引擎进程退出超时，未启动新实例；请查看引擎日志。", "local_engine_restart_exit_timeout");
            await delay(100);
        }
        const release = await acquire(driver, destination.base, true, { manual: true, signal });
        let launched: Promise<void>;
        try { launched = start(driver, destination, signal); } finally { release(); }
        await launched;
        await ensureReady(driver, destination.base, true);
        return status(driver);
    }

    /** The exact ChildProcess object, original receipt + private launch capability, sole
     * active native and gateway job, plus a closed admission gate are all mandatory.
     * No PID lookup, process groups, taskkill, native disk deletion or paid replay. */
    async function interruptTela(id:string,remote:string,instance:string,signal:AbortSignal):Promise<ManagedTelaStop> {
        const slot=slots.tela, child=slot.child, dest=target("tela");
        const same=()=>!!child&&slot.child===child&&slot.instanceId===instance&&slot.privateInstance===instance&&
            !!dest&&slot.base===dest.base&&target("tela")?.base===dest.base&&!!child.pid&&child.exitCode===null&&child.signalCode===null;
        const busy=()=>slots.unclassified>0||slot.uses>0||slot.updating||!!slot.pending||hasWork("tela",id);
        if(!same() || !dest || !child || signal.aborted)return "identity";
        if(slot.stopLock||slot.stopping||busy())return "busy";
        slot.stopLock="cancel";
        const endpoint=dest.base+"/v1/videos/"+encodeURIComponent(remote);
        const probeSignal=AbortSignal.any([signal,AbortSignal.timeout(2500)]);
        const query=(url:string,auth:boolean)=>fetch(url,{redirect:"error",cache:"no-store",signal:probeSignal,
            headers:auth?engine.tela!.healthHeaders(dest.base):undefined});
        const active=()=>["queued","running"].includes(engine.tasks.getSummary(id)?.status??"");
        try {
            const unauth=await query(endpoint,false);
            await unauth.body?.cancel();
            if(unauth.status!==401)return "identity"; // same-address foreign/open listener is not owned
            const h=await query(dest.base+"/health",true);
            if(!h.ok){await h.body?.cancel();return "unknown";}
            const health=await h.json();
            if(health?.ok!==true||!health.ready||!queueCount(health.jobs_queued)||!queueCount(health.jobs_in_progress))return "unknown";
            if(health.jobs_queued!==0 || health.jobs_in_progress!==1)return "busy";
            const res=await query(endpoint,true);
            if(!res.ok){await res.body?.cancel();return "unknown";}
            const job=await res.json();
            if(job?.id!==remote||job.status!=="in_progress"||!same()||!active()||signal.aborted)return "identity";
            if(busy())return "busy";
            // Subscribe before signalling. An accepted signal is not exit evidence.
            let exited=false;
            const seenExit=()=>{exited=true;};
            child.once("exit",seenExit);
            try {
                if(!child.kill("SIGTERM"))return "unknown";
                slot.stopRequestedBy="cancel";slot.stopping=true;slot.stoppingSince=Date.now();slot.evicted=true;slot.exitUnproven=true;
                const started=Date.now();let escalated=false;
                while(Date.now()-started<4500&&!signal.aborted) {
                    if(exited) {
                        if(!await launchPortOccupied(dest)) {slot.exitUnproven=false;return "exited";}
                    } else if(!escalated&&Date.now()-started>=800&&same()&&active()&&!busy()){
                        // Only the same child handle after the grace window; a Windows direct .exe
                        // is already terminated by TERM. Never signal descendants or a reused PID.
                        escalated=true;child.kill("SIGKILL");
                    }
                    await delay(50);
                }
                return "exit_timeout";
            } finally {child.off("exit",seenExit);}
        } catch {return slot.exitUnproven?"exit_timeout":"unknown";}
        finally {if(slot.stopLock==="cancel")slot.stopLock=undefined;checkSettlement();}
    }
    engine.tela?.bindManaged({capture:()=>{
        const slot=slots.tela;
        if(slot.stopLock==="cancel"||slot.stopping||slot.exitUnproven)throw new LaunchError(409,"原 Tela 正在退出，未提交新任务。","local_engine_stopping");
        return slot.child && slot.base===target("tela")?.base ? slot.privateInstance : undefined;
    },identity:instance=>{
        const slot=slots.tela;
        if(slot.child && slot.instanceId===instance && slot.privateInstance===instance) return "same";
        const record=recordFor("tela");
        return !slot.child && record?.instanceId===instance && record.base===target("tela")?.base ? "recovered":"gone";
    },stop:interruptTela});

    const flights = slots.flights;
    const timeout = Number(env.COMFYUI2API_LAUNCH_TIMEOUT_MS);
    const timeoutMs = Number.isSafeInteger(timeout) && timeout >= 100 && timeout <= 600_000 ? timeout : 120_000;
    async function ensureReady(driver: Driver, url: string, canStart: boolean, notify?: ProvisionNotify, waiterSignal?: AbortSignal, launchPlan?:ModelLaunchPlan, allowUpdating = false, launchFamily?: "h3" | "magi2") {
        waiterSignal?.throwIfAborted();
        const destination = targetOf(url, driver);
        if (!destination) return; // Remote and non-launchable endpoints retain normal execution.
        checkTarget(driver, destination);
        // A caller without launch authority can use an already-ready upstream, but
        // cannot initiate startup or join an unrelated authorized launch.
        if (!canStart) {
            if (await probeTarget(destination.base, driver, { signal: waiterSignal }) === "online") { waiterSignal?.throwIfAborted(); checkTarget(driver, destination); return; }
            throw new LaunchError(403, "按需启动需要经授权的本机连接或 Authorization: Bearer 请求头", "local_engine_start_unauthorized");
        }
        const key = driver + ":" + destination.base;
        let flight = flights.get(key);
        if (flight?.controller.signal.aborted) {
            await flight.promise.catch(() => {});
            waiterSignal?.throwIfAborted();
            return ensureReady(driver, url, canStart, notify, waiterSignal, launchPlan);
        }
        if (!flight) {
            const controller = new AbortController();
            const subscribers = new Set<ProvisionNotify>();
            const broadcast: ProvisionNotify = (event, detail) => {
                for (const subscriber of subscribers) if (!subscriber.signal?.aborted) subscriber(event, detail);
            };
            const signal = AbortSignal.any([controller.signal,stopEpoch(driver)]);
            const expired = new LaunchError(504, "等待本机引擎就绪超时，未提交生成任务；请检查引擎日志", "local_engine_start_timeout");
            let timer: ReturnType<typeof setTimeout>;
            const deadline = new Promise<never>((_, reject) => {
                timer = setTimeout(() => { controller.abort(expired); reject(expired); }, timeoutMs);
            });
            const ready = async () => {
                // 提交前的首次探活用更长超时：忙于载入模型的 ComfyUI 响应可能远慢于常规探活，
                // 误判离线会触发一次多余的启动尝试（端口占用 409）。
                let state = rejectDraining(await probeTarget(destination.base, driver, { signal, timeoutMs: 4_000 }));
                signal.throwIfAborted();
                checkTarget(driver, destination);
                let launched = false;
                if (state === "online") return;
                // 日志优先：触发启动前先把这条写进任务事件，再开始拉进程。
                broadcast("engine_autostart", { driver, base: destination.base, phase: state ?? "offline", timeoutMs });
                launched = true;
                if (!state) await start(driver, destination, signal, broadcast, {launchPlan, allowUpdating, launchFamily});
                // Tela may already be listening while loading; never start another process.
                while (true) {
                    signal.throwIfAborted();
                    checkTarget(driver, destination);
                    const slot = slots[driver];
                    if (slot.port === destination.port && slot.error && !slot.child && !slot.pending && !state)
                        throw new LaunchError(503, slot.error);
                    state = rejectDraining(await probeTarget(destination.base, driver, { signal }));
                    if (state === "online") { if (launched) broadcast("engine_ready", { driver, base: destination.base }); return; }
                    await delay(Math.min(200, timeoutMs), undefined, { signal });
                }
            };
            const pending = Promise.race([ready(), deadline]).finally(() => { clearTimeout(timer); flights.delete(key); });
            flight = { promise: pending, controller, subscribers, waiters: 0 };
            flights.set(key, flight);
        }
        if (flight.waiters > 0) notify?.("engine_handoff_wait", { driver, base: destination.base, reason: "peer_starting" });
        flight.waiters++;
        if (notify) flight.subscribers.add(notify);
        let onAbort: (() => void) | undefined;
        try {
            if (!waiterSignal) await flight.promise;
            else await Promise.race([flight.promise, new Promise<never>((_, reject) => {
                onAbort = () => reject(waiterSignal.reason);
                waiterSignal.addEventListener("abort", onAbort, { once: true });
                if (waiterSignal.aborted) onAbort();
            })]);
        } finally {
            if (onAbort) waiterSignal?.removeEventListener("abort", onAbort);
            if (notify) flight.subscribers.delete(notify);
            if (--flight.waiters === 0 && flights.get(key) === flight) flight.controller.abort();
        }
        waiterSignal?.throwIfAborted();
        checkTarget(driver, destination);
        if (slots[driver].base === destination.base && slots[driver].child) slots[driver].seenOnline = true;
    }

    /** 外部同款空闲实例的严格核验自动交接：
     *  仅当监听进程与配置启动器完全一致（exe 绝对路径 + main.py/serve 入口 + 端口）、
     *  队列空闲且本网关无在途任务时，经 pid/born/signature 二次核验安全停止并等端口释放。
     *  队列明确繁忙则继续等待；身份或队列无法核实才返回 unknown，拒绝交接。 */
    async function autoReleaseExternalPeer(peer: Driver, peerDest: Destination, signal?: AbortSignal): Promise<"released" | "busy" | "unknown"> {
        const lookup = manualContext(peer).lookup();
        // acquire 已排除本网关在途工作；这里再核一次对端占用与队列，不套用人工停止的全局 admission 口径。
        if (!lookup) return "unknown";
        const slot = slots[peer];
        const safeToStop = () => target(peer)?.base === peerDest.base && !slot.child && !slot.pending && !slot.uses && !slot.manualStopActive && !slot.updating && !slot.stopLock && !hasWork(peer);
        if (!safeToStop()) return "busy";
        const identity = await identifyLocalEngine(lookup);
        if (!identity) return "unknown";
        signal?.throwIfAborted();
        const idle = await idleTarget(peerDest, peer);
        signal?.throwIfAborted();
        if (!safeToStop() || idle === false) return "busy";
        if (idle !== true) return "unknown";
        await stopLocalEngine(lookup, identity, () => { signal?.throwIfAborted(); if (!safeToStop()) throw new LaunchError(409, "原引擎当前有任务或配置已变更，未关闭进程。", "local_engine_handoff_identity"); });
        for (let attempt = 0; attempt < 100; attempt++) {
            signal?.throwIfAborted();
            if (!await launchPortOccupied(peerDest)) {
                console.log(`[local-engines] 已自动交接外部空闲 ${peer} 实例 pid=${identity.pid}`);
                return "released";
            }
            await delay(100, undefined, { signal });
        }
        return "unknown";
    }

    // Only engines configured on this gateway's loopback share this resource lane.
    // Never adopt a listener, infer memory release from health, or issue /free to
    // a process whose host memory/exit cannot be verified.
    async function acquire(driver: Driver, url: string, canControl: boolean, opts: {
        signal?: AbortSignal; manual?: boolean; onDemand?: boolean; allowUpdating?: boolean; launchFamily?: "h3" | "magi2";
    } = {}, notify?: ProvisionNotify): Promise<() => void> {
        opts.signal?.throwIfAborted();
        const dest = targetOf(url, driver);
        if (!dest) { opts.signal?.throwIfAborted(); return () => {}; }
        if (calls.state === "after-unknown" && callsOf().enabled)
            throw new LaunchError(409, new UnknownHandoffError().message, "local_engine_handoff_unknown");
        if(slots.tela.exitUnproven) {
            const old=target("tela");
            if(slots.tela.child || slots.tela.stopLock || !old || old.base!==slots.tela.base || await launchPortOccupied(old))
                throw new LaunchError(409,"原 Tela 进程或监听端口尚未确认释放，本次未提交；请查看本机引擎日志。","local_engine_stopping");
            slots.tela.exitUnproven=false;
        }
        const peer = driver === "tela" ? "comfyui" : "tela";
        const slot = slots[driver], other = slots[peer];
        const peerDest = target(peer);
        checkTarget(driver, dest);
        if (!peerDest && !other.child && !other.pending) { await guardOldChild(peer, expectedExecutableFor(peer)); opts.signal?.throwIfAborted(); return beginUse(driver, url, opts.allowUpdating); }
        if (!peerDest || (other.child || other.pending) && other.base !== peerDest.base)
            throw new LaunchError(409, "另一个受管引擎的地址已变更，请先在原启动器停止旧进程。", "local_engine_handoff_identity");
        const peerName = peer === "tela" ? "Tela" : "ComfyUI";
        const controller = new AbortController();
        const waitMs = Number(env.COMFYUI2API_HANDOFF_TIMEOUT_MS);
        const limit = Number.isSafeInteger(waitMs) && waitMs >= 100 && waitMs <= 3_600_000 ? waitMs : 600_000;
        const expired = new LaunchError(504, `等待 ${peerName} 任务完成、队列清空或原进程退出超时；未提交新任务。请查看引擎任务和日志。`, "local_engine_handoff_timeout");
        const timer = setTimeout(() => controller.abort(expired), limit);
        const signal = AbortSignal.any([controller.signal,stopEpoch(driver),...(opts.signal?[opts.signal]:[])]);
        const check = () => {
            signal.throwIfAborted();
            checkTarget(driver, dest);
            if (target(peer)?.base !== peerDest.base || (other.child || other.pending) && other.base !== peerDest.base)
                throw new LaunchError(409, "交接期间引擎地址已改变，请核对本机引擎设置后再提交。", "local_engine_handoff_identity");
        };
        const pause = async () => { try { await delay(180, undefined, { signal }); } catch { signal.throwIfAborted(); } };
        let lastWaitReason: string | undefined;
        const noteWait = (reason: string) => {
            if (lastWaitReason !== reason) { lastWaitReason = reason; notify?.("engine_handoff_wait", { driver, base: url, reason }); }
        };
        const wait = async (reason: string) => {
            noteWait(reason);
            await pause();
        };
        const checkLaunchable = async () => {
            // Never evict a usable peer, managed or external, for a target that cannot run.
            if (!rejectDraining(await probeTarget(dest.base, driver, { signal }))) {
                if (!opts.manual && !opts.onDemand && !slot.evicted)
                    throw new LaunchError(409, "目标引擎离线；请先在本机引擎面板启动，或启用按需启动后再试。", "local_engine_handoff_start_disabled");
                const preflight = await config(driver, dest, undefined, opts.launchFamily);
                if (!preflight.command) throw new LaunchError(409, preflight.reason ?? "请配置本机引擎启动器。", "local_engine_not_configured");
                if (await launchPortOccupied(dest)) throw new LaunchError(409, "目标端口已被占用；未停止另一个引擎。", "local_engine_handoff_identity");
            }
            check();
        };
        slot.waiting++;
        let turn: (() => void) | undefined;
        try {
            if (slots.lane.busy) noteWait("admission_queue");
            turn = await slots.lane.take(signal);
            for (;;) {
                check();
                if (other.updating) throw new LaunchError(409, `${peerName} 正在更新，请稍后再试。`, "local_engine_updating");
                if (other.stopping && Date.now() - (other.stoppingSince ?? Date.now()) > 30_000)
                    throw new LaunchError(504, `${peerName} 已收到退出请求但进程仍在，未启动新引擎；请查看其启动器和日志。`, "local_engine_handoff_exit_timeout");
                if (slot.stopping && slot.stopRequestedBy === "coordination" && Date.now() - (slot.stoppingSince ?? Date.now()) > 30_000)
                    throw new LaunchError(504, "引擎协调退出超过 30 秒仍未完成，未提交新任务；请查看其日志。", "local_engine_handoff_exit_timeout");
                if (slot.manualStopActive) throw stopInterrupt();
                if (other.manualStopActive || other.stopLock || other.stopping || slot.stopping && (slot.stopRequestedBy === "handoff" || slot.stopRequestedBy === "coordination")) { await wait("engine_stopping"); continue; }
                if (other.pending) { await wait("peer_starting"); continue; }
                // One Tela endpoint serves both families by restarting with the family's
                // launch arguments. Only do so when the queue is empty and no work is active.
                if (driver === "tela" && opts.launchFamily && slot.child && slot.launchFamily && slot.launchFamily !== opts.launchFamily) {
                    if (!canControl) throw new LaunchError(403, "切换 Tela 模型家族需要关闭并重启当前引擎；请从本机控制台使用网关 Bearer 授权提交。", "local_engine_handoff_unauthorized");
                    const currentId = slot.instanceId;
                    if (currentId) {
                        try { await stop(driver, currentId, "handoff", signal); }
                        catch (err) {
                            if (err instanceof LaunchError && err.code === "local_engine_starting") { await wait("startup_protection"); continue; }
                            if (!(err instanceof LaunchError) || !["local_engine_stop_busy", "local_engine_stopping", "local_engine_stop_unknown"].includes(err.code)) throw err;
                        }
                    }
                    await wait("family_restart");
                    continue;
                }
                // Protect the gap before a local task row exists and the entire
                // lifetime of accepted/long-video jobs after this HTTP request.
                if (other.uses || hasWork(peer)) { await wait("peer_work"); continue; }
                if (!other.child) {
                    await guardOldChild(peer, expectedExecutableFor(peer, peerDest.port));
                    if (await launchPortOccupied(peerDest)) {
                        check();
                        if (canControl) {
                            await checkLaunchable();
                            const result = await autoReleaseExternalPeer(peer, peerDest, signal);
                            if (result === "released") continue;
                            if (result === "busy") { await wait("peer_work"); continue; }
                        }
                        throw new LaunchError(409, `${peerName} 的本机端口由本服务以外的进程占用，无法核实显存和内存已释放。请在原启动器安全结束该进程，并在「本机引擎」配置两端启动器以便自动交接。`, "local_engine_handoff_external");
                    }
                    check();
                    if (other.child || other.pending || other.uses || hasWork(peer)) continue;
                    return beginUse(driver, url, opts.allowUpdating);
                }
                if (!canControl) throw new LaunchError(403, `切换前需要关闭受管的 ${peerName}；请从本机控制台或使用网关 Bearer 授权提交。`, "local_engine_handoff_unauthorized");
                await checkLaunchable();
                if (other.uses || hasWork(peer)) { await wait("peer_work"); continue; }
                const id = other.instanceId;
                if (id && other.child) {
                    try { await stop(peer, id, "handoff", signal); }
                    catch (err) {
                        if (err instanceof LaunchError && err.code === "local_engine_starting") { await wait("startup_protection"); continue; }
                        if (!(err instanceof LaunchError) || !["local_engine_stop_busy", "local_engine_stopping", "local_engine_stop_unknown"].includes(err.code)) throw err;
                        if (err.code === "local_engine_stop_unknown" && (other.seenOnline || await probeTarget(peerDest.base, peer, { signal }) === "online"))
                            throw new LaunchError(409, `无法从 ${peerName} 核实队列为空，未停止进程或提交任务；请检查原引擎的队列接口与授权。`, "local_engine_handoff_queue_unknown");
                    }
                }
                await wait("handoff_settle");
            }
        } finally { turn?.(); clearTimeout(timer); slot.waiting--; checkSettlement(); }
    }

    async function prepareGeneration(driver: Driver, url: string, canControl: boolean, onDemand: boolean, signal: AbortSignal, notify?: ProvisionNotify, launchFamily?: "h3" | "magi2") {
        signal.throwIfAborted();
        const destination = targetOf(url, driver);
        if (!destination) return () => {};
        const configured = target(driver);
        const separateMagi = driver === "tela"
            && targetOf(engine.telaMagi?.serviceUrl(), "tela")?.base === destination.base
            && configured?.base !== destination.base;
        if (separateMagi) {
            // MAGI-2 has its own TelaH3 service/autostart path, so the H3 process
            // manager must not start or stop it. The shared GPU before/after hook
            // still applies to this local endpoint before submission.
            await fireCustomBefore();
            if (notify) attachCallRecords(undefined, notify);
            signal.throwIfAborted();
            return () => {};
        }
        // Only the configured local engine is managed here; a separate/remote endpoint
        // (e.g. a legacy second Tela address or a test stub) has no local handoff.
        if (!configured || destination.base !== configured.base) return () => {};
        signal=AbortSignal.any([signal,stopEpoch(driver),...(notify?.signal ? [notify.signal] : [])]);

        let release: (() => void) | undefined;
        try {
            // Read before resource handoff; no process is started, stopped or loaded for an invalid model.
            const request = notify?.launchModel;
            const evidence = await resolveLaunchModels(driver,request,env);
            signal.throwIfAborted();
            const launchPlan = modelLaunchPlan(driver,request,evidence,driver==="comfyui" && request && evidence.length ? await gpuCapacityGiB(profileOf(driver).device,env) : undefined);
            if (driver==="tela" && evidence.length===1 && request?.checkpoints.length===1 && telaQuantConflict(evidence[0])) {
                const model=launchPlan!.model[0], file=evidence[0];
                // Require the exact prior native failure against the current file. Hybrid checkpoints
                // can intentionally mix formats; a name or partial header alone is not proof.
                const executable=env.COMFYUI2API_LAUNCH_TELA_EXE;
                const executableMtime=executable && path.isAbsolute(executable) ? await fs.stat(executable).then(s=>s.mtimeMs,()=>undefined):undefined;
                const cutoff=new Date(Math.max(file.mtimeMs,executableMtime??0)).toISOString();
                const candidates=engine.db.prepare(`SELECT error,status,updated_at FROM tasks WHERE kind=? AND status IN ('failed','succeeded') AND json_valid(params_json)
                    AND json_extract(params_json,'$.checkpoint')=? AND updated_at>=?
                    AND (status='succeeded' OR error LIKE '%missing model.diffusion_model.blocks.0.attn.qkv_proj.comfy_quant%')
                    ORDER BY updated_at DESC LIMIT 20`).all(TELA_TASK_KIND,model,cutoff);
                const prior=candidates.find(r=>r.status==="succeeded" || typeof r.error==="string" && r.error.replaceAll("\\","/").toLowerCase().includes(file.file.replaceAll("\\","/").toLowerCase()));
                if(prior?.status==="failed" && typeof prior.error==="string" && prior.error.includes("missing model.diffusion_model.blocks.0.attn.qkv_proj.comfy_quant") && prior.error.replaceAll("\\","/").toLowerCase().includes(file.file.replaceAll("\\","/").toLowerCase())) {
                    notify?.("engine_model_incompatible",{driver,model,reason:"comfy_quant_missing",evidence:"header_and_original_loader_error"});
                    throw new LaunchError(409,"Tela 已证实当前模型的 qkv 量化格式不兼容；未再次启动或生成，请选用兼容工作流/模型或更新权重。","local_engine_model_incompatible");
                }
            }
            signal.throwIfAborted();
            release = await acquire(driver, url, canControl, { onDemand, signal, launchFamily }, notify);
            if(launchPlan) notify?.("engine_model_profile",{driver,...launchPlan,applied:"next_managed_start_only",explicitProfile:profileOf(driver).vram!=="auto"});
            signal.throwIfAborted();
            await fireCustomBefore();
            if (notify) attachCallRecords(undefined, notify);
            signal.throwIfAborted();
            if (onDemand || targetOf(url, driver) && slots[driver].evicted) await ensureReady(driver, url, canControl, notify, signal, launchPlan, false, launchFamily);
            signal.throwIfAborted();
            return release;
        } catch (err) {
            // before may already own the GPU handoff even if no task row was
            // created (e.g. aborted just before readiness). Retain the normal
            // queue/ownership protections, and retry settlement after release.
            if (release && calls.state === "active") armSettlement(driver);
            release?.();
            if (notify?.signal?.aborted) throw new LaunchError(499, "本机资源等待已取消，未提交生成", "local_engine_handoff_cancelled"); throw err; }
    }

    /** H3 (:8765) and MAGI-2 (:8768) are separate Tela processes on the same GPU.
     * Serialize their whole submission lifetime against persisted tela:video work,
     * so one family never runs while the other is still generating. */
    async function takeTelaSubmissionTurn(signal: AbortSignal, notify?: ProvisionNotify): Promise<() => void> {
        signal.throwIfAborted();
        const controller = new AbortController();
        const waitMs = Number(env.COMFYUI2API_HANDOFF_TIMEOUT_MS);
        const limit = Number.isSafeInteger(waitMs) && waitMs >= 100 && waitMs <= 3_600_000 ? waitMs : 600_000;
        const timer = setTimeout(() => controller.abort(new LaunchError(504,
            "等待其他 Tela 任务完成超时；未提交新任务。请查看引擎任务和日志。", "local_engine_handoff_timeout")), limit);
        const combined = AbortSignal.any([controller.signal, stopEpoch("tela"), signal, ...(notify?.signal ? [notify.signal] : [])]);
        let turn: (() => void) | undefined;
        slots.tela.waiting++;
        try {
            turn = await slots.telaSubmissionTurn.take(combined);
            let noted = false;
            for (;;) {
                combined.throwIfAborted();
                if (!hasWork("tela")) return () => { clearTimeout(timer); turn?.(); };
                if (!noted) { notify?.("engine_handoff_wait", { driver: "tela", reason: "tela_gpu_serial" }); noted = true; }
                await delay(180, undefined, { signal: combined });
            }
        } catch (err) {
            clearTimeout(timer);
            turn?.();
            if (notify?.signal?.aborted) throw new LaunchError(499, "本机资源等待已取消，未提交生成", "local_engine_handoff_cancelled");
            throw err;
        } finally {
            slots.tela.waiting--;
            checkSettlement();
        }
    }

    const reportProgress = (driver: Driver, phase: UpdateProgressPhase, label: string, extra: { percent?: number; receivedBytes?: number; totalBytes?: number } = {}) => {
        const prev = slots.updateProgress[driver];
        const at = new Date().toISOString();
        const event: UpdateProgressEvent = { driver, phase, label, at, ...extra };
        slots.updateProgress[driver] = { ...prev, driver, active: phase !== "done" && phase !== "error", phase, label,
            ...(extra.percent !== undefined ? { percent: extra.percent } : { percent: undefined }),
            ...(extra.receivedBytes !== undefined ? { receivedBytes: extra.receivedBytes } : { receivedBytes: undefined }),
            ...(extra.totalBytes !== undefined ? { totalBytes: extra.totalBytes } : { totalBytes: undefined }),
            startedAt: prev.startedAt ?? at, updatedAt: at, history: [...(prev.history ?? []), event].slice(-24) };
    };
    async function update(driver: Driver, expected?: UpdatePair) {
        const slot = slots[driver], other = slots[driver === "tela" ? "comfyui" : "tela"];
        const destination = target(driver);
        if (slot.updating) return updateResult(driver, "blocked", "此引擎正在更新，请稍后重新检查。");
        // Reserve before the first await, shared by all controllers for this engine.
        if (expected) {
            slot.updating = true; slot.updatePort = destination?.port;
            slots.updateProgress[driver] = { driver, active: true, phase: "checking", label: "准备更新 " + (driver === "tela" ? "Tela" : "ComfyUI"), startedAt: new Date().toISOString(), history: [] };
        }
        const onProgress = (event: UpdateProgressEvent) => { if (!expected) return; reportProgress(driver, event.phase, event.label, {
            ...(event.percent !== undefined ? { percent: event.percent } : {}),
            ...(event.receivedBytes !== undefined ? { receivedBytes: event.receivedBytes } : {}),
            ...(event.totalBytes !== undefined ? { totalBytes: event.totalBytes } : {}) }); };
        const beforeWrite = async (allowManagedRunning = false) => {
            if (!destination || target(driver)?.base !== destination.base) return "需要稳定的同机回环目标；请先核对服务端引擎地址。";
            if (slot.updating && !expected) return "此引擎正在更新，请稍后重新检查。";
            if (slot.pending || slot.stopLock || slot.stopping) return "引擎或端口正在使用，请等待启动/退出完成并停止引擎后重新检查。";
            if (slot.child && !(allowManagedRunning && driver === "tela" && slot.base === destination.base && !!slot.instanceId && target(driver)?.base === destination.base))
                return "引擎或端口正在使用，请等待启动/退出完成并停止引擎后重新检查。";
            if (other.updatePort === destination.port || ((other.child || other.pending) && other.port === destination.port))
                return "引擎或端口正在使用，请等待启动/退出完成并停止引擎后重新检查。";
            if (stopProblem(driver)) return "任务正在准备、排队、执行，或无法确认队列为空；请稍后重新检查。";
            if (await launchPortOccupied(destination) && !(allowManagedRunning && slot.child && slot.base === destination.base))
                return "端口上仍有进程。请先用原启动器停止引擎，再重新检查。";
            if (target(driver)?.base !== destination.base || stopProblem(driver)) return "引擎地址或任务状态已改变，请重新检查。";
            return undefined;
        };
        const updateCtx = (pair?: UpdatePair) => ({ env, expected: pair, localBase: destination?.base ?? (driver === "tela" && !engine.tela ? defaultTelaBase : undefined),
            beforeWrite: () => beforeWrite(!!pair ? false : driver === "tela"), dependencies: updateDependencies, onProgress });
        async function applyTelaUpdate(expectedPair: UpdatePair) {
            if (!destination) return updateResult("tela", "blocked", "需要稳定的同机回环目标；请先核对服务端引擎地址。");
            const pre = await localEngineUpdate("tela", updateCtx());
            if (pre.status !== "available" || !pre.canUpdate) return pre;
            if (pre.currentVersion !== expectedPair.currentVersion || pre.latestVersion !== expectedPair.latestVersion)
                return updateResult("tela", "blocked", "版本在检查后发生了变化，请重新检查并确认。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
            if (slot.pending || slot.stopLock || slot.stopping || slot.manualStopActive)
                return updateResult("tela", "blocked", "引擎或端口正在使用，请等待启动/退出完成并停止引擎后重新检查。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
            const problem = stopProblem("tela");
            if (problem) return updateResult("tela", "available", unavailableStop(problem), false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
            let stoppedManaged = false;
            if (slot.child) {
                if (!slot.instanceId || slot.base !== destination.base || target("tela")?.base !== destination.base)
                    return updateResult("tela", "blocked", "本服务未管理这个确切进程；请刷新后确认，或使用原启动器。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
                const idle = await idleTarget(destination, "tela");
                if (idle !== true) return updateResult("tela", "available", unavailableStop(idle === false ? "busy" : "unknown"), false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
                const instanceId = slot.instanceId;
                reportProgress("tela", "restarting", "停止受管 Tela 引擎");
                try { await stop("tela", instanceId, "manual"); }
                catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    return updateResult("tela", "blocked", message, false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
                }
                reportProgress("tela", "restarting", "等待 Tela 进程退出");
                const deadline = Date.now() + 30_000;
                while (slot.child || slot.stopping || slot.pending || await launchPortOccupied(destination)) {
                    if (target("tela")?.base !== destination.base)
                        return updateResult("tela", "blocked", "引擎地址已变更，更新已停止。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
                    if (Date.now() >= deadline)
                        return updateResult("tela", "unknown", "等待 Tela 进程退出超时，未执行更新；请查看引擎日志。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
                    await delay(100);
                }
                stoppedManaged = true;
            } else {
                const health = await observeTarget(destination.base, "tela");
                if (health) return updateResult("tela", "blocked", "检测到非本服务管理的 Tela 正在运行；请先在原启动器安全停止后再更新。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
                if (await launchPortOccupied(destination)) return updateResult("tela", "blocked", "端口上仍有非本服务管理的进程；请先安全停止后再更新。", false, { currentVersion: pre.currentVersion, latestVersion: pre.latestVersion });
            }
            const result = await localEngineUpdate("tela", { env, expected: expectedPair, localBase: destination.base, beforeWrite: () => beforeWrite(false), dependencies: updateDependencies, onProgress });
            if (result.status !== "updated") {
                if (stoppedManaged) {
                    try {
                        const release = await acquire("tela", destination.base, true, { manual: true, allowUpdating: true });
                        let launched;
                        try { launched = start("tela", destination, undefined, undefined, { allowUpdating: true, launchFamily: slots.tela.launchFamily }); } finally { release(); }
                        await launched;
                        await ensureReady("tela", destination.base, true, undefined, undefined, undefined, true, slots.tela.launchFamily);
                        result.message += " 已尝试重新启动更新前的 Tela。";
                    } catch {
                        result.message += " 更新失败后自动重启也未成功；请在本机引擎面板检查。";
                    }
                }
                return result;
            }
            try {
                reportProgress("tela", "restarting", "启动并验证更新后的 Tela");
                const release = await acquire("tela", destination.base, true, { manual: true, allowUpdating: true });
                let launched;
                try { launched = start("tela", destination, undefined, undefined, { allowUpdating: true, launchFamily: slots.tela.launchFamily }); } finally { release(); }
                await launched;
                await ensureReady("tela", destination.base, true, undefined, undefined, undefined, true, slots.tela.launchFamily);
                result.message = "Tela 已更新并重启验证通过。";
                reportProgress("tela", "done", "Tela 已更新并重启验证通过");
                return result;
            } catch (err) {
                return updateResult("tela", "unknown", `Tela 程序已更新，但重启验证失败：${err instanceof Error ? err.message : String(err)}。请检查引擎日志。`, false,
                    { currentVersion: result.currentVersion, latestVersion: result.latestVersion });
            }
        }
        try {
            const result = driver === "tela" && expected ? await applyTelaUpdate(expected) : await localEngineUpdate(driver, updateCtx(expected));
            if (expected) reportProgress(driver, result.status === "updated" ? "done" : "error",
                result.status === "updated" ? "更新完成" : "更新结束：" + result.message);
            return result;
        } finally { if (expected) { slot.updating = false; slot.updatePort = undefined; } }
    }

    let nextTerminalAt = 0;
    async function handle(method: string, pathname: string, body: () => Promise<Record<string, unknown>>,
        capabilities?: { onDemand: boolean; generationEnabled: boolean; signal?: AbortSignal; localDesktop?: boolean; logRevision?: string | null; redact?: string[] }): Promise<JsonResult> {
        try {
            if (method === "GET" && pathname === "/api/local-engines") {
                // Read-only evidence: an idle worker is only startable when the actual dispatch
                // setting allows it and the configured local destination passes launch preflight.
                const rows = await Promise.all((["comfyui", "tela"] as const).map(driver => status(driver, capabilities?.onDemand)));
                return { status: 200, body: { data: rows.map(row => ({ ...row, generationEnabled: capabilities?.generationEnabled })),
                    calls: callsOf(), callsHandoff: { state: calls.state,
                        ...(calls.pendingReturnId ? { pendingReturnId: calls.pendingReturnId } : {}),
                        ...(calls.autoVerifying ? { autoVerifying: true } : {}) },
                    updateProgress: slots.updateProgress, canvasVideoStream: canvasVideoStream.status() } };
            }
            if (pathname === "/api/local-engines/calls" && method === "PUT") {
                const configured = parseCalls(await body());
                engine.settings.set(callsKey, configured);
                return { status: 200, body: { calls: configured, callsHandoff: { state: calls.state,
                    ...(calls.pendingReturnId ? { pendingReturnId: calls.pendingReturnId } : {}) } } };
            }
            if (pathname === "/api/local-engines/calls/batch-hold" && method === "POST") {
                const input = await body();
                if (Object.keys(input).some(key => !["id", "ttlMs"].includes(key))
                    || typeof input.id !== "string" || !input.id.trim() || input.id.length > 128
                    || (input.ttlMs !== undefined && (typeof input.ttlMs !== "number" || !Number.isSafeInteger(input.ttlMs) || input.ttlMs < 10_000 || input.ttlMs > 600_000)))
                    return errorResult(400, "批次持有参数无效：需 1-128 字符的 id，可选 10000-600000 毫秒的 ttlMs");
                const ttlMs = typeof input.ttlMs === "number" ? input.ttlMs : 120_000;
                return { status: 200, body: { ok: true, holds: batchHolds.renew(input.id.trim(), ttlMs) } };
            }
            if (pathname === "/api/local-engines/calls/batch-hold/release" && method === "POST") {
                const input = await body();
                if (Object.keys(input).length !== 1 || typeof input.id !== "string" || !input.id.trim())
                    return errorResult(400, "释放批次持有必须携带 id");
                return { status: 200, body: { ok: true, holds: batchHolds.release(input.id.trim()) } };
            }
            if ((pathname === "/api/local-engines/calls/confirm-return" || pathname === "/api/local-engines/tela/confirm-return") && method === "POST") {
                const input = await body();
                if (Object.keys(input).length !== 1 || typeof input.pendingReturnId !== "string") {
                    return errorResult(400, "解除暂停必须确认这次自定义调用");
                }
                if (!calls.confirmReturn(input.pendingReturnId)) return errorResult(409, "这次交接已变化，请刷新后核对", "local_engine_handoff_changed");
                return { status: 200, body: { calls: callsOf(), callsHandoff: { state: calls.state } } };
            }
            const progressMatch = /^\/api\/local-engines\/(comfyui|tela)\/update\/progress$/.exec(pathname);
            if (progressMatch && method === "GET") return { status: 200, body: slots.updateProgress[progressMatch[1] as Driver] };
            const consoleMatch = /^\/api\/local-engines\/(comfyui|tela)\/(logs|terminal)$/.exec(pathname);
            if (consoleMatch) {
                const driver = consoleMatch[1] as Driver;
                const cwd = driver === "comfyui" ? env.COMFYUI2API_LAUNCH_COMFYUI_ROOT : env.COMFYUI2API_LAUNCH_TELA_EXE && path.dirname(env.COMFYUI2API_LAUNCH_TELA_EXE);
                const spec = cwd && capabilities?.localDesktop ? nativeConsoleSpec(cwd, env) : null;
                if (consoleMatch[2] === "logs" && method === "GET") {
                    const privateId = slots.tela.privateInstance ?? recordFor("tela")?.instanceId;
                    const privateKey = privateId ? readPrivateTelaKey(engine.dirs.dataDir, privateId) : undefined;
                    const values = [...(capabilities?.redact ?? []), ...Object.entries(env).filter(([k]) => /(?:key|token|secret|passw|credential)/i.test(k)).map(([,v]) => v), privateKey].filter((v): v is string => !!v && v.length > 2);
                    try { return { status: 200, body: await engineConsoleTail(engine.dirs.dataDir, driver, capabilities?.logRevision ?? null, !!slots[driver].child, !!spec, values) }; }
                    catch { return errorResult(503, "读取引擎日志失败；请检查网关日志目录权限"); }
                }
                if (consoleMatch[2] === "terminal" && method === "POST") {
                    if (Object.keys(await body()).length) return errorResult(400, "本机终端不接受命令、路径或其他参数");
                    if (!spec) return errorResult(409, "仅支持在网关本机 Windows 桌面打开已配置的引擎目录");
                    if (Date.now() < nextTerminalAt) return errorResult(429, "请稍后再打开终端");
                    nextTerminalAt = Date.now() + 3000;
                    try { await openNativeConsole(spec); return { status: 200, body: { opened: true } }; }
                    catch { return errorResult(409, "无法打开本机终端；请确认网关运行在已登录的 Windows 桌面"); }
                }
                return errorResult(405, "不支持的操作");
            }
            const match = /^\/api\/local-engines\/(comfyui|tela)\/(settings|start|stop|restart|manual-stop-preview|manual-stop|update)$/.exec(pathname);
            if (!match) return errorResult(404, "启动入口不存在");
            const driver = match[1] as Driver;
            if (match[2] === "update" && (method === "GET" || method === "POST")) {
                let expected: UpdatePair | undefined;
                if (method === "POST") {
                    const input = await body();
                    if (Object.keys(input).length !== 2 || typeof input.currentVersion !== "string" || typeof input.latestVersion !== "string"
                        || !/^(?:[a-f0-9]{40}|v[0-9.]{1,32})$/.test(input.currentVersion) || !/^(?:[a-f0-9]{40}|v[0-9.]{1,32})$/.test(input.latestVersion))
                        return errorResult(400, "更新请求必须且只能携带上次检查获得的 currentVersion 和 latestVersion");
                    expected = { currentVersion: input.currentVersion, latestVersion: input.latestVersion };
                }
                return { status: 200, body: await update(driver, expected) };
            }
            if (method==="POST" && (match[2]==="manual-stop-preview" || match[2]==="manual-stop")) {
                const input=await body();
                const ctx=manualContext(driver);
                if (match[2]==="manual-stop-preview") {
                    if (Object.keys(input).length) return errorResult(400,"关闭确认不接受端口或进程参数");
                    return {status:200,body:await manual[driver].preview(ctx)};
                }
                if (Object.keys(input).length!==1 || typeof input.confirmationId!=="string") return errorResult(400,"缺少此次关闭确认标识");
                return {status:200,body:await manual[driver].confirm(ctx,input.confirmationId)};
            }
            if (match[2] === "settings" && method === "PUT") {
                const input = await body();
                // A pre-upgrade installation may still have global-call settings under
                // the Tela profile. Preserve them when saving Tela startup parameters.
                const legacyCalls = driver === "tela" && input.calls === undefined ? profileOf("tela").calls : undefined;
                engine.settings.set(`local-engines.${driver}`, parseProfile(driver, {
                    ...input, ...(driver === "comfyui" ? { attention: input.attention === undefined ? profileOf(driver).attention ?? "auto" : input.attention, reserveVramGb: input.reserveVramGb === undefined ? profileOf(driver).reserveVramGb ?? null : input.reserveVramGb } : {}), ...(legacyCalls ? { calls: legacyCalls } : {}),
                }));
                return { status: 200, body: await status(driver) };
            }
            if (match[2] === "start" && method === "POST") {
                const input = await body();
                if (Object.keys(input).length) return errorResult(400, "启动请求不得携带命令或参数；请先保存启动设置");
                const dest = target(driver);
                if (!dest) throw new LaunchError(409, "只能启动已配置的同机回环 HTTP 引擎");
                const release = await acquire(driver, dest.base, true, { manual: true, signal: capabilities?.signal });
                let launched: Promise<void>;
                try { launched = start(driver, dest, capabilities?.signal); } finally { release(); }
                await launched;
                return { status: 200, body: await status(driver) };
            }
            if (match[2] === "stop" && method === "POST") {
                const input = await body();
                const keys = Object.keys(input);
                if (typeof input.instanceId !== "string" || keys.some(key => key !== "instanceId" && key !== "force")
                    || (input.force !== undefined && typeof input.force !== "boolean"))
                    return errorResult(400, "关闭请求必须携带当前进程标识，只能附加 force 布尔值");
                await stop(driver, input.instanceId, "manual", undefined, input.force === true);
                return { status: 200, body: await status(driver) };
            }
            if (match[2] === "restart" && method === "POST") {
                const input = await body();
                if (Object.keys(input).some(key => key !== "instanceId" && key !== "force"))
                    return errorResult(400, "重启请求只接受 instanceId 与 force 参数");
                return { status: 200, body: await restart(driver, input, capabilities?.signal) };
            }
            return errorResult(405, "不支持的操作");
        } catch (error) {
            if (error instanceof LaunchError || error instanceof ManualStopError) return errorResult(error.status, error.message, error.code);
            throw error;
        }
    }
    return Object.assign(handle, { ensureReady, beginUse, acquire, prepareGeneration, takeTelaSubmissionTurn, beginMediaSubmission, preparingMedia: () => slots.admissions > 0, stopEpoch, fireCustomBefore,
        noteCanvasVideoSubmission: (requestId: string, telaContinuation?: boolean) => canvasVideoStream.noteSubmission(requestId, telaContinuation ? { telaContinuation: true } : undefined),
        canvasVideoStreamContinuationMode: () => canvasVideoStream.status().continuationMode,
        canvasVideoStreamStatus: () => canvasVideoStream.status(),
        attachCustomCallRecords: (target: string | ProvisionNotify) => typeof target === "string" ? attachCallRecords(target) : attachCallRecords(undefined, target),
        disposeCustomCalls: () => { disposed = true; calls.close(); unsubscribeBatchHolds(); for (const timer of Object.values(settleRetryTimers)) if (timer) clearTimeout(timer); slots.onDrained.delete(recheckAfterAdmissions); unsubscribeCalls(); } });
}
