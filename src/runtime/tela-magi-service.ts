import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sharedTelaBudgets } from "./tela-budget.js";

/**
 * On-demand launcher for the MAGI-2 Tela endpoint (:8768) used by Media2API.
 *
 * Both H3 (:8765) and MAGI-2 (:8768) now run the official sfumato tela 0.6.4
 * binary. They stay as two resident endpoints because `--text-encoder` is a
 * single global CLI option while the two families require different encoders.
 * A shared FIFO gate in local-engines serializes their whole submission
 * lifetime so they never compete for the same GPU.
 *
 * The MAGI-2 INT4 ConvRot checkpoint is ~245 GB and streams from disk, so the
 * service is started with `--start-free` and explicit budgets; eager residency
 * OOMs on a 32 GB card. The process is started hidden (windowsHide) and unref'd
 * so it outlives the gateway and later calls just reuse a healthy listener.
 *
 * Wan2.2_VAE.pth and ear_vae.pyt are kept in official safetensors format inside
 * their original .pth/.pyt filenames (converted from the legacy AIwood PyTorch
 * ZIP archives with scripts/convert-tela-vae.py). Upstream tela 0.6.4 has no
 * .tmap / TELA_STUDIO_* support, so a ZIP archive is rejected with a clear
 * conversion hint.
 */
export type TelaMagiServiceConfig = {
    exe: string;
    studioRoot: string;
    modelsRoot: string;
    wanArchive: string;
    earArchive: string;
    tmapDir: string;
    workDir: string;
    logFile: string;
    vramBudget: string;
    ramBudget: string;
    startupTimeoutMs: number;
};

const DEFAULT_ROOT = "D:\\TelaMAGI2";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        return LOOPBACK.has(parsed.hostname);
    } catch {
        return false;
    }
}

export function defaultTelaMagiServiceConfig(env: NodeJS.ProcessEnv = process.env): TelaMagiServiceConfig {
    const root = env.COMFYUI2API_TELA_MAGI_ROOT?.trim() || DEFAULT_ROOT;
    const studioRoot = env.COMFYUI2API_TELA_MAGI_STUDIO?.trim() || path.join(root, "AIwood-MAGI2-VOVR");
    const modelsRoot = env.COMFYUI2API_TELA_MAGI_MODELS?.trim() || path.join(root, "models");
    const workDir = env.COMFYUI2API_TELA_MAGI_WORK?.trim() || path.join(root, "work-serve");
    const budgets = sharedTelaBudgets(env);
    return {
        exe: env.COMFYUI2API_TELA_MAGI_EXE?.trim() || "D:\\Tela\\bin\\tela.exe",
        studioRoot,
        modelsRoot,
        wanArchive: env.COMFYUI2API_TELA_MAGI_WAN?.trim() || path.join(modelsRoot, "vae", "Wan2.2_VAE.pth"),
        earArchive: env.COMFYUI2API_TELA_MAGI_EAR?.trim() || path.join(modelsRoot, "vae", "ear_vae.pyt"),
        tmapDir: path.join(studioRoot, "cache"),
        workDir,
        logFile: env.COMFYUI2API_TELA_MAGI_LOG?.trim() || path.join(root, "tela-magi-serve.log"),
        ...budgets,
        startupTimeoutMs: 120_000,
    };
}

export type TelaWindowPlan = {
    windows: number;
    source: "runtime_log";
    totalT?: number;
    windowT?: number;
    estimatedSingleMiB?: number;
};

/** Diagnostic cursor only: log lines are not associated with a remote request ID. */
export function telaMagiWindowLogOffset(config: TelaMagiServiceConfig): number | undefined {
    try { return fs.statSync(config.logFile).size; } catch { return undefined; }
}

