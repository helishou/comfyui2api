import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import https from "node:https";
import { Readable } from "node:stream";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export type UpdateDriver = "comfyui" | "tela";
type UpdateStatus = "current" | "available" | "unsupported" | "blocked" | "updated" | "unknown";
export type UpdatePair = { currentVersion: string; latestVersion: string };
export type UpdateResult = Partial<UpdatePair> & { driver: UpdateDriver; status: UpdateStatus; message: string; canUpdate: boolean; releaseUrl: string };
export type UpdateProgressPhase = "checking" | "downloading" | "verifying" | "extracting" | "installing" | "restarting" | "done" | "error";
export type UpdateProgressEvent = {
    driver: UpdateDriver;
    phase: UpdateProgressPhase;
    label: string;
    percent?: number;
    receivedBytes?: number;
    totalBytes?: number;
    at: string;
};
export type UpdateProgressListener = (event: UpdateProgressEvent) => void;
function progress(ctx: UpdateContext, driver: UpdateDriver, phase: UpdateProgressPhase, label: string,
    extra: { percent?: number; receivedBytes?: number; totalBytes?: number } = {}) {
    const clamp = (value: number) => Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
    ctx.onProgress?.({ driver, phase, label, at: new Date().toISOString(),
        ...(extra.percent !== undefined && Number.isFinite(extra.percent) ? { percent: clamp(extra.percent) } : {}),
        ...(extra.receivedBytes !== undefined && Number.isFinite(extra.receivedBytes) ? { receivedBytes: Math.max(0, Math.floor(extra.receivedBytes)) } : {}),
        ...(extra.totalBytes !== undefined && Number.isFinite(extra.totalBytes) ? { totalBytes: Math.max(0, Math.floor(extra.totalBytes)) } : {}) });
}
const repository = { comfyui: "Comfy-Org/ComfyUI", tela: "sfumato-ai/tela" } as const;
const api = (driver: UpdateDriver) => "https://api.github.com/repos/" + repository[driver];
const release = (driver: UpdateDriver) => "https://github.com/" + repository[driver] + "/releases/latest";
const githubAssetHost = /^(?:api\.github\.com|github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)$/i;
// 网关可能为其它模型走本地代理，而该代理会拒绝 GitHub API / 发行包 CDN。
// 只用 node:https 直连官方 GitHub 主机作为兜底，不读取任何用户凭据，也不放宽 trustedDownloadUrl 白名单。
function directHttpsFetch(raw: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(raw);
    if (url.protocol !== "https:") return Promise.reject(new Error("direct https only"));
    const signal = init.signal;
    return new Promise((resolve, reject) => {
        const headers: Record<string, string> = {};
        new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
        const req = https.request(url, { method: init.method ?? "GET", headers }, res => {
            const headers = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
                if (Array.isArray(value)) for (const item of value) headers.append(key, item);
                else if (value) headers.set(key, value);
            }
            const status = res.statusCode ?? 0;
            const body = status === 204 || status === 304 ? null : Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
            resolve(new Response(body, { status, headers }));
        });
        req.on("error", reject);
        if (signal) {
            if (signal.aborted) { req.destroy(signal.reason); return; }
            signal.addEventListener("abort", () => req.destroy(signal.reason), { once: true });
        }
        req.end();
    });
}
async function githubFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let host: string;
    try { host = new URL(raw).hostname.toLowerCase(); } catch { throw new Error("release url"); }
    if (!githubAssetHost.test(host)) return fetch(input, init);
    try {
        const response = await fetch(input, init);
        if (response.status === 403 || response.status === 429) {
            await response.body?.cancel();
            return directHttpsFetch(raw, init);
        }
        return response;
    } catch {
        return directHttpsFetch(raw, init);
    }
}
async function latestReleaseTag(driver: UpdateDriver) {
    const response = await githubFetch(release(driver), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { "User-Agent": "comfyui2api-engine-updates", Accept: "text/html" } });
    if (response.status < 300 || response.status >= 400) { await response.body?.cancel(); throw new Error("release redirect"); }
    const location = response.headers.get("location");
    if (!location) throw new Error("release redirect");
    const target = new URL(location, release(driver));
    const expectedPath = `/` + repository[driver] + "/releases/tag/";
    if (target.origin !== "https://github.com" || !target.pathname.startsWith(expectedPath)) throw new Error("release redirect");
    return decodeURIComponent(target.pathname.slice(expectedPath.length));
}
const officialGit = "https://github.com/Comfy-Org/ComfyUI.git";
const hash = /^[0-9a-f]{40}$/;
const version = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const sha256Hex = /^[a-f0-9]{64}$/i;
const displayCommit = (sha: string) => /^[a-f0-9]{40}$/i.test(sha) ? sha.slice(0, 12) : sha;
function normalizeVersion(s: unknown) {
    return typeof s === "string" && version.test(s) ? "v" + s.replace(/^v/, "") : undefined;
}
export function updateResult(driver: UpdateDriver, status: UpdateStatus, message: string, canUpdate = false,
    versions: Partial<UpdatePair> = {}): UpdateResult {
    return { driver, status, message, canUpdate, releaseUrl: release(driver), ...versions };
}

