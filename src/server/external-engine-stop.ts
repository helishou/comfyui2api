// Identity-verified stop of an external same-engine instance. Never adopt a listener
// for scheduling, cancellation, restart or task routing, and never infer host memory
// release from health or /free receipts. Automatic handoff may call identify/stop only
// after full exe + engine-entry + port match, idle-queue proof, and pid/born/signature
// re-verification at stop time; never signal by bare PID, port or process name.
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { linuxEngineProbe } from "./external-engine-stop-linux.js";
import { windowsEngineProbe } from "./external-engine-stop-windows.js";

export interface LocalEngineLookup {
    driver: "tela" | "comfyui";
    base: string;
    executable?: string;
    root?: string;
    /** Set only by a successful server-side Tela health probe for this exact base. */
    verifiedTelaHealth?: true;
}
export interface LocalEngineTarget { pid: number; born: string; signature: string; }
interface Observation extends LocalEngineTarget { exe: string; cwd: string; argv: string[]; }
type Platform = "win32" | "linux";
type Request = { port: number; family: number; driver?: LocalEngineLookup["driver"]; executable?: string; target?: LocalEngineTarget };
type Probe = (platform: Platform, request: Request) => Promise<unknown>;

function endpoint(input: LocalEngineLookup) {
    try {
        const url = new URL(input.base);
        const family = ({ "127.0.0.1": 4, "[::1]": 6, localhost: 0 } as Record<string,number>)[url.hostname];
        if (family === undefined || url.protocol !== "http:" || url.username || url.password || url.search || url.hash
            || !(input.driver === "tela" ? /^\/(?:v1\/?)?$/.test(url.pathname) : url.pathname === "/")) return null;
        return { port: Number(url.port || 80), family };
    } catch { return null; }
}