/** Unattributed service-level observation, never proof about one render. Absence is unknown. */
export function telaMagiWindowPlanSince(config: TelaMagiServiceConfig, offset: number): TelaWindowPlan | undefined {
    if (!Number.isSafeInteger(offset) || offset < 0) return;
    let fd: number | undefined;
    try {
        fd = fs.openSync(config.logFile, "r");
        const size = fs.fstatSync(fd).size;
        if (offset > size || size - offset > 1024 * 1024) return;
        const bytes = Buffer.alloc(size - offset);
        let read = 0;
        while (read < bytes.length) {
            const count = fs.readSync(fd, bytes, read, bytes.length - read, offset + read);
            if (!count) break;
            read += count;
        }
        const text = bytes.toString("utf8", 0, read);
        const pattern = /window auto-windowed total_t=(\d+) -> win_t=(\d+) windows=(\d+) est_single_mb=([\d.]+)/g;
        let match: RegExpExecArray | null;
        let plan: TelaWindowPlan | undefined;
        while ((match = pattern.exec(text))) plan = {
            source: "runtime_log", totalT: Number(match[1]), windowT: Number(match[2]),
            windows: Number(match[3]), estimatedSingleMiB: Number(match[4]),
        };
        return plan;
    } catch {
        return;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

export function telaMagiServeEnv(config: TelaMagiServiceConfig, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return { ...base };
}

/** Safetensors has an 8-byte little-endian header length followed by a JSON header.
 * The AIwood Studio conversion replaces the original PyTorch ZIP archives with
 * safetensors in place, keeping the .pth/.pyt extensions. */
function isSafetensors(file: string): boolean {
    try {
        const fd = fs.openSync(file, "r");
        try {
            const head = Buffer.alloc(8);
            if (fs.readSync(fd, head, 0, 8, 0) !== 8) return false;
            const headerBytes = head.readBigUInt64LE(0);
            const size = fs.fstatSync(fd).size;
            if (headerBytes <= 0n || headerBytes > 64n * 1024n * 1024n || headerBytes > BigInt(size - 8)) return false;
            const body = Buffer.alloc(Number(headerBytes));
            if (fs.readSync(fd, body, 0, body.length, 8) !== body.length) return false;
            const parsed = JSON.parse(body.toString("utf8"));
            return !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

export type TelaMagiVaeBindings = {
    audioVae: string;
    videoVae: string;
    tensorMapsNeeded: boolean;
    env: NodeJS.ProcessEnv;
};

export function telaMagiVaeBindings(config: TelaMagiServiceConfig): TelaMagiVaeBindings {
    for (const [role, file] of [["video", config.wanArchive], ["audio", config.earArchive]] as const) {
        if (!isSafetensors(file)) throw new Error(
            `官方 Tela 0.6.4 需要 safetensors 格式的 ${role} VAE：${file}；` +
            "请用 scripts/convert-tela-vae.py 从 PyTorch ZIP 转换后再启动。");
    }
    return {
        audioVae: config.earArchive,
        videoVae: config.wanArchive,
        tensorMapsNeeded: false,
        env: {},
    };
}

export function telaMagiServeArgs(config: TelaMagiServiceConfig, port: number): string[] {
    const models = config.modelsRoot;
    const diffusion = path.join(models, "diffusion_models");
    const vae = telaMagiVaeBindings(config);
    return [
        "serve", "--port", String(port),
        "--models", models,
        "--checkpoint", path.join(diffusion, "model.safetensors.index.json"),
        "--text-encoder", path.join(models, "text_encoders", "model.safetensors.index.json"),
        "--tokenizer", path.join(models, "text_encoders", "tokenizer.json"),
        "--turbo-vae", path.join(models, "turbo_vae", "model.safetensors"),
        "--audio-vae", vae.audioVae,
        "--audio-latent-stats", path.join(diffusion, "audio_latent_stats.safetensors"),
        "--video-vae", vae.videoVae,
        "--vram-budget", config.vramBudget,
        "--ram-budget", config.ramBudget,
        "--spark", "on",
        "--start-free",
        "--idle-unload-seconds", "0",
        "--work-dir", config.workDir,
    ];
}

/** Official tela 0.6.4 reads VAEs as safetensors directly; legacy Studio .tmap files are no longer used. */
export function ensureTelaMagiTensorMaps(config: TelaMagiServiceConfig): void {
    telaMagiVaeBindings(config);
}

async function healthy(base: string, signal?: AbortSignal): Promise<boolean> {
    try {
        const timeout = AbortSignal.timeout(2000);
        const res = await fetch(base + "/health", {
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            redirect: "error",
        });
        if (!res.ok) return false;
        const body = await res.json().catch(() => null) as { ok?: unknown } | null;
        return body?.ok === true;
    } catch {
        return false;
    }
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("已取消"));
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error("已取消"));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
}

const inflight = new Map<string, Promise<void>>();

export type EnsureTelaMagiOptions = {
    config?: TelaMagiServiceConfig;
    signal?: AbortSignal;
    pollMs?: number;
};

/** Make sure a local MAGI-2 Tela endpoint answers /health, starting it if needed.
 * Remote URLs are left untouched: only loopback listeners are managed here. */
export async function ensureTelaMagiService(url: string, options: EnsureTelaMagiOptions = {}): Promise<void> {
    if (!isLoopbackUrl(url)) return;
    const base = url.replace(/\/+$/, "").replace(/\/v1$/, "");
    const existing = inflight.get(base);
    if (existing) return abortable(existing, options.signal);
    const task = launch(base, options).finally(() => {
        if (inflight.get(base) === task) inflight.delete(base);
    });
    inflight.set(base, task);
    return abortable(task, options.signal);
}

async function launch(base: string, options: EnsureTelaMagiOptions): Promise<void> {
    if (await healthy(base, options.signal)) return;
    const config = options.config ?? defaultTelaMagiServiceConfig();
    if (!fs.existsSync(config.exe)) {
        throw new Error(`MAGI-2 Tela 可执行文件不存在：${config.exe}（可用环境变量 COMFYUI2API_TELA_MAGI_EXE / COMFYUI2API_TELA_MAGI_ROOT 指定）`);
    }
    const parsed = new URL(base);
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    fs.mkdirSync(config.workDir, { recursive: true });
    fs.mkdirSync(path.dirname(config.logFile), { recursive: true });
    ensureTelaMagiTensorMaps(config);
    const log = fs.openSync(config.logFile, "a");
    let child: ReturnType<typeof spawn>;
    try {
        child = spawn(config.exe, telaMagiServeArgs(config, port), {
            windowsHide: true, stdio: ["ignore", log, log],
            env: telaMagiServeEnv(config),
        });
    } finally {
        fs.closeSync(log);
    }
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.once("error", () => { exited ??= { code: null, signal: null }; });
    child.once("exit", (code, signal) => { exited = { code, signal }; });
    child.unref();
    const deadline = Date.now() + config.startupTimeoutMs;
    while (Date.now() < deadline) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("已取消");
        await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 300));
        if (await healthy(base, options.signal)) return;
        if (exited) {
            throw new Error(`MAGI-2 Tela 服务启动失败（退出码 ${exited.code ?? "无"}）；日志：${config.logFile}`);
        }
    }
    throw new Error(`MAGI-2 Tela 服务启动超时（${Math.round(config.startupTimeoutMs / 1000)} 秒）；日志：${config.logFile}`);
}
