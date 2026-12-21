import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import type { Engine } from "./engine.js";
import type { ApiResult } from "./workflow-api.js";
type JsonResult = Extract<ApiResult, { body: unknown }>; 

type Driver = "comfyui" | "tela";
type Profile = { device: number | null; vram: "auto" | "low" | "high" | "none"; idleUnload: number | null };
type Phase = "disabled" | "offline" | "starting" | "online" | "failed";
type Destination = { base: string; port: number };
type State = { port?: number; child?: ChildProcess; pending?: Promise<void>; startedAt?: number; error?: string };
const defaults: Profile = { device: null, vram: "auto", idleUnload: null };

export class LaunchError extends Error {
    constructor(readonly status: number, message: string, readonly code = "local_engine_start_failed") { super(message); }
}
const errorResult = (status: number, message: string): JsonResult => ({ status, body: { error: { message } } });

function parseProfile(driver: Driver, input: Record<string, unknown>): Profile {
    const { device = null, vram = "auto", idleUnload = null } = input;
    const allowed = driver === "comfyui" ? ["device", "vram"] : ["device", "idleUnload"];
    if (Object.keys(input).some((key) => !allowed.includes(key))) throw new LaunchError(400, "包含不支持的启动参数");
    const integer = (x: unknown, max: number) => x === null || (typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= max);
    if (!integer(device, 255) || !integer(idleUnload, 86_400) || !["auto", "low", "high", "none"].includes(vram as string)) {
        throw new LaunchError(400, "GPU 编号、显存模式或空闲卸载秒数无效");
    }
    return { device, vram, idleUnload } as Profile;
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

async function probe(base: string, driver: Driver, signal?: AbortSignal): Promise<"online" | "starting" | null> {
    try {
        const response = await fetch(base + (driver === "tela" ? "/health" : "/system_stats"), {
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(900)]) : AbortSignal.timeout(900), redirect: "error",
        });
        if (!response.ok) { await response.body?.cancel(); return null; }
        const body = await response.json();
        if (driver === "tela") return body?.ok === true && typeof body?.ready === "boolean" ? body.ready ? "online" : "starting" : null;
        return body?.system && Array.isArray(body.devices) ? "online" : null;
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

function configuredCommand(driver: Driver, profile: Profile, port: number, env: NodeJS.ProcessEnv) {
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
    let extra: unknown;
    try { extra = JSON.parse(env[prefix + "_ARGS"] || "[]"); } catch { throw new LaunchError(409, "服务端附加参数必须是 JSON 字符串数组"); }
    if (!Array.isArray(extra) || extra.some((v) => typeof v !== "string" || v.includes("\0") || v === "--" || /^--(?:listen|port|cuda-device|device|idle-unload-seconds|lowvram|normalvram|highvram|novram|gpu-only|cpu)(?:=|$)/.test(v))) {
        throw new LaunchError(409, "服务端附加参数无效；监听地址、端口和可在页面设置的参数不能在这里覆盖");
    }
    const args = driver === "comfyui"
        ? [path.join(root!, "main.py"), ...extra, "--disable-auto-launch", "--listen", "127.0.0.1", "--port", String(port),
            ...(profile.device === null ? [] : ["--cuda-device", String(profile.device)]),
            ...(profile.vram === "auto" ? [] : [profile.vram === "none" ? "--novram" : `--${profile.vram}vram`])]
        : ["serve", ...extra, "--listen", `127.0.0.1:${port}`,
            ...(profile.device === null ? [] : ["--device", String(profile.device)]),
            ...(profile.idleUnload === null ? [] : ["--idle-unload-seconds", String(profile.idleUnload)])];
    // Do not inherit the gateway's bearer credentials or unrelated service secrets.
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_.*|VIRTUAL_ENV|PYTHON.*|LD_LIBRARY_PATH|CUDA_.*|NVIDIA_.*|HF_HOME|HF_HUB_CACHE|XDG_CACHE_HOME|COMFYUI_MODELS)$/i.test(key) || (driver === "tela" && /^TELA_/i.test(key))));
    if (driver === "tela" && env.COMFYUI2API_TELA_API_KEY) childEnv.TELA_API_KEY = env.COMFYUI2API_TELA_API_KEY;
    return { executable, args, cwd: driver === "comfyui" ? root : path.dirname(executable), env: childEnv };
}

