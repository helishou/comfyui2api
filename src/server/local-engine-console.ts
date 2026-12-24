import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

type Driver = "comfyui" | "tela";
const tailBytes = 64 * 1024;
const maxRows = 400;

// Existing managed processes keep their file descriptors across gateway restarts.
// Keep stdout/stderr merged: the OS file has no per-line channel or timestamp.
export type Tail = { revision: string; modifiedAt?: string; unchanged?: boolean; lines?: string[];
    clipped?: boolean; incomplete?: boolean; available: boolean; managed: boolean; terminal: boolean };

// Only hide actual credential values: a bare "API key required" notice or a long
// model filename/path must stay readable in the engine console.
const credentialPair = /(?:authorization|proxy-authorization|set-cookie|cookie|password|passwd|secret|credential|api[_ -]?key|private[_ -]?key|access[_ -]?key|token|signature|signed[_ -]?url|x-amz-)\s*[:=]\s*\S/i;
const credentialToken = /\b(?:sk[-_]|gh[pousr]_|github_pat_|hf_)[a-z0-9_-]{8,}|(?<![A-Za-z0-9_./\\:-])[A-Za-z0-9+_=-]{48,}(?![A-Za-z0-9_./\\:-])/i;
function scrub(s: string, values: readonly string[]) {
    const line = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
    if (credentialPair.test(line) || /\b(?:bearer|basic)\s+\S|:\/\/[^\s/]+:[^\s/@]+@|data:[^,]*;base64,|\/\S*[?&][^ \t]*=|-----BEGIN .*KEY|-----END .*KEY/i.test(line) ||
        credentialToken.test(line) ||
        values.some(v => v && line.includes(v))) return "[敏感内容已隐藏]";
    return line.length > 1600 ? line.slice(0, 1600) + " …" : line;
}

// No caller-controlled filesystem path. Reject links (including the directory),
// non-regular files, and partial lines at both byte-window boundaries.
export async function engineConsoleTail(dir: string, driver: Driver, known: string | null, managed: boolean, terminal: boolean, secrets: string[] = []): Promise<Tail> {
    const folder = path.join(dir, "engine-logs"), file = path.join(folder, driver + ".log");
    const missing: Tail = { revision: "empty", lines: [], available: false, managed, terminal };
    try {
        const d = await fs.lstat(folder); if (!d.isDirectory() || d.isSymbolicLink()) return missing;
        const stat = await fs.lstat(file); if (!stat.isFile() || stat.isSymbolicLink()) return missing;
        const f = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
        try {
            const [info, dirAfter] = await Promise.all([f.stat(), fs.lstat(folder)]);
            if (dirAfter.isSymbolicLink() || !dirAfter.isDirectory() || dirAfter.ino !== d.ino || dirAfter.dev !== d.dev ||
                !info.isFile() || info.nlink !== 1 || info.dev !== stat.dev || info.ino !== stat.ino) return missing;
            const rev = [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(".");
            const base = { revision: rev, modifiedAt: info.mtime.toISOString(), available: true, managed, terminal };
            if (known === rev) return { ...base, unchanged: true };
            const start = Math.max(0, info.size - tailBytes);
            const buf = Buffer.alloc(info.size - start);
            const { bytesRead } = await f.read(buf, 0, buf.length, start);
            const rows = buf.toString("utf8", 0, bytesRead).split(/\r\n|[\r\n]/);
            if (start) rows.shift();
            const incomplete = Boolean(rows.pop()); // never return a partial secret or half a UTF-8 character
            return { ...base, clipped: start > 0 || rows.length > maxRows, incomplete,
                lines: rows.slice(-maxRows).map(line => scrub(line, secrets)) };
        } finally { await f.close(); }
    } catch (e) {
        if (["ENOENT", "ELOOP", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) return missing;
        throw e;
    }
}

// Launch a fresh native console on the gateway's own interactive Windows desktop.
// Constant script and argument list: browser input can never become shell input.
export function nativeConsoleSpec(cwd: string, env: NodeJS.ProcessEnv, platform = process.platform) {
    const root = env.SystemRoot || env.SYSTEMROOT;
    if (platform !== "win32" || !root || !/^[a-z]:\\/i.test(root) || !/^[a-z]:\\/i.test(cwd) || !/^(?:console|rdp-[^\r\n]+)$/i.test(env.SESSIONNAME ?? "")) return null;
    const base = path.win32.join(root, "System32");
    return { exe: path.win32.join(base, "WindowsPowerShell", "v1.0", "powershell.exe"), cwd: base,
        args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; Start-Process -FilePath ([IO.Path]::Combine($env:SystemRoot,'System32','cmd.exe')) -ArgumentList '/D' -WorkingDirectory $env:ENGINE_CONSOLE_DIRECTORY"],
        env: { ...Object.fromEntries(Object.entries(env).filter(([k]) => /^(?:path|pathext|systemroot|windir|comspec|home|userprofile|appdata|localappdata|temp|tmp|homedrive|homepath)$/i.test(k))),
            SystemRoot: root, ENGINE_CONSOLE_DIRECTORY: cwd } };
}

export async function openNativeConsole(spec: NonNullable<ReturnType<typeof nativeConsoleSpec>>) {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(spec.exe, spec.args, { cwd: spec.cwd, env: spec.env, shell: false, windowsHide: true, stdio: "ignore" });
        const timer = setTimeout(() => { child.kill(); reject(Error("启动窗口超时")); }, 6000);
        child.once("error", () => { clearTimeout(timer); reject(Error("无法打开本机终端")); });
        child.once("exit", code => { clearTimeout(timer); if (code === 0) resolve(); else reject(Error("本机终端未打开")); });
    });
}
