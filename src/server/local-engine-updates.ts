import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export type UpdateDriver = "comfyui" | "tela";
type UpdateStatus = "current" | "available" | "unsupported" | "blocked" | "updated" | "unknown";
export type UpdatePair = { currentVersion: string; latestVersion: string };
export type UpdateResult = Partial<UpdatePair> & { driver: UpdateDriver; status: UpdateStatus; message: string; canUpdate: boolean; releaseUrl: string };
const repository = { comfyui: "Comfy-Org/ComfyUI", tela: "sfumato-ai/tela" } as const;
const api = (driver: UpdateDriver) => "https://api.github.com/repos/" + repository[driver];
const release = (driver: UpdateDriver) => "https://github.com/" + repository[driver] + "/releases/latest";
async function latestReleaseTag(driver: UpdateDriver) {
    const response = await fetch(release(driver), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(10_000),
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
function normalizeVersion(s: unknown) {
    return typeof s === "string" && version.test(s) ? "v" + s.replace(/^v/, "") : undefined;
}
export function updateResult(driver: UpdateDriver, status: UpdateStatus, message: string, canUpdate = false,
    versions: Partial<UpdatePair> = {}): UpdateResult {
    return { driver, status, message, canUpdate, releaseUrl: release(driver), ...versions };
}

// Bounded, read-only public metadata; never forward gateway credentials.
async function json(url: string, timeout = 10_000): Promise<any> {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout),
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
export type UpdateDependencies = { fetchSource: typeof fetchSource; json: typeof json; telaVersion: typeof telaVersion; latestReleaseTag: typeof latestReleaseTag };
const defaults: UpdateDependencies = { json, telaVersion, fetchSource, latestReleaseTag };
export type UpdateContext = {
    env: NodeJS.ProcessEnv; localBase?: string; beforeWrite: () => Promise<string | undefined>;
    expected?: UpdatePair; dependencies?: Partial<UpdateDependencies>;
};
class Guard extends Error {}
const stop = (message: string): never => { throw new Guard(message); };
async function validFile(file: string | undefined, mode = constants.R_OK) {
    if (!file || !path.isAbsolute(file)) return false;
    try { return (await fs.stat(file)).isFile() && (await fs.access(file, mode), true); } catch { return false; }
}
const isFile = async (file: string) => {
    try { return (await fs.lstat(file)).isFile(); } catch { return false; }
};
async function sourceHead(root: string, env: NodeJS.ProcessEnv) {
    const meta = path.join(root, ".git");
    const git = (...args: string[]) => runGit(root, args, env);
    if (!(await fs.lstat(meta)).isDirectory() || !await isFile(path.join(meta, "config"))) stop("只支持独立 Git 检出；请在原安装工具中更新。");
    const entries = (await git("config", "--no-includes", "--file", path.join(meta, "config"), "--null", "--name-only", "--list")).split("\0").filter(Boolean);
    if (entries.some(key => !/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|symlinks|precomposeunicode|autocrlf|longpaths)|remote\.[\w.-]+\.(?:url|fetch|pushurl)|branch\.[\w./-]+\.(?:remote|merge|rebase|vscode-merge-base)|user\.(?:name|email))$/i.test(key)))
        stop("仓库有非标准 Git 配置，不能安全地从控制台更新；请用原安装工具。");
    if (await git("rev-parse", "--is-bare-repository") !== "false" ||
        (await fs.realpath(await git("rev-parse", "--show-toplevel"))) !== (await fs.realpath(root)))
        stop("此目录不是独立的 ComfyUI 工作区。");
    const origin = await git("config", "--get-all", "remote.origin.url");
    if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(?:Comfy-Org|comfyanonymous)\/ComfyUI(?:\.git)?\/?$/i.test(origin))
        stop("当前 origin 不是 ComfyUI 官方仓库，不会替换第三方分支。");
    if (await git("symbolic-ref", "--quiet", "--short", "HEAD").catch(() => "") !== "master" ||
        (await git("config", "--get-all", "branch.master.remote").catch(() => "")) !== "origin" ||
        (await git("config", "--get-all", "branch.master.merge").catch(() => "")) !== "refs/heads/master" ||
        (await git("rev-parse", "--symbolic-full-name", "@{upstream}").catch(() => "")) !== "refs/remotes/origin/master")
        stop("仅支持跟踪官方 origin/master 的 master 分支；不会切换分支或覆盖固定版本。");
    const head = await git("rev-parse", "--verify", "HEAD^{commit}");
    if (!hash.test(head)) stop("无法识别当前源码版本。");
    return head;
}
async function cleanSource(root: string, env: NodeJS.ProcessEnv) {
    const names = await fs.readdir(path.join(root, ".git"));
    if (names.some(n => ["MERGE_HEAD","CHERRY_PICK_HEAD","REVERT_HEAD","BISECT_START","rebase-apply","rebase-merge","sequencer","index.lock","shallow"].includes(n)))
        stop("Git 仓库正在操作，或使用浅克隆；请先在原安装工具中处理。");
    if (await fs.lstat(path.join(root, ".git", "info", "attributes")).catch(() => undefined) ||
        await runGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ".gitattributes", ":(glob)**/.gitattributes"], env))
        stop("检测到仓库私有或被忽略的 Git 属性规则，请改用原安装工具。");
    if ((await runGit(root, ["ls-files", "-v", "-z"], env)).split("\0").some(line => /^[a-zS] /.test(line)))
        stop("工作区有跳过检查的文件；为避免覆盖本地内容，请手动更新。");
    if (await runGit(root, ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"], env))
        stop("工作区有已修改或未跟踪的文件；请先自行保存或处理，不会自动清理。");
}
// Explicitly reject content filters in both the installed and approved trees (global/system attributes and filter commands are disabled).
async function checkAttributes(root: string, rev: string, env: NodeJS.ProcessEnv) {
    const paths = (await runGit(root, ["ls-tree", "-r", "-z", "--name-only", rev], env)).split("\0")
        .filter(file => file === ".gitattributes" || file.endsWith("/.gitattributes"));
    if (paths.length > 128) stop("Git 属性文件过多，请改用原安装工具。");
    for (const file of paths) {
        const content = await runGit(root, ["show", rev + ":" + file], env);
        if (/(?:^|\s)[!-]?filter(?:=|\s|$)/m.test(content)) stop("此检出依赖 Git 内容过滤器；请改用原安装工具。");
    }
}
async function versionFile(root: string) {
    const file = path.join(root, "comfyui_version.py");
    if (await isFile(file) && (await fs.stat(file)).size <= 4096)
        return normalizeVersion(/^__version__\s*=\s*["']([^"']+)["']/m.exec(await fs.readFile(file, "utf8"))?.[1]);
    return undefined;
}
async function published(driver: UpdateDriver, deps: UpdateDependencies) {
    // GitHub 的 /releases/latest 只取非 prerelease 的最新发布，版本号更高的 prerelease 会被漏掉。
    // 按 semver 取列表里最高版本（非 draft），再用 redirect 兜底限流。
    try {
        const list = await deps.json(api(driver) + "/releases?per_page=30");
        if (Array.isArray(list)) {
            let best: string | undefined;
            for (const item of list) {
                if (item?.draft) continue;
                const tag = normalizeVersion(item?.tag_name);
                if (tag && (!best || compareVersions(tag, best) > 0)) best = tag;
            }
            if (best) return best;
        }
    } catch { /* GitHub's unauthenticated REST API is commonly rate limited; use its public latest-release redirect. */ }
    const tag = normalizeVersion(await deps.latestReleaseTag(driver));
    if (!tag) throw new Error("release metadata");
    return tag;
}
function compareVersions(a: string, b: string) {
    const left = a.slice(1).split(".").map(Number), right = b.slice(1).split(".").map(Number);
    return left.reduce((cmp, n, i) => cmp || n - right[i], 0);
}
async function checkRelease(driver: UpdateDriver, ctx: UpdateContext, deps: UpdateDependencies, local?: string) {
    const out = (status: UpdateStatus, message: string, versions: Partial<UpdatePair> = {}, canUpdate = false) =>
        updateResult(driver, status, message, canUpdate, versions);
    let latest: string;
    try { latest = await published(driver, deps); }
    catch { return out("unknown", "无法读取官方稳定发布版本，请检查联网状态或稍后重试。", { currentVersion: local }); }
    const pair = { currentVersion: local, latestVersion: latest };
    if (!local) return out("unsupported", "已查到官方稳定版本，但未识别同机安装版本。请用原安装工具核对。", pair);
    const compared = compareVersions(local, latest);
    if (compared >= 0) return out("current", compared ? "本机版本高于官方最新稳定版，不会降级。" : "已是官方最新稳定版本。", pair);
    return out("available", driver === "tela" ? "有新版。请到官方发布页选择与平台和 CUDA 匹配的完整发行包；不会只替换可执行文件。"
        : "有新版。此安装不支持从控制台快进更新，请使用原安装工具。", pair);
}
// GET never downloads Git objects or changes the worktree. Only POST receives a compare-and-set pair from the console.
export async function localEngineUpdate(driver: UpdateDriver, ctx: UpdateContext): Promise<UpdateResult> {
    const deps = { ...defaults, ...ctx.dependencies };
    let currentVersion: string | undefined, latestVersion: string | undefined;
    const out = (status: UpdateStatus, message: string, canUpdate = false) =>
        updateResult(driver, status, message, canUpdate, { currentVersion, latestVersion });
    try {
        if (driver === "tela") {
            const exe = ctx.env.COMFYUI2API_LAUNCH_TELA_EXE?.trim();
            // Official Tela health contains version and ABI. Prefer the active instance: do not invoke a second executable while it is running.
            const health = ctx.localBase ? await deps.json(ctx.localBase + "/health", 1200).catch(() => null) : null;
            if (health?.ok === true && typeof health.ready === "boolean" && Number.isInteger(health.abi_version)
                && Number.isInteger(health.jobs_queued) && Number.isInteger(health.jobs_in_progress))
                currentVersion = normalizeVersion(health.version);
            if (!currentVersion && ctx.localBase && exe && !(await ctx.beforeWrite()) && (process.platform !== "win32" || /\.exe$/i.test(exe)) && await validFile(exe, constants.X_OK))
                currentVersion = await deps.telaVersion(exe, ctx.env).catch(() => undefined);
            return await checkRelease(driver, ctx, deps, currentVersion);
        }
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
        try { currentVersion = await sourceHead(root!, ctx.env); }
        catch (err) {
            if (!(err instanceof Guard)) throw err;
            currentVersion = await versionFile(root!); latestVersion = await published(driver, deps).catch(() => undefined);
            if (currentVersion && latestVersion) {
                const comparison = compareVersions(currentVersion, latestVersion);
                if (comparison >= 0) return out("unsupported", `已确认官方最新稳定版 ${latestVersion}；当前 ${currentVersion} 不低于该版本。${err.message}`, false);
                return out("available", `发现官方稳定版 ${latestVersion}，高于当前 ${currentVersion}。${err.message} 请用原安装工具升级，不会切换分支或覆盖本地文件。`, false);
            }
            return out("blocked", err.message + (latestVersion ? " 可对照官方稳定发行版。" : ""));
        }
        const ref = await deps.json(api(driver) + "/git/ref/heads/master");
        if (ref?.ref !== "refs/heads/master" || ref.object?.type !== "commit" || !hash.test(ref.object?.sha ?? "")) throw new Error("ref metadata");
        latestVersion = ref.object.sha as string;
        if (currentVersion === latestVersion) return out("current", "已是官方 master 分支最新提交。");
        await cleanSource(root!, ctx.env);
        await checkAttributes(root!, currentVersion, ctx.env);
        const comparison = await deps.json(api(driver) + "/compare/" + currentVersion + "..." + latestVersion + "?page=2&per_page=1");
        if (comparison?.status !== "ahead" || comparison.merge_base_commit?.sha !== currentVersion)
            return out("blocked", "本地提交领先、已分叉或无法确认快进；不会回退或合并改动。");
        if (ctx.expected && (currentVersion !== ctx.expected.currentVersion || latestVersion !== ctx.expected.latestVersion))
            return out("blocked", "版本在检查后发生了变化，请重新检查并确认。");
        let busy = await ctx.beforeWrite();
        if (busy) return out("available", busy);
        if (!ctx.expected) return out("available", "有新的官方 master 提交，可快进更新 ComfyUI 源码；不会安装依赖。", true);
        const git = (...args: string[]) => runGit(root!, args, ctx.env);
        await deps.fetchSource(root!, latestVersion, ctx.env);
        await git("merge-base", "--is-ancestor", currentVersion, latestVersion);
        await checkAttributes(root!, latestVersion, ctx.env);
        if (await sourceHead(root!, ctx.env) !== currentVersion) return out("blocked", "本地版本已改变，请重新检查。");
        await cleanSource(root!, ctx.env);
        busy = await ctx.beforeWrite();
        if (busy) return out("blocked", busy);
        await git("merge", "--ff-only", "--no-overwrite-ignore", "--no-edit", latestVersion);
        if (await sourceHead(root!, ctx.env) !== latestVersion) return out("unknown", "无法核验更新后的源码，请检查工作区后重试。");
        currentVersion = latestVersion;
        return out("updated", "ComfyUI 源码已快进到已确认的提交。下次启动生效；请按官方说明检查 Python 依赖。");
    } catch (err) {
        if (err instanceof Guard) return out("blocked", err.message);
        return out("unknown", ctx.expected ? "未能完成或核验更新。请检查 Git、网络与文件权限，重新检查当前版本。"
            : "无法核验本机 Git 或官方版本。请检查 Git、网络或 GitHub API 限额后重试。");
    }
}