// GET and POST use the same preflight. Only inspect trusted deployment paths; never echo their values.
async function requireFile(file: string, mode: number, hint: string) {
    try {
        if (!(await fs.stat(file)).isFile()) throw new Error();
        await fs.access(file, mode);
    } catch { throw new LaunchError(409, hint); }
}

export function localEngineApi(engine: Engine, env = process.env) {
    const slots: Record<Driver, State> = { comfyui: {}, tela: {} };
    const target = (driver: Driver) => targetOf(driver === "comfyui" ? engine.bridge.getUrl() : engine.tela?.serviceUrl(), driver);
    // ComfyUI considers itself ready only when the actual system-stats endpoint responds.
    const profileOf = (driver: Driver): Profile => ({ ...defaults, ...(engine.settings.get(`local-engines.${driver}`) as Partial<Profile> ?? {}) });
    async function config(driver: Driver, destination = target(driver)) {
        if (!destination) return { destination, reason: driver === "tela"
            ? "请为服务端 COMFYUI2API_TELA_URL 设置同机回环 HTTP 地址（可带 /v1）"
            : "当前 ComfyUI 默认实例不是同机回环 HTTP 地址；远程实例需独立启动" };
        try {
            const command = configuredCommand(driver, profileOf(driver), destination.port, env);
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
    async function status(driver: Driver) {
        const slot = slots[driver];
        const { destination, reason } = await config(driver);
        const actual = destination ? await probe(destination.base, driver) : null;
        const same = destination?.port === slot.port;
        const phase: Phase = actual ?? (same && (slot.child || slot.pending) ? "starting" : reason ? "disabled" : same && slot.error ? "failed" : "offline");
        const profile = profileOf(driver);
        const notice = phase === "starting" && same && slot.startedAt !== undefined && Date.now() - slot.startedAt >= 120_000
            ? `进程启动已超过 2 分钟，健康检查仍未就绪。请查看数据目录的 engine-logs/${driver}.log；不会重复启动。` : undefined;
        return { driver, phase, configured: !reason, reason, notice, error: phase === "failed" ? slot.error : undefined,
            url: destination?.base, profile: driver === "comfyui" ? { device: profile.device, vram: profile.vram } : { device: profile.device, idleUnload: profile.idleUnload } };
    }
    function checkTarget(driver: Driver, expected: Destination) {
        if (target(driver)?.base !== expected.base) throw new LaunchError(409, "引擎地址已变更，本次未提交，请重试", "local_engine_target_changed");
    }

    function start(driver: Driver, destination: Destination | null, signal?: AbortSignal): Promise<void> {
        if (!destination) throw new LaunchError(409, "只能启动已配置的同机回环 HTTP 引擎");
        checkTarget(driver, destination);
        const slot = slots[driver];
        if (slot.pending || slot.child) {
            if (slot.port !== destination.port) throw new LaunchError(409, "原地址的引擎仍在启动或运行，未启动其他端口");
            return slot.pending ?? Promise.resolve();
        }
        const other = slots[driver === "comfyui" ? "tela" : "comfyui"];
        if ((other.pending || other.child) && other.port === destination.port) throw new LaunchError(409, "另一个引擎正在使用该端口");
        // Reserve before the first await, including against the other driver and manual starts.
        slot.port = destination.port;
        slot.error = undefined;
        const launching = Promise.resolve().then(async () => {
            const { command, reason } = await config(driver, destination);
            if (!command) throw new LaunchError(409, reason ?? "引擎未配置", "local_engine_not_configured");
            if (await probe(destination.base, driver, signal)) return;
            // The launcher binds v4; localhost clients may prefer ::1. Neither may have a foreign listener.
            if (await occupied(destination.port) || (new URL(destination.base).hostname === "localhost" && await occupied(destination.port, "::1"))) throw new LaunchError(409, "端口已被占用，未重复启动");
            const logDir = path.join(engine.dirs.dataDir, "engine-logs");
            await fs.mkdir(logDir, { recursive: true });
            const log = await fs.open(path.join(logDir, `${driver}.log`), "a", 0o600);
            try {
                checkTarget(driver, destination);
                signal?.throwIfAborted();
                const child = spawn(command.executable, command.args, { cwd: command.cwd, env: command.env, shell: false,
                    detached: true, windowsHide: true, stdio: ["ignore", log.fd, log.fd] });
                slot.child = child;
                slot.startedAt = Date.now();
                const ended = (message: string) => { if (slot.child === child) { slot.child = undefined; slot.startedAt = undefined; slot.error = message; } };
                child.once("exit", (code, signal) => ended(`引擎已退出（${code ?? signal}）；请查看 engine-logs/${driver}.log`));
                child.once("error", () => ended(`无法启动引擎；请查看 engine-logs/${driver}.log`));
                await new Promise<void>((resolve, reject) => {
                    child.once("spawn", resolve);
                    child.once("error", () => reject(new LaunchError(409, "无法启动已配置的引擎，请检查运行权限")));
                });
                child.unref();
            } finally { await log.close(); }
        }).catch(error => {
            if (error instanceof LaunchError) slot.error = error.message;
            throw error;
        }).finally(() => { slot.pending = undefined; });
        slot.pending = launching;
        return launching;
    }

    const flights = new Map<string, Promise<void>>();
    const timeout = Number(env.COMFYUI2API_LAUNCH_TIMEOUT_MS);
    const timeoutMs = Number.isSafeInteger(timeout) && timeout >= 100 && timeout <= 600_000 ? timeout : 120_000;
    async function ensureReady(driver: Driver, url: string, bearer: boolean) {
        const destination = targetOf(url, driver);
        if (!destination) return; // Remote and non-launchable endpoints retain normal execution.
        checkTarget(driver, destination);
        // A query token or an unsecured server can use an already-ready upstream, but
        // cannot initiate or grant startup, even by joining an unrelated authorized request.
        if (!bearer) {
            if (await probe(destination.base, driver) === "online") { checkTarget(driver, destination); return; }
            throw new LaunchError(403, "按需启动需要服务端令牌和 Authorization: Bearer 请求头", "local_engine_start_unauthorized");
        }
        const key = driver + ":" + destination.base;
        let flight = flights.get(key);
        if (!flight) {
            const controller = new AbortController();
            const { signal } = controller;
            const expired = new LaunchError(504, "等待本机引擎就绪超时，未提交生成任务；请检查引擎日志", "local_engine_start_timeout");
            let timer: ReturnType<typeof setTimeout>;
            const deadline = new Promise<never>((_, reject) => {
                timer = setTimeout(() => { controller.abort(expired); reject(expired); }, timeoutMs);
            });
            const ready = async () => {
                let state = await probe(destination.base, driver, signal);
                signal.throwIfAborted();
                checkTarget(driver, destination);
                if (state === "online") return;
                if (!state) await start(driver, destination, signal);
                // Tela may already be listening while loading; never start another process.
                while (true) {
                    signal.throwIfAborted();
                    checkTarget(driver, destination);
                    const slot = slots[driver];
                    if (slot.port === destination.port && slot.error && !slot.child && !slot.pending && !state)
                        throw new LaunchError(503, slot.error);
                    state = await probe(destination.base, driver, signal);
                    if (state === "online") return;
                    await new Promise(resolve => setTimeout(resolve, Math.min(200, timeoutMs)));
                }
            };
            flight = Promise.race([ready(), deadline]).finally(() => { clearTimeout(timer); flights.delete(key); });
            flights.set(key, flight);
        }
        await flight;
        checkTarget(driver, destination);
    }

    async function handle(method: string, pathname: string, body: () => Promise<Record<string, unknown>>): Promise<JsonResult> {
        try {
            if (method === "GET" && pathname === "/api/local-engines") {
                return { status: 200, body: { data: await Promise.all((["comfyui", "tela"] as const).map(status)) } };
            }
            const match = /^\/api\/local-engines\/(comfyui|tela)\/(settings|start)$/.exec(pathname);
            if (!match) return errorResult(404, "启动入口不存在");
            const driver = match[1] as Driver;
            if (match[2] === "settings" && method === "PUT") {
                engine.settings.set(`local-engines.${driver}`, parseProfile(driver, await body()));
                return { status: 200, body: await status(driver) };
            }
            if (match[2] === "start" && method === "POST") {
                const input = await body();
                if (Object.keys(input).length) return errorResult(400, "启动请求不得携带命令或参数；请先保存启动设置");
                await start(driver, target(driver));
                return { status: 200, body: await status(driver) };
            }
            return errorResult(405, "不支持的操作");
        } catch (error) {
            if (error instanceof LaunchError) return errorResult(error.status, error.message);
            throw error;
        }
    }
    return Object.assign(handle, { ensureReady });
}
