import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * On-demand launcher for the AIwood MAGI-2 Tela endpoint (tela-next.exe).
 *
 * The MAGI-2 INT4 ConvRot checkpoint is ~245 GB and streams from disk, so the
 * service is started with `--start-free` and explicit budgets; `auto` is read
 * as zero by this build and eager residency OOMs on a 32 GB card. The process
 * is detached and outlives the gateway, so later calls just reuse a healthy
 * listener.
 *
 * Wan2.2_VAE.pth and ear_vae.pyt are PyTorch ZIP archives, not safetensors.
 * The AIwood build reads them through Studio tensor maps (`wan.tmap` /
 * `ear.tmap`) plus the TELA_STUDIO_WAN / TELA_STUDIO_EAR environment variables.
 * Passing the raw archive to --video-vae / --audio-vae makes the safetensors
 * loader read the ZIP header as an 8-byte header length and fail every i2v/r2v
 * request. We generate/verify the maps with the bundled tools/map_vae.py before
 * launching the server.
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
    return {
        exe: env.COMFYUI2API_TELA_MAGI_EXE?.trim() || path.join(studioRoot, "bin", "tela-next.exe"),
        studioRoot,
        modelsRoot,
        wanArchive: env.COMFYUI2API_TELA_MAGI_WAN?.trim() || path.join(modelsRoot, "vae", "Wan2.2_VAE.pth"),
        earArchive: env.COMFYUI2API_TELA_MAGI_EAR?.trim() || path.join(modelsRoot, "vae", "ear_vae.pyt"),
        tmapDir: path.join(studioRoot, "cache"),
        workDir,
        logFile: env.COMFYUI2API_TELA_MAGI_LOG?.trim() || path.join(root, "tela-magi-serve.log"),
        vramBudget: env.COMFYUI2API_TELA_MAGI_VRAM?.trim() || "12gb",
        ramBudget: env.COMFYUI2API_TELA_MAGI_RAM?.trim() || "40gb",
        startupTimeoutMs: 120_000,
    };
}

export function telaMagiServeEnv(config: TelaMagiServiceConfig, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return {
        ...base,
        ...telaMagiVaeBindings(config).env,
    };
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
    const wanNative = isSafetensors(config.wanArchive);
    const earNative = isSafetensors(config.earArchive);
    return {
        audioVae: earNative ? config.earArchive : path.join(config.tmapDir, "ear.tmap"),
        videoVae: wanNative ? config.wanArchive : path.join(config.tmapDir, "wan.tmap"),
        tensorMapsNeeded: !wanNative || !earNative,
        env: {
            ...(!wanNative ? { TELA_STUDIO_WAN: config.wanArchive } : {}),
            ...(!earNative ? { TELA_STUDIO_EAR: config.earArchive } : {}),
        },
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
        "--start-free",
        "--idle-unload-seconds", "0",
        "--work-dir", config.workDir,
    ];
}

/** The bundled Studio indexer verifies archive metadata (size, mtime, file id)
 * and only rewrites a .tmap when the source PyTorch ZIP changed; no tensor data is copied.
 * Safetensors archives are passed directly and need no index. */
export function ensureTelaMagiTensorMaps(config: TelaMagiServiceConfig, env: NodeJS.ProcessEnv = process.env): void {
    const bindings = telaMagiVaeBindings(config);
    if (!bindings.tensorMapsNeeded) return;
    const script = path.join(config.studioRoot, "tools", "map_vae.py");
    if (!fs.existsSync(script)) throw new Error(`MAGI-2 Studio 张量映射脚本不存在：${script}`);
    const roles: Array<["wan" | "ear", string]> = [];
    if (bindings.env.TELA_STUDIO_WAN) roles.push(["wan", config.wanArchive]);
    if (bindings.env.TELA_STUDIO_EAR) roles.push(["ear", config.earArchive]);
    const python = env.COMFYUI2API_TELA_MAGI_PYTHON?.trim() || "python";
    for (const [role, archive] of roles) {
        if (!fs.existsSync(archive)) throw new Error(`MAGI-2 VAE 归档不存在：${archive}`);
        execFileSync(python, [script, role, `--${role}-file`, archive], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 120_000,
        });
        const target = path.join(config.tmapDir, `${role}.tmap`);
        if (!fs.existsSync(target)) throw new Error(`MAGI-2 张量映射未生成：${target}`);
    }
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
            detached: true, windowsHide: true, stdio: ["ignore", log, log],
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