// Bounded, read-only public metadata; never forward gateway credentials.
async function json(url: string, timeout = 10_000): Promise<any> {
    const response = await githubFetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout),
        headers: { Accept: "application/json", "User-Agent": "comfyui2api-engine-updates" } });
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("metadata"); }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 4 * 1024 * 1024) { await reader.cancel(); throw new Error("metadata size"); }
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally { reader.releaseLock(); }
}
const childEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LD_LIBRARY_PATH)$/i.test(key)));
const gitEnvironment = (env: NodeJS.ProcessEnv) => ({ ...childEnvironment(env), GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "https", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" });
async function runGit(dir: string, args: string[], env: NodeJS.ProcessEnv) {
    const { stdout } = await exec("git", ["--no-pager", "-c", "core.hooksPath=" + path.join(dir, ".git", "config"),
        "-c", "core.fsmonitor=false", "-c", "credential.helper=", "-c", "submodule.recurse=false",
        "-c", "core.attributesFile=" + (process.platform === "win32" ? "NUL" : "/dev/null"), "-c", "gc.auto=0", "-c", "http.followRedirects=false", "-C", dir, ...args], {
        env: gitEnvironment(env), shell: false, windowsHide: true, encoding: "utf8",
        timeout: args[0] === "fetch" ? 90_000 : 12_000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trimEnd();
}
async function telaVersion(file: string, env: NodeJS.ProcessEnv) {
    const { stdout } = await exec(file, ["--version"], { cwd: path.dirname(file), shell: false, windowsHide: true,
        env: childEnvironment(env), timeout: 5000, maxBuffer: 8192, encoding: "utf8" });
    return normalizeVersion(/^sfumato tela (v?[0-9.]+) \(abi v\d+\)$/.exec(stdout.trim())?.[1]);
}
const fetchSource = (dir: string, sha: string, env: NodeJS.ProcessEnv) => runGit(dir,
    ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance", officialGit, sha], env);
export type UpdateDependencies = {
    fetchSource: typeof fetchSource;
    json: typeof json;
    telaVersion: typeof telaVersion;
    latestReleaseTag: typeof latestReleaseTag;
    downloadToFile?: typeof downloadToFile;
    extractZip?: typeof extractZip;
    releaseByTag?: typeof releaseByTag;
    releaseTagCommit?: typeof releaseTagCommit;
};
const defaults: Required<Pick<UpdateDependencies, "fetchSource" | "json" | "telaVersion" | "latestReleaseTag">> & Omit<UpdateDependencies, "fetchSource" | "json" | "telaVersion" | "latestReleaseTag"> = { json, telaVersion, fetchSource, latestReleaseTag, downloadToFile, extractZip, releaseByTag, releaseTagCommit };
export type UpdateContext = {
    env: NodeJS.ProcessEnv; localBase?: string; beforeWrite: () => Promise<string | undefined>;
    expected?: UpdatePair; dependencies?: Partial<UpdateDependencies>; onProgress?: UpdateProgressListener;
};
class Guard extends Error {}
const stop = (message: string): never => { throw new Guard(message); };
async function validFile(file: string | undefined, mode = fsConstants.R_OK) {
    if (!file || !path.isAbsolute(file)) return false;
    try { return (await fs.stat(file)).isFile() && (await fs.access(file, mode), true); } catch { return false; }
}
const isFile = async (file: string) => {
    try { return (await fs.lstat(file)).isFile(); } catch { return false; }
};
const isDir = async (file: string) => {
    try { return (await fs.lstat(file)).isDirectory(); } catch { return false; }
};
async function releaseByTag(driver: UpdateDriver, tag: string, deps: Pick<UpdateDependencies, "json">) {
    const body = await (deps.json ?? json)(api(driver) + "/releases/tags/" + encodeURIComponent(tag));
    if (body?.tag_name !== tag || !Array.isArray(body.assets)) throw new Error("release metadata");
    return body as { tag_name: string; assets: Array<{ name?: string; browser_download_url?: string; size?: number }> };
}
async function releaseTagCommit(driver: UpdateDriver, tag: string, deps: Pick<UpdateDependencies, "json">) {
    const ref = await (deps.json ?? json)(api(driver) + "/git/ref/tags/" + encodeURIComponent(tag));
    if (ref?.ref !== `refs/tags/${tag}` || !ref.object?.sha || !hash.test(ref.object.sha)) throw new Error("ref metadata");
    if (ref.object.type === "commit") return ref.object.sha as string;
    if (ref.object.type === "tag") {
        const obj = await (deps.json ?? json)(api(driver) + "/git/tags/" + ref.object.sha);
        if (obj?.object?.type === "commit" && hash.test(obj.object?.sha ?? "")) return obj.object.sha as string;
    }
    throw new Error("ref metadata");
}
function trustedDownloadUrl(raw: string) {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const ok = url.protocol === "https:" && (host === "github.com" || host === "objects.githubusercontent.com" || host === "release-assets.githubusercontent.com" || host.endsWith(".githubusercontent.com"));
    if (!ok) throw new Error("release asset host");
    return url;
}
export async function downloadToFile(rawUrl: string, file: string, maxBytes: number, timeoutMs = 15 * 60_000,
    onProgress?: (receivedBytes: number, totalBytes?: number) => void, fetcher: typeof fetch = githubFetch,
    expectedSha?: string) {
    const tmp = file + ".part";
    const meta = tmp + ".meta";
    let resumeFrom = 0;
    try {
        if (expectedSha) {
            const saved = JSON.parse(await fs.readFile(meta, "utf8")) as { sha256?: string };
            if (saved?.sha256?.toLowerCase() !== expectedSha.toLowerCase()) {
                await fs.rm(tmp, { force: true }); await fs.rm(meta, { force: true });
            }
        }
        resumeFrom = (await fs.stat(tmp)).size;
    } catch { resumeFrom = 0; }
    if (expectedSha && resumeFrom > 0) await fs.writeFile(meta, JSON.stringify({ sha256: expectedSha }));
    let current = trustedDownloadUrl(rawUrl).toString();
    for (let redirects = 0; redirects < 5; redirects++) {
        const headers: Record<string, string> = { "User-Agent": "comfyui2api-engine-updates", Accept: "application/octet-stream" };
        if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`;
        const response = await fetcher(current, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            await response.body?.cancel();
            if (!location) throw new Error("download redirect");
            current = trustedDownloadUrl(new URL(location, current).toString()).toString();
            continue;
        }
        if (response.status === 416 && resumeFrom > 0) {
            await response.body?.cancel();
            await fs.rm(tmp, { force: true }); await fs.rm(meta, { force: true });
            resumeFrom = 0;
            continue;
        }
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error("download"); }
        const appending = resumeFrom > 0 && response.status === 206;
        if (!appending && resumeFrom > 0) { resumeFrom = 0; onProgress?.(0, undefined); }
        const length = Number(response.headers.get("content-length") ?? "");
        const total = Number.isFinite(length) && length > 0 ? resumeFrom + length : undefined;
        if (Number.isFinite(length) && resumeFrom + length > maxBytes || resumeFrom > maxBytes) { await response.body?.cancel(); throw new Error("download size"); }
        const digest = createHash("sha256");
        if (appending) {
            for await (const chunk of createReadStream(tmp)) digest.update(chunk as Buffer);
        }
        let size = resumeFrom;
        let lastReport = size;
        let lastReportAt = 0;
        const sink = createWriteStream(tmp, { flags: appending ? "a" : "w" });
        try {
            onProgress?.(size, total);
            const reader = response.body.getReader();
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    size += value.length;
                    if (size > maxBytes) throw new Error("download size");
                    digest.update(Buffer.from(value));
                    if (!sink.write(Buffer.from(value))) await new Promise<void>((resolve, reject) => { sink.once("drain", resolve); sink.once("error", reject); });
                    const now = Date.now();
                    if (onProgress && (size - lastReport >= 256 * 1024 || now - lastReportAt >= 500)) {
                        lastReport = size; lastReportAt = now;
                        onProgress(size, total);
                    }
                }
            } finally { reader.releaseLock(); }
            await new Promise<void>((resolve, reject) => { sink.end(() => resolve()); sink.once("error", reject); });
            onProgress?.(size, total);
            await fs.rename(tmp, file);
            await fs.rm(meta, { force: true });
            return { size, sha256: digest.digest("hex") };
        } catch (err) {
            sink.destroy();
            throw err;
        }
    }
    throw new Error("download redirect");
}
async function extractZip(zipFile: string, destDir: string, env: NodeJS.ProcessEnv) {
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    await exec(tar, ["-xf", zipFile, "-C", destDir], { env: childEnvironment(env), shell: false, windowsHide: true, timeout: 5 * 60_000, maxBuffer: 2 * 1024 * 1024 });
}
function parseChecksums(text: string) {
    const out = new Map<string, string>();
    for (const line of text.split(/\r?\n/)) {
        const m = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line.trim());
        if (m) out.set(m[2].trim(), m[1].toLowerCase());
    }
    return out;
}
async function copyMissing(src: string, dst: string) {
    await fs.mkdir(dst, { recursive: true });
    for (const entry of await fs.readdir(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name), d = path.join(dst, entry.name);
        if (entry.isDirectory()) await copyMissing(s, d);
        else if (entry.isFile()) {
            try { await fs.access(d, fsConstants.F_OK); } catch { await fs.copyFile(s, d); }
        }
    }
}
async function ensureRepoReady(root: string, env: NodeJS.ProcessEnv) {
    const names = await fs.readdir(path.join(root, ".git"));
    if (names.some(n => ["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","BISECT_START","rebase-apply","rebase-merge","sequencer","index.lock","shallow"].includes(n)))
        stop("Git \u4ed3\u5e93\u6b63\u5728\u64cd\u4f5c\uff0c\u6216\u4f7f\u7528\u6d45\u514b\u9686\uff1b\u8bf7\u5148\u5728\u539f\u5b89\u88c5\u5de5\u5177\u4e2d\u5904\u7406\u3002");
    if (await fs.lstat(path.join(root, ".git", "info", "attributes")).catch(() => undefined) ||
        await runGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ".gitattributes", ":(glob)**/.gitattributes"], env))
        stop("\u68c0\u6d4b\u5230\u4ed3\u5e93\u79c1\u6709\u6216\u88ab\u5ffd\u7565\u7684 Git \u5c5e\u6027\u89c4\u5219\uff0c\u8bf7\u6539\u7528\u539f\u5b89\u88c5\u5de5\u5177\u3002");
    if ((await runGit(root, ["ls-files", "-v", "-z"], env)).split("\0").some(line => /^[a-zS] /.test(line)))
        stop("\u5de5\u4f5c\u533a\u6709\u8df3\u8fc7\u68c0\u67e5\u7684\u6587\u4ef6\uff1b\u4e3a\u907f\u514d\u8986\u76d6\u672c\u5730\u5185\u5bb9\uff0c\u8bf7\u624b\u52a8\u66f4\u65b0\u3002");
}
async function ensureCleanTracked(root: string, env: NodeJS.ProcessEnv) {
    if (await runGit(root, ["status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=none"], env))
        stop("\u5de5\u4f5c\u533a\u6709\u5df2\u4fee\u6539\u7684\u53d7\u8ddf\u8e2a\u6587\u4ef6\uff1b\u8bf7\u5148\u81ea\u884c\u4fdd\u5b58\u6216\u5904\u7406\uff0c\u4e0d\u4f1a\u81ea\u52a8\u6e05\u7406\u3002");
}
async function ensureNoUntracked(root: string, env: NodeJS.ProcessEnv) {
    if (await runGit(root, ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"], env))
        stop("\u5de5\u4f5c\u533a\u6709\u5df2\u4fee\u6539\u6216\u672a\u8ddf\u8e2a\u7684\u6587\u4ef6\uff1b\u8bf7\u5148\u81ea\u884c\u4fdd\u5b58\u6216\u5904\u7406\uff0c\u4e0d\u4f1a\u81ea\u52a8\u6e05\u7406\u3002");
}
async function ensureNoUntrackedCollisions(root: string, targetSha: string, env: NodeJS.ProcessEnv) {
    const untracked = (await runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"], env)).split("\0").filter(Boolean);
    const ignored = (await runGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], env)).split("\0").filter(Boolean);
    const local = [...new Set([...untracked, ...ignored])];
    if (!local.length) return;
    const target = new Set((await runGit(root, ["ls-tree", "-r", "-z", "--name-only", targetSha], env)).split("\0").filter(Boolean));
    const conflicts = local.filter(p => target.has(p));
    if (conflicts.length) stop(`\u5de5\u4f5c\u533a\u6709 ${conflicts.length} \u4e2a\u672a\u8ddf\u8e2a\u6587\u4ef6\u4f1a\u4e0e\u76ee\u6807\u7248\u672c\u51b2\u7a81\uff1a${conflicts.slice(0, 8).join(", ")}${conflicts.length > 8 ? " \u7b49" : ""}\u3002\u8bf7\u5148\u79fb\u8d70\u8fd9\u4e9b\u6587\u4ef6\uff0c\u4e0d\u4f1a\u81ea\u52a8\u8986\u76d6\u3002`);
}
async function sourceState(root: string, env: NodeJS.ProcessEnv) {
    const meta = path.join(root, ".git");
    const git = (...args: string[]) => runGit(root, args, env);
    if (!(await fs.lstat(meta)).isDirectory() || !await isFile(path.join(meta, "config"))) stop("\u53ea\u652f\u6301\u72ec\u7acb Git \u68c0\u51fa\uff1b\u8bf7\u5728\u539f\u5b89\u88c5\u5de5\u5177\u4e2d\u66f4\u65b0\u3002");
    const entries = (await git("config", "--no-includes", "--file", path.join(meta, "config"), "--null", "--name-only", "--list")).split("\0").filter(Boolean);
    if (entries.some(key => !/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|symlinks|precomposeunicode|autocrlf|longpaths)|remote\.[\w.-]+\.(?:url|fetch|pushurl)|branch\.[\w./-]+\.(?:remote|merge|rebase|vscode-merge-base)|user\.(?:name|email))$/i.test(key)))
        stop("\u4ed3\u5e93\u6709\u975e\u6807\u51c6 Git \u914d\u7f6e\uff0c\u4e0d\u80fd\u5b89\u5168\u5730\u4ece\u63a7\u5236\u53f0\u66f4\u65b0\uff1b\u8bf7\u7528\u539f\u5b89\u88c5\u5de5\u5177\u3002");
    if (await git("rev-parse", "--is-bare-repository") !== "false" ||
        (await fs.realpath(await git("rev-parse", "--show-toplevel"))) !== (await fs.realpath(root)))
        stop("\u6b64\u76ee\u5f55\u4e0d\u662f\u72ec\u7acb\u7684 ComfyUI \u5de5\u4f5c\u533a\u3002");
    const origin = await git("config", "--get-all", "remote.origin.url");
    if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(?:Comfy-Org|comfyanonymous)\/ComfyUI(?:\.git)?\/?$/i.test(origin))
        stop("\u5f53\u524d origin \u4e0d\u662f ComfyUI \u5b98\u65b9\u4ed3\u5e93\uff0c\u4e0d\u4f1a\u66ff\u6362\u7b2c\u4e09\u65b9\u5206\u652f\u3002");
    const head = await git("rev-parse", "--verify", "HEAD^{commit}");
    if (!hash.test(head)) stop("\u65e0\u6cd5\u8bc6\u522b\u5f53\u524d\u6e90\u7801\u7248\u672c\u3002");
    const branch = await git("symbolic-ref", "--quiet", "--short", "HEAD").catch(() => "");
    if (branch === "master") {
        if ((await git("config", "--get-all", "branch.master.remote").catch(() => "")) !== "origin" ||
            (await git("config", "--get-all", "branch.master.merge").catch(() => "")) !== "refs/heads/master" ||
            (await git("rev-parse", "--symbolic-full-name", "@{upstream}").catch(() => "")) !== "refs/remotes/origin/master")
            stop("\u4ec5\u652f\u6301\u8ddf\u8e2a\u5b98\u65b9 origin/master \u7684 master \u5206\u652f\uff1b\u4e0d\u4f1a\u5207\u6362\u5206\u652f\u6216\u8986\u76d6\u56fa\u5b9a\u7248\u672c\u3002");
        return { mode: "master" as const, head, currentVersion: head };
    }
    if (branch === "") {
        const points = (await git("tag", "--points-at", "HEAD")).split(/\r?\n/).map(normalizeVersion).filter((v): v is string => !!v);
        const currentVersion = points.length === 1 ? points[0] : normalizeVersion(await git("describe", "--tags", "--exact-match", "HEAD").catch(() => ""));
        if (currentVersion) return { mode: "tag" as const, head, currentVersion };
    }
    stop("\u4ec5\u652f\u6301\u8ddf\u8e2a\u5b98\u65b9 origin/master \u7684 master \u5206\u652f\uff1b\u4e0d\u4f1a\u5207\u6362\u5206\u652f\u6216\u8986\u76d6\u56fa\u5b9a\u7248\u672c\u3002");
}
// Explicitly reject content filters in both the installed and approved trees (global/system attributes and filter commands are disabled).
async function checkAttributes(root: string, rev: string, env: NodeJS.ProcessEnv) {
    const paths = (await runGit(root, ["ls-tree", "-r", "-z", "--name-only", rev], env)).split("\0")
        .filter(file => file === ".gitattributes" || file.endsWith("/.gitattributes"));
    if (paths.length > 128) stop("Git \u5c5e\u6027\u6587\u4ef6\u8fc7\u591a\uff0c\u8bf7\u6539\u7528\u539f\u5b89\u88c5\u5de5\u5177\u3002");
    for (const file of paths) {
        const content = await runGit(root, ["show", rev + ":" + file], env);
        if (/(?:^|\s)[!-]?filter(?:=|\s|$)/m.test(content)) stop("\u6b64\u68c0\u51fa\u4f9d\u8d56 Git \u5185\u5bb9\u8fc7\u6ee4\u5668\uff1b\u8bf7\u6539\u7528\u539f\u5b89\u88c5\u5de5\u5177\u3002");
    }
}
async function versionFile(root: string) {
    const file = path.join(root, "comfyui_version.py");
    if (await isFile(file) && (await fs.stat(file)).size <= 4096)
        return normalizeVersion(/^__version__\s*=\s*["']([^"']+)["']/m.exec(await fs.readFile(file, "utf8"))?.[1]);
    return undefined;
}
async function published(driver: UpdateDriver, deps: Pick<UpdateDependencies, "json" | "latestReleaseTag">) {
    // GitHub \u7684 /releases/latest \u53ea\u53d6\u975e prerelease \u7684\u6700\u65b0\u53d1\u5e03\uff0c\u7248\u672c\u53f7\u66f4\u9ad8\u7684 prerelease \u4f1a\u88ab\u6f0f\u6389\u3002
    // \u6309 semver \u53d6\u5217\u8868\u91cc\u6700\u9ad8\u7248\u672c\uff08\u975e draft\uff09\uff0c\u518d\u7528 redirect \u515c\u5e95\u9650\u6d41\u3002
    try {
        const list = await (deps.json ?? json)(api(driver) + "/releases?per_page=30");
        if (Array.isArray(list)) {
            let best: string | undefined;
            for (const item of list) {
                if (item?.draft) continue;
                const tag = normalizeVersion(item?.tag_name);
                if (tag && (!best || compareVersions(tag, best) > 0)) best = tag;
            }
            if (best) return best;
        }
        const direct = normalizeVersion((list as any)?.tag_name);
        if (direct) return direct;
    } catch { /* GitHub's unauthenticated REST API is commonly rate limited; use its public latest-release redirect. */ }
    const tagFn = deps.latestReleaseTag ?? ((deps.json && deps.json !== json) ? undefined : latestReleaseTag);
    if (!tagFn) throw new Error("release metadata");
    const tag = normalizeVersion(await tagFn(driver));
    if (!tag) throw new Error("release metadata");
    return tag;
}
function compareVersions(a: string, b: string) {
    const left = a.slice(1).split(".").map(Number), right = b.slice(1).split(".").map(Number);
    return left.reduce((cmp, n, i) => cmp || n - right[i], 0);
}
async function checkRelease(driver: UpdateDriver, ctx: UpdateContext, deps: Pick<UpdateDependencies, "json" | "latestReleaseTag">, local?: string) {
    const out = (status: UpdateStatus, message: string, versions: Partial<UpdatePair> = {}, canUpdate = false) =>
        updateResult(driver, status, message, canUpdate, versions);
    progress(ctx, driver, "checking", "查询官方稳定版本");
    let latest: string;
    try { latest = await published(driver, deps); }
    catch { return out("unknown", "\u65e0\u6cd5\u8bfb\u53d6\u5b98\u65b9\u7a33\u5b9a\u53d1\u5e03\u7248\u672c\uff0c\u8bf7\u68c0\u67e5\u8054\u7f51\u72b6\u6001\u6216\u7a0d\u540e\u91cd\u8bd5\u3002", { currentVersion: local }); }
    const pair = { currentVersion: local, latestVersion: latest };
    if (!local) return out("unsupported", "\u5df2\u67e5\u5230\u5b98\u65b9\u7a33\u5b9a\u7248\u672c\uff0c\u4f46\u672a\u8bc6\u522b\u540c\u673a\u5b89\u88c5\u7248\u672c\u3002\u8bf7\u7528\u539f\u5b89\u88c5\u5de5\u5177\u6838\u5bf9\u3002", pair);
    const compared = compareVersions(local, latest);
    if (compared >= 0) return out("current", compared ? "\u672c\u673a\u7248\u672c\u9ad8\u4e8e\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248\uff0c\u4e0d\u4f1a\u964d\u7ea7\u3002" : "\u5df2\u662f\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248\u672c\u3002", pair);
    return out("available", driver === "tela" ? "\u6709\u65b0\u7248\u3002\u8bf7\u5230\u5b98\u65b9\u53d1\u5e03\u9875\u9009\u62e9\u4e0e\u5e73\u53f0\u548c CUDA \u5339\u914d\u7684\u5b8c\u6574\u53d1\u884c\u5305\uff1b\u4e0d\u4f1a\u53ea\u66ff\u6362\u53ef\u6267\u884c\u6587\u4ef6\u3002"
        : "\u6709\u65b0\u7248\u3002\u6b64\u5b89\u88c5\u4e0d\u652f\u6301\u4ece\u63a7\u5236\u53f0\u5feb\u8fdb\u66f4\u65b0\uff0c\u8bf7\u4f7f\u7528\u539f\u5b89\u88c5\u5de5\u5177\u3002", pair);
}
async function updateComfyuiMaster(root: string, source: { head: string; currentVersion: string }, ctx: UpdateContext, deps: Required<Pick<UpdateDependencies, "fetchSource" | "json">>) {
    const out = (status: UpdateStatus, message: string, canUpdate = false, versions: Partial<UpdatePair> = {}) =>
        updateResult("comfyui", status, message, canUpdate, versions);
    progress(ctx, "comfyui", "checking", "检查 ComfyUI 源码仓库与官方 master 提交");
    const currentVersion = source.head;
    const ref = await deps.json(api("comfyui") + "/git/ref/heads/master");
    if (ref?.ref !== "refs/heads/master" || ref.object?.type !== "commit" || !hash.test(ref.object?.sha ?? "")) throw new Error("ref metadata");
    const latestVersion = ref.object.sha as string;
    if (currentVersion === latestVersion) return out("current", "\u5df2\u662f\u5b98\u65b9 master \u5206\u652f\u6700\u65b0\u63d0\u4ea4\u3002", false, { currentVersion, latestVersion });
    await ensureRepoReady(root, ctx.env);
    await ensureNoUntracked(root, ctx.env);
    await checkAttributes(root, currentVersion, ctx.env);
    const comparison = await deps.json(api("comfyui") + "/compare/" + currentVersion + "..." + latestVersion + "?page=2&per_page=1");
    if (comparison?.status !== "ahead" || comparison.merge_base_commit?.sha !== currentVersion)
        return out("blocked", "\u672c\u5730\u63d0\u4ea4\u9886\u5148\u3001\u5df2\u5206\u53c9\u6216\u65e0\u6cd5\u786e\u8ba4\u5feb\u8fdb\uff1b\u4e0d\u4f1a\u56de\u9000\u6216\u5408\u5e76\u6539\u52a8\u3002", false, { currentVersion, latestVersion });
    if (ctx.expected && (currentVersion !== ctx.expected.currentVersion || latestVersion !== ctx.expected.latestVersion))
        return out("blocked", "\u7248\u672c\u5728\u68c0\u67e5\u540e\u53d1\u751f\u4e86\u53d8\u5316\uff0c\u8bf7\u91cd\u65b0\u68c0\u67e5\u5e76\u786e\u8ba4\u3002", false, { currentVersion, latestVersion });
    let busy = await ctx.beforeWrite();
    if (busy) return out("available", busy, false, { currentVersion, latestVersion });
    if (!ctx.expected) return out("available", "\u6709\u65b0\u7684\u5b98\u65b9 master \u63d0\u4ea4\uff0c\u53ef\u5feb\u8fdb\u66f4\u65b0 ComfyUI \u6e90\u7801\uff1b\u4e0d\u4f1a\u5b89\u88c5\u4f9d\u8d56\u3002", true, { currentVersion, latestVersion });
    const git = (...args: string[]) => runGit(root, args, ctx.env);
    progress(ctx, "comfyui", "downloading", "获取官方提交对象 " + displayCommit(latestVersion));
    await deps.fetchSource(root, latestVersion, ctx.env);
    progress(ctx, "comfyui", "verifying", "校验提交祖先与文件属性");
    await git("merge-base", "--is-ancestor", currentVersion, latestVersion);
    await checkAttributes(root, latestVersion, ctx.env);
    const again = await sourceState(root, ctx.env);
    if (!again || again.mode !== "master" || again.head !== currentVersion) return out("blocked", "\u672c\u5730\u7248\u672c\u5df2\u6539\u53d8\uff0c\u8bf7\u91cd\u65b0\u68c0\u67e5\u3002", false, { currentVersion, latestVersion });
    await ensureRepoReady(root, ctx.env);
    await ensureNoUntracked(root, ctx.env);
    busy = await ctx.beforeWrite();
    if (busy) return out("blocked", busy, false, { currentVersion, latestVersion });
    progress(ctx, "comfyui", "installing", "快进更新 ComfyUI 源码到 " + displayCommit(latestVersion));
    await git("merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", latestVersion);
    progress(ctx, "comfyui", "verifying", "复核更新后的源码提交");
    const afterHead = await git("rev-parse", "--verify", "HEAD^{commit}");
    if (afterHead !== latestVersion) return out("unknown", "\u65e0\u6cd5\u6838\u9a8c\u66f4\u65b0\u540e\u7684\u6e90\u7801\uff0c\u8bf7\u68c0\u67e5\u5de5\u4f5c\u533a\u540e\u91cd\u8bd5\u3002", false, { currentVersion, latestVersion });
    return out("updated", "ComfyUI \u6e90\u7801\u5df2\u5feb\u8fdb\u5230\u5df2\u786e\u8ba4\u7684\u63d0\u4ea4\u3002\u4e0b\u6b21\u542f\u52a8\u751f\u6548\uff1b\u8bf7\u6309\u5b98\u65b9\u8bf4\u660e\u68c0\u67e5 Python \u4f9d\u8d56\u3002", false, { currentVersion: latestVersion, latestVersion });
}
async function updateComfyuiTag(root: string, source: { head: string; currentVersion: string }, ctx: UpdateContext, deps: Required<Pick<UpdateDependencies, "fetchSource" | "json" | "latestReleaseTag">> & Pick<UpdateDependencies, "releaseTagCommit">) {
    const out = (status: UpdateStatus, message: string, canUpdate = false, versions: Partial<UpdatePair> = {}) =>
        updateResult("comfyui", status, message, canUpdate, versions);
    progress(ctx, "comfyui", "checking", "检查 ComfyUI 标签版本与官方发布");
    const currentVersion = source.currentVersion;
    let latestVersion: string;
    try { latestVersion = await published("comfyui", deps); }
    catch { return out("unknown", "\u65e0\u6cd5\u8bfb\u53d6\u5b98\u65b9\u7a33\u5b9a\u53d1\u5e03\u7248\u672c\uff0c\u8bf7\u68c0\u67e5\u8054\u7f51\u72b6\u6001\u6216\u7a0d\u540e\u91cd\u8bd5\u3002", false, { currentVersion }); }
    const cmp = compareVersions(currentVersion, latestVersion);
    if (cmp >= 0) return out("current", cmp ? "\u672c\u673a\u7248\u672c\u9ad8\u4e8e\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248\uff0c\u4e0d\u4f1a\u964d\u7ea7\u3002" : "\u5df2\u662f\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248\u672c\u3002", false, { currentVersion, latestVersion });
    const currentCommit = await (deps.releaseTagCommit ?? releaseTagCommit)("comfyui", currentVersion, deps);
    if (currentCommit !== source.head) return out("blocked", "\u672c\u5730\u6807\u7b7e\u4e0e\u5b98\u65b9\u53d1\u5e03\u63d0\u4ea4\u4e0d\u4e00\u81f4\uff1b\u4e3a\u907f\u514d\u8986\u76d6\u672a\u77e5\u5185\u5bb9\uff0c\u4e0d\u4f1a\u81ea\u52a8\u66f4\u65b0\u3002", false, { currentVersion, latestVersion });
    await ensureRepoReady(root, ctx.env);
    await ensureCleanTracked(root, ctx.env);
    await checkAttributes(root, source.head, ctx.env);
    const targetCommit = await (deps.releaseTagCommit ?? releaseTagCommit)("comfyui", latestVersion, deps);
    if (ctx.expected && (currentVersion !== ctx.expected.currentVersion || latestVersion !== ctx.expected.latestVersion))
        return out("blocked", "\u7248\u672c\u5728\u68c0\u67e5\u540e\u53d1\u751f\u4e86\u53d8\u5316\uff0c\u8bf7\u91cd\u65b0\u68c0\u67e5\u5e76\u786e\u8ba4\u3002", false, { currentVersion, latestVersion });
    let busy = await ctx.beforeWrite();
    if (busy) return out("available", busy, false, { currentVersion, latestVersion });
    if (!ctx.expected) return out("available", "\u6709\u65b0\u7684\u5b98\u65b9\u7a33\u5b9a\u7248\u672c\uff0c\u53ef\u5728\u4e0d\u5207\u6362\u5206\u652f\u7684\u60c5\u51b5\u4e0b\u66f4\u65b0\u5230\u8be5\u53d1\u5e03\u6807\u7b7e\uff1b\u4e0d\u4f1a\u5b89\u88c5\u4f9d\u8d56\u3002", true, { currentVersion, latestVersion });
    progress(ctx, "comfyui", "downloading", "获取目标版本提交对象 " + displayCommit(targetCommit));
    await deps.fetchSource(root, targetCommit, ctx.env);
    progress(ctx, "comfyui", "verifying", "校验目标提交与文件属性");
    await runGit(root, ["cat-file", "-e", targetCommit + "^{commit}"], ctx.env);
    await checkAttributes(root, targetCommit, ctx.env);
    const again = await sourceState(root, ctx.env);
    if (!again || again.mode !== "tag" || again.head !== source.head || again.currentVersion !== currentVersion)
        return out("blocked", "\u672c\u5730\u7248\u672c\u5df2\u6539\u53d8\uff0c\u8bf7\u91cd\u65b0\u68c0\u67e5\u3002", false, { currentVersion, latestVersion });
    await ensureRepoReady(root, ctx.env);
    await ensureCleanTracked(root, ctx.env);
    await ensureNoUntrackedCollisions(root, targetCommit, ctx.env);
    busy = await ctx.beforeWrite();
    if (busy) return out("blocked", busy, false, { currentVersion, latestVersion });
    progress(ctx, "comfyui", "installing", "检出官方稳定版本 " + latestVersion);
    await runGit(root, ["-c", "advice.detachedHead=false", "checkout", "--detach", targetCommit], ctx.env);
    progress(ctx, "comfyui", "verifying", "复核更新后的源码版本");
    const afterHead = await runGit(root, ["rev-parse", "--verify", "HEAD^{commit}"], ctx.env);
    if (afterHead !== targetCommit) return out("unknown", "\u65e0\u6cd5\u6838\u9a8c\u66f4\u65b0\u540e\u7684\u6e90\u7801\uff0c\u8bf7\u68c0\u67e5\u5de5\u4f5c\u533a\u540e\u91cd\u8bd5\u3002", false, { currentVersion, latestVersion });
    const afterVersion = await versionFile(root);
    return out("updated", "ComfyUI \u6e90\u7801\u5df2\u66f4\u65b0\u5230\u5df2\u786e\u8ba4\u7684\u5b98\u65b9\u7a33\u5b9a\u7248\u672c\u3002\u4e0b\u6b21\u542f\u52a8\u751f\u6548\uff1b\u8bf7\u6309\u5b98\u65b9\u8bf4\u660e\u68c0\u67e5 Python \u4f9d\u8d56\u3002", false, { currentVersion: afterVersion ?? latestVersion, latestVersion });
}

async function telaVariant(root: string) {
    const has = async (name: string) => isFile(path.join(root, "bin", name));
    if (await has("cublasLt64_13.dll") || await has("cudart64_13.dll")) return "cu134";
    if (await has("cublasLt64_12.dll") || await has("cudart64_12.dll")) return "cu128";
    return undefined;
}
function telaAssetName(variant: string) { return `tela-windows-x86_64-${variant}.zip`; }
async function verifyTelaPackage(root: string, expectedVersion: string, env: NodeJS.ProcessEnv, deps: Pick<UpdateDependencies, "telaVersion">) {
    const exe = path.join(root, "bin", process.platform === "win32" ? "tela.exe" : "tela");
    if (!await validFile(exe, fsConstants.X_OK)) stop("\u66f4\u65b0\u5305\u7f3a\u5c11\u53ef\u6267\u884c\u7684 tela.exe\u3002");
    for (const dir of ["bin", "lib", "include", "assets"]) if (!await isDir(path.join(root, dir))) stop(`\u66f4\u65b0\u5305\u7f3a\u5c11 ${dir} \u76ee\u5f55\u3002`);
    const got = await (deps.telaVersion ?? telaVersion)(exe, env).catch(() => undefined);
    if (got !== expectedVersion) stop(`\u66f4\u65b0\u5305\u7248\u672c\u6838\u9a8c\u5931\u8d25\uff08\u671f\u671b ${expectedVersion}\uff0c\u5b9e\u9645 ${got ?? "\u672a\u77e5"}\uff09\u3002`);
    return got;
}
async function updateTela(ctx: UpdateContext, deps: Required<Pick<UpdateDependencies, "json" | "latestReleaseTag" | "telaVersion">> & Pick<UpdateDependencies, "downloadToFile" | "extractZip" | "releaseByTag">): Promise<UpdateResult> {
    const out = (status: UpdateStatus, message: string, canUpdate = false, versions: Partial<UpdatePair> = {}) =>
        updateResult("tela", status, message, canUpdate, versions);
    progress(ctx, "tela", "checking", "检查官方版本与本机 Tela 版本");
    const exePath = ctx.env.COMFYUI2API_LAUNCH_TELA_EXE?.trim();
    const root = exePath && path.isAbsolute(exePath) ? path.dirname(path.dirname(exePath)) : undefined;
    let currentVersion: string | undefined;
    const health = ctx.localBase ? await deps.json(ctx.localBase + "/health", 1200).catch(() => null) : null;
    if (health?.ok === true && typeof health.ready === "boolean" && Number.isInteger(health.abi_version)
        && Number.isInteger(health.jobs_queued) && Number.isInteger(health.jobs_in_progress))
        currentVersion = normalizeVersion(health.version);
    if (!currentVersion && ctx.localBase && exePath && (process.platform !== "win32" || /\.exe$/i.test(exePath)) && await validFile(exePath, fsConstants.X_OK))
        currentVersion = await deps.telaVersion(exePath, ctx.env).catch(() => undefined);
    let latestVersion: string;
    try { latestVersion = await published("tela", deps); }
    catch { return out("unknown", "\u65e0\u6cd5\u8bfb\u53d6\u5b98\u65b9\u7a33\u5b9a\u53d1\u5e03\u7248\u672c\uff0c\u8bf7\u68c0\u67e5\u8054\u7f51\u72b6\u6001\u6216\u7a0d\u540e\u91cd\u8bd5\u3002", false, { currentVersion }); }
    if (!currentVersion) return out("unsupported", "\u5df2\u67e5\u5230\u5b98\u65b9\u7a33\u5b9a\u7248\u672c\uff0c\u4f46\u672a\u8bc6\u522b\u540c\u673a\u5b89\u88c5\u7248\u672c\u3002\u8bf7\u7528\u539f\u5b89\u88c5\u5de5\u5177\u6838\u5bf9\u3002", false, { currentVersion, latestVersion });
    const cmp = compareVersions(currentVersion, latestVersion);
    if (cmp >= 0) return out("current", cmp ? "\u672c\u673a\u7248\u672c\u9ad8\u4e8e\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248\uff0c\u4e0d\u4f1a\u964d\u7ea7\u3002" : "\u5df2\u662f\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248\u672c\u3002", false, { currentVersion, latestVersion });
    if (!root || !await isDir(root)) return out("available", "\u6709\u65b0\u7248\u3002\u672a\u627e\u5230\u53ef\u81ea\u52a8\u66f4\u65b0\u7684 Tela \u5b89\u88c5\u76ee\u5f55\uff1b\u8bf7\u6838\u5bf9 COMFYUI2API_LAUNCH_TELA_EXE \u6216\u5230\u5b98\u65b9\u53d1\u5e03\u9875\u624b\u52a8\u66f4\u65b0\u3002", false, { currentVersion, latestVersion });
    if (process.platform !== "win32") return out("available", "\u6709\u65b0\u7248\u3002\u5f53\u524d\u53ea\u652f\u6301 Windows x86_64 \u7684 Tela \u81ea\u52a8\u66f4\u65b0\uff1b\u8bf7\u5230\u5b98\u65b9\u53d1\u5e03\u9875\u624b\u52a8\u66f4\u65b0\u3002", false, { currentVersion, latestVersion });
    const variant = await telaVariant(root);
    if (!variant) return out("available", "\u6709\u65b0\u7248\u3002\u65e0\u6cd5\u8bc6\u522b\u672c\u673a Tela CUDA \u53d8\u4f53\uff08cu128/cu134\uff09\uff1b\u8bf7\u5230\u5b98\u65b9\u53d1\u5e03\u9875\u624b\u52a8\u9009\u62e9\u5339\u914d\u7684\u5b8c\u6574\u53d1\u884c\u5305\u3002", false, { currentVersion, latestVersion });
    const assetName = telaAssetName(variant);
    // GitHub REST API 经常因共享出口 IP 限流；官方固定发行下载地址同样受信任，
    // 仍由 SHA256SUMS.txt、trustedDownloadUrl 与安装包版本核验兜底。
    const downloadBase = "https://github.com/" + repository.tela + "/releases/download/" + encodeURIComponent(latestVersion) + "/";
    let assetUrl = downloadBase + assetName;
    let sumsUrl = downloadBase + "SHA256SUMS.txt";
    try {
        const rel = await (deps.releaseByTag ?? releaseByTag)("tela", latestVersion, { json: deps.json });
        const asset = rel.assets.find(a => a?.name === assetName && typeof a.browser_download_url === "string");
        const sumsAsset = rel.assets.find(a => a?.name === "SHA256SUMS.txt" && typeof a.browser_download_url === "string");
        if (asset?.browser_download_url && sumsAsset?.browser_download_url) {
            assetUrl = trustedDownloadUrl(asset.browser_download_url).toString();
            sumsUrl = trustedDownloadUrl(sumsAsset.browser_download_url).toString();
        }
    } catch { /* 使用上述官方固定下载地址 */ }
    trustedDownloadUrl(assetUrl); trustedDownloadUrl(sumsUrl);
    if (ctx.expected && (currentVersion !== ctx.expected.currentVersion || latestVersion !== ctx.expected.latestVersion))
        return out("blocked", "\u7248\u672c\u5728\u68c0\u67e5\u540e\u53d1\u751f\u4e86\u53d8\u5316\uff0c\u8bf7\u91cd\u65b0\u68c0\u67e5\u5e76\u786e\u8ba4\u3002", false, { currentVersion, latestVersion });
    let busy = await ctx.beforeWrite();
    if (busy) return out("available", busy, false, { currentVersion, latestVersion });
    if (!ctx.expected) return out("available", `\u6709\u65b0\u7684\u5b98\u65b9\u7a33\u5b9a\u7248\u672c\uff0c\u53ef\u81ea\u52a8\u66f4\u65b0 ${assetName}\uff08\u4f1a\u5148\u505c\u6b62\u53d7\u7ba1\u5f15\u64ce\uff0c\u4fdd\u7559 models/cache/output/run/logs/\u542f\u52a8\u5668\uff0cpresets \u4ec5\u8865\u7f3a\uff09\u3002`, true, { currentVersion, latestVersion });

    const stage = path.join(root, ".update-staging");
    const backup = path.join(root, ".update-backup");
    await fs.rm(backup, { recursive: true, force: true });
    await fs.mkdir(stage, { recursive: true });
    const download = deps.downloadToFile ?? downloadToFile;
    const extract = deps.extractZip ?? extractZip;
    const zipPath = path.join(stage, assetName);
    const sumsPath = path.join(stage, "SHA256SUMS.txt");
    try {
        progress(ctx, "tela", "downloading", "下载官方校验清单 SHA256SUMS.txt");
        await download(sumsUrl, sumsPath, 64 * 1024, 30_000);
        const checksums = parseChecksums(await fs.readFile(sumsPath, "utf8"));
        const expectedSha = checksums.get(assetName);
        if (!expectedSha || !sha256Hex.test(expectedSha)) stop("\u5b98\u65b9 SHA256SUMS.txt \u4e2d\u6ca1\u6709\u8be5\u5e73\u53f0\u5305\u7684\u6821\u9a8c\u503c\u3002");
        busy = await ctx.beforeWrite();
        if (busy) return out("blocked", busy, false, { currentVersion, latestVersion });
        progress(ctx, "tela", "downloading", "下载发行包 " + assetName);
        const got = await download(assetUrl, zipPath, 2 * 1024 * 1024 * 1024, 15 * 60_000,
            (receivedBytes, totalBytes) => progress(ctx, "tela", "downloading", "下载发行包 " + assetName,
                totalBytes ? { receivedBytes, totalBytes, percent: receivedBytes / totalBytes * 100 } : { receivedBytes }),
            undefined, expectedSha);
        progress(ctx, "tela", "verifying", "校验下载包 SHA-256 与官方清单");
        if (got.sha256.toLowerCase() !== expectedSha!.toLowerCase()) stop("\u4e0b\u8f7d\u5305 SHA-256 \u6821\u9a8c\u5931\u8d25\uff0c\u5df2\u505c\u6b62\u66f4\u65b0\u3002");
        const extractDir = path.join(stage, "pkg");
        await fs.mkdir(extractDir, { recursive: true });
        progress(ctx, "tela", "extracting", "解压发行包 " + assetName);
        await extract(zipPath, extractDir, ctx.env);
        const entries = await fs.readdir(extractDir, { withFileTypes: true });
        const pkgRoot = entries.length === 1 && entries[0].isDirectory() ? path.join(extractDir, entries[0].name) : extractDir;
        progress(ctx, "tela", "verifying", "校验更新包版本与目录结构");
        await verifyTelaPackage(pkgRoot, latestVersion, ctx.env, deps);
        busy = await ctx.beforeWrite();
        if (busy) return out("blocked", busy, false, { currentVersion, latestVersion });

        progress(ctx, "tela", "installing", "备份并替换 bin/lib/include/assets");
        await fs.mkdir(backup, { recursive: true });
        const moved: Array<{ from: string; to: string }> = [];
        const replacedFiles: Array<{ backup: string; target: string }> = [];
        const rollback = async () => {
            for (const item of [...replacedFiles].reverse()) {
                await fs.rm(item.target, { force: true }).catch(() => {});
                if (await fs.lstat(item.backup).catch(() => undefined)) await fs.rename(item.backup, item.target).catch(() => {});
            }
            for (const item of [...moved].reverse()) {
                await fs.rm(item.from, { recursive: true, force: true }).catch(() => {});
                if (await fs.lstat(item.to).catch(() => undefined)) await fs.rename(item.to, item.from).catch(() => {});
            }
        };
        try {
            for (const dir of ["bin", "lib", "include", "assets"]) {
                const src = path.join(pkgRoot, dir);
                if (!await isDir(src)) continue;
                const dst = path.join(root, dir);
                const bak = path.join(backup, dir);
                if (await fs.lstat(dst).catch(() => undefined)) {
                    await fs.rename(dst, bak);
                    moved.push({ from: dst, to: bak });
                }
                await fs.rename(src, dst);
            }
            for (const entry of await fs.readdir(pkgRoot, { withFileTypes: true })) {
                if (!entry.isFile()) continue;
                const src = path.join(pkgRoot, entry.name);
                const dst = path.join(root, entry.name);
                const bak = path.join(backup, "_root", entry.name);
                if (await fs.lstat(dst).catch(() => undefined)) {
                    await fs.mkdir(path.dirname(bak), { recursive: true });
                    await fs.rename(dst, bak);
                    replacedFiles.push({ backup: bak, target: dst });
                }
                await fs.copyFile(src, dst);
            }
            const pkgPresets = path.join(pkgRoot, "presets");
            if (await isDir(pkgPresets)) await copyMissing(pkgPresets, path.join(root, "presets"));
            progress(ctx, "tela", "verifying", "复核安装后的 Tela 版本");
            const installed = await verifyTelaPackage(root, latestVersion, ctx.env, deps);
            await fs.rm(backup, { recursive: true, force: true });
            await fs.rm(stage, { recursive: true, force: true });
            return out("updated", "Tela \u5df2\u66f4\u65b0\u5230\u5df2\u786e\u8ba4\u7684\u5b98\u65b9\u7a33\u5b9a\u7248\u672c\u3002", false, { currentVersion: installed, latestVersion });
        } catch (err) {
            await rollback().catch(() => {});
            throw err;
        }
    } finally {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    }
}
async function checkComfyuiSource(root: string, ctx: UpdateContext, deps: Required<Pick<UpdateDependencies, "fetchSource" | "json" | "latestReleaseTag" | "telaVersion">> & Pick<UpdateDependencies, "releaseTagCommit" | "releaseByTag" | "downloadToFile" | "extractZip">) {
    const out = (status: UpdateStatus, message: string, canUpdate = false, versions: Partial<UpdatePair> = {}) =>
        updateResult("comfyui", status, message, canUpdate, versions);
    let source: Awaited<ReturnType<typeof sourceState>> | undefined;
    try { source = await sourceState(root, ctx.env); }
    catch (err) {
        if (!(err instanceof Guard)) throw err;
        const currentVersion = await versionFile(root);
        let latestVersion: string | undefined;
        try { latestVersion = await published("comfyui", deps); } catch {}
        if (currentVersion && latestVersion) {
            const comparison = compareVersions(currentVersion, latestVersion);
            if (comparison >= 0) return out("unsupported", `\u5df2\u786e\u8ba4\u5b98\u65b9\u6700\u65b0\u7a33\u5b9a\u7248 ${latestVersion}\uff1b\u5f53\u524d ${currentVersion} \u4e0d\u4f4e\u4e8e\u8be5\u7248\u672c\u3002${err.message}`, false, { currentVersion, latestVersion });
            return out("available", `\u53d1\u73b0\u5b98\u65b9\u7a33\u5b9a\u7248 ${latestVersion}\uff0c\u9ad8\u4e8e\u5f53\u524d ${currentVersion}\u3002${err.message} \u8bf7\u7528\u539f\u5b89\u88c5\u5de5\u5177\u5347\u7ea7\uff0c\u4e0d\u4f1a\u5207\u6362\u5206\u652f\u6216\u8986\u76d6\u672c\u5730\u6587\u4ef6\u3002`, false, { currentVersion, latestVersion });
        }
        return out("blocked", err.message + (latestVersion ? " \u53ef\u5bf9\u7167\u5b98\u65b9\u7a33\u5b9a\u53d1\u884c\u7248\u3002" : ""));
    }
    if (!source) throw new Error("source");
    if (!source) throw new Error("source");
    if (source.mode === "master") return await updateComfyuiMaster(root, source, ctx, deps);
    return await updateComfyuiTag(root, source, ctx, deps);
}
// GET never downloads Git objects or changes the worktree. Only POST receives a compare-and-set pair from the console.
export async function localEngineUpdate(driver: UpdateDriver, ctx: UpdateContext): Promise<UpdateResult> {
    const deps = { ...defaults, ...ctx.dependencies };
    let currentVersion: string | undefined;
    const out = (status: UpdateStatus, message: string, canUpdate = false, versions: Partial<UpdatePair> = {}) =>
        updateResult(driver, status, message, canUpdate, versions);
    try {
        if (driver === "tela") return await updateTela(ctx, deps);
        const root = ctx.env.COMFYUI2API_LAUNCH_COMFYUI_ROOT?.trim();
        const hasRoot = !!(ctx.localBase && root && path.isAbsolute(root) && await validFile(path.join(root, "main.py")));
        if (!hasRoot || !(await fs.lstat(path.join(root!, ".git")).catch(() => undefined))) {
            if (hasRoot) currentVersion = await versionFile(root!);
            if (!currentVersion && ctx.localBase) {
                const stats = await deps.json(ctx.localBase + "/system_stats", 1500).catch(() => null);
                currentVersion = normalizeVersion(stats?.system?.comfyui_version);
            }
            return await checkRelease(driver, ctx, deps, currentVersion);
        }
        return await checkComfyuiSource(root!, ctx, deps);
    } catch (err) {
        if (err instanceof Guard) return out("blocked", err.message, false, { currentVersion });
        return out("unknown", ctx.expected ? "\u672a\u80fd\u5b8c\u6210\u6216\u6838\u9a8c\u66f4\u65b0\u3002\u8bf7\u68c0\u67e5 Git\u3001\u7f51\u7edc\u4e0e\u6587\u4ef6\u6743\u9650\uff0c\u91cd\u65b0\u68c0\u67e5\u5f53\u524d\u7248\u672c\u3002"
            : "\u65e0\u6cd5\u6838\u9a8c\u672c\u673a Git \u6216\u5b98\u65b9\u7248\u672c\u3002\u8bf7\u68c0\u67e5 Git\u3001\u7f51\u7edc\u6216 GitHub API \u9650\u989d\u540e\u91cd\u8bd5\u3002", false, { currentVersion });
    }
}