const osProbe: Probe = (platform, request) => new Promise((resolve,reject) => {
    let exe: string, argv: string[];
    if (platform === "linux") {
        exe = "/usr/bin/python3";
        argv = ["-I","-S","-c", linuxEngineProbe];
    } else {
        const root = process.env.SystemRoot;
        if (!root || !path.win32.isAbsolute(root)) return reject(new Error("Windows 目录未知"));
        exe = path.win32.join(root,"System32","WindowsPowerShell","v1.0","powershell.exe");
        argv = ["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand", Buffer.from(windowsEngineProbe,"utf16le").toString("base64")];
    }
    // Never put session secrets/arguments in errors or application logs.
    const child = execFile(exe,argv,{ windowsHide: true, timeout: 20000, maxBuffer: 524288, killSignal: "SIGKILL" },
        (err,out) => {
            if (err) return reject(new Error("无法核实本机监听进程或确认退出"));
            try { resolve(JSON.parse(out.replace(/^\uFEFF/,""))); } catch { reject(new Error("本机进程核验无有效结果")); }
        });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(request));
});
function observation(x: unknown): x is Observation {
    const v = x as Partial<Observation> | null;
    return !!v && Number.isSafeInteger(v.pid) && v.pid! > 1 && v.pid !== process.pid
        && typeof v.born === "string" && /^\d+$/.test(v.born)
        && typeof v.signature === "string" && /^[a-f0-9]{64}$/.test(v.signature)
        && typeof v.exe === "string" && typeof v.cwd === "string" && Array.isArray(v.argv) && v.argv.every(s => typeof s === "string");
}
function telaServesPort(args: string[],port: number) {
    // Tela CLI: tela serve [--listen HOST:PORT]. Also recognize --port variants.
    if (args[1] !== "serve") return false;
    let found: number | undefined;
    for (let i=2;i<args.length;i++) {
        const hit = /^(--listen|--port)(?:=(.*))?$/.exec(args[i]);
        if (!hit) continue;
        const val = hit[2] ?? args[++i];
        if (!val || found !== undefined) return false;
        const match = hit[1] === "--listen"
            ? /^(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::1\]|\[::\]):(\d+)$/.exec(val)
            : /^(\d+)$/.exec(val);
        if (!match || !Number.isSafeInteger(found = Number(match[1]))) return false;
    }
    return (found ?? 8765) === port;
}
async function telaHealth(input: LocalEngineLookup) {
    if (input.verifiedTelaHealth) return true;
    try {
        const res = await fetch(new URL("/health",input.base),{ redirect:"error",signal:AbortSignal.timeout(1200) });
        if (!res.ok) { await res.body?.cancel(); return false; }
        const h = await res.json();
        return h?.ok === true && typeof h.ready === "boolean"
            && Number.isSafeInteger(h.jobs_queued) && h.jobs_queued >= 0
            && Number.isSafeInteger(h.jobs_in_progress) && h.jobs_in_progress >= 0;
    } catch { return false; }
}
type Dependencies = {
    platform?: NodeJS.Platform; probe?: Probe; resolvePath?: (file:string)=>Promise<string>;
    checkComfyRoot?: (root:string)=>Promise<boolean>;
    checkTela?: (lookup: LocalEngineLookup)=>Promise<boolean>;
};
/** Internal factory lets tests simulate the Windows OS probe on any runner. */
export function localEngineIdentity(deps: Dependencies = {}) {
    const platform = deps.platform ?? process.platform, probe = deps.probe ?? osProbe, canonical = deps.resolvePath ?? realpath;
    const paths = platform === "win32" ? path.win32 : path.posix;
    const normalized = (s:string) => platform === "win32" ? paths.normalize(s).toLowerCase() : paths.normalize(s);
    async function samePath(a:string,b:string) {
        if (!paths.isAbsolute(a) || !paths.isAbsolute(b)) return false;
        return normalized(await canonical(a)) === normalized(await canonical(b));
    }
    function request(input:LocalEngineLookup,dest:{port:number;family:number}): Request {
        return {...dest, driver:input.driver, ...(input.executable && paths.isAbsolute(input.executable) ? {executable:input.executable} : {})};
    }
    async function checkComfyRoot(root:string) {
        return (await Promise.all(["folder_paths.py","comfy/model_management.py"].map(async f =>
            (await stat(paths.join(root,f))).isFile()))).every(Boolean);
    }
    async function identify(input:LocalEngineLookup): Promise<LocalEngineTarget|null> {
        const dest = endpoint(input);
        if (!dest || !["win32","linux"].includes(platform)) return null;
        try {
            const e = await probe(platform as Platform,request(input,dest));
            if (!observation(e) || !paths.isAbsolute(e.exe) || (input.executable && !await samePath(e.exe,input.executable))) return null;
            if (input.driver === "tela") {
                if (paths.basename(e.exe).toLowerCase() !== (platform === "win32" ? "tela.exe":"tela")
                    || !telaServesPort(e.argv,dest.port)
                    || (!input.executable && !await (deps.checkTela ?? telaHealth)(input))) return null;
            } else {
                if (!input.root || !paths.isAbsolute(input.root) || !await (deps.checkComfyRoot ?? checkComfyRoot)(input.root)
                    || !/^pythonw?(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(paths.basename(e.exe))) return null;
                // Only interpreter flags without operands; never mistake a main.py
                // inside python -c, -m, a wrapper or another script for its entry point.
                let i=1; while (i<e.argv.length && /^-[BEIObqSsuv]+$/.test(e.argv[i])) i++;
                if (e.argv[i] === "--") i++;
                const entry = e.argv[i];
                if (!entry || entry.startsWith("-") || (!paths.isAbsolute(entry) && !paths.isAbsolute(e.cwd))) return null;
                const script = paths.isAbsolute(entry) ? entry : paths.resolve(e.cwd,entry);
                if (!await samePath(script,paths.join(input.root,"main.py"))) return null;
            }
            return {pid:e.pid,born:e.born,signature:e.signature};
        } catch { return null; }
    }
    async function stop(input:LocalEngineLookup,expected:LocalEngineTarget,beforeSignal?:()=>void):Promise<void> {
        const current = await identify(input);
        if (!current || !expected || current.pid!==expected.pid || current.born!==expected.born || current.signature!==expected.signature)
            throw new Error("监听进程已更换或无法核实，未停止任何进程");
        beforeSignal?.();
        const result = await probe(platform as Platform,{...request(input,endpoint(input)!),target:current});
        if ((result as {stopped?:boolean}|null)?.stopped !== true) throw new Error("原引擎进程退出尚未确认");
    }
    return { identify,stop };
}
const native = localEngineIdentity();
export const identifyLocalEngine = native.identify;
export const stopLocalEngine = native.stop;
