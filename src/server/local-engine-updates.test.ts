import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import { promisify } from "node:util";
import { localEngineUpdate, type UpdateContext, type UpdateDependencies } from "./local-engine-updates.js";

const exec = promisify(execFile);
const git = async (root: string, ...args: string[]) => (await exec("git", ["-C", root, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_EMAIL: "fixture@example.test" },
})).stdout.trim();
const tempDirs: string[] = [];
// 测试结束时统一清理：必须晚于各用例关闭引擎/服务器，否则 Windows 上仍被占用的
// SQLite shm 文件会让 rm 一直等待（Linux 可以删除打开中的文件，Windows 不行）。
after(async () => { for (const dir of tempDirs) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
async function tmp(t: TestContext) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "engine-update-"));
    tempDirs.push(dir);
    return dir;
}
async function fixture(t: TestContext, overwriteIgnored = false) {
    const base = await tmp(t), repo = path.join(base, "remote"), root = path.join(base, "install");
    await fs.mkdir(repo); await git(repo, "init", "-b", "master");
    await fs.writeFile(path.join(repo, "main.py"), "old\n");
    await fs.writeFile(path.join(repo, "comfyui_version.py"), '__version__ = "0.48.0"\n');
    await fs.writeFile(path.join(repo, ".gitignore"), "/notes.txt\n");
    await git(repo, "add", "."); await git(repo, "commit", "-m", "old");
    const old = await git(repo, "rev-parse", "HEAD");
    await git(base, "clone", repo, root); await git(root, "remote", "set-url", "origin", "https://github.com/comfyanonymous/ComfyUI.git");
    await fs.writeFile(path.join(repo, "main.py"), "new\n");
    if (overwriteIgnored) { await fs.writeFile(path.join(repo, "notes.txt"), "upstream"); await git(repo, "add", "-f", "notes.txt"); }
    await git(repo, "commit", "-am", "next");
    const next = await git(repo, "rev-parse", "HEAD");
    let fetches = 0;
    const dependencies: Partial<UpdateDependencies> = {
        json: async url => {
            assert.match(url, /^https:\/\/api\.github\.com\/repos\/Comfy-Org\/ComfyUI\//);
            if (url.endsWith("/git/ref/heads/master")) return { ref: "refs/heads/master", object: { type: "commit", sha: next } };
            if (url.includes("/compare/")) return { status: "ahead", merge_base_commit: { sha: old } };
            if (url.includes("/releases?")) return [
                { tag_name: "v0.49.0", draft: false, prerelease: false },
                { tag_name: "v0.49.3", draft: false, prerelease: true },
                { tag_name: "v0.49.4", draft: true, prerelease: true },
            ];
            throw Error("unexpected URL");
        },
        // Production fetch uses the fixed official HTTPS source; test transfer uses an isolated local Git remote.
        fetchSource: (cwd, sha) => { fetches++; assert.equal(sha, next); return git(cwd, "fetch", "--no-tags", "--no-write-fetch-head", repo, sha); },
    };
    const ctx: UpdateContext = { env: { ...process.env, COMFYUI2API_LAUNCH_COMFYUI_ROOT: root, COMFYUI2API_LAUNCH_COMFYUI_EXE: process.execPath },
        localBase: "http://127.0.0.1:8188", beforeWrite: async () => undefined, dependencies };
    const expected = { currentVersion: old, latestVersion: next };
    return { root, repo, base, old, next, ctx, expected, fetched: () => fetches };
}
test("explicit approved official commit fast-forwards without running hooks or touching unrelated ignored files", async t => {
    const f = await fixture(t);
    const file = path.join(f.root, "notes.txt"); await fs.writeFile(file, "do not touch");
    const hook = path.join(f.root, ".git", "hooks", "post-merge");
    await fs.writeFile(hook, "#!/bin/sh\necho bad > ran-hook\n", { mode: 0o755 });
    const get = await localEngineUpdate("comfyui", f.ctx);
    assert.equal(get.status, "available", get.message); assert.equal(get.canUpdate, true);
    assert.equal(get.currentVersion, f.old); assert.equal(get.latestVersion, f.next);
    assert.equal(f.fetched(), 0); assert.equal(await fs.readFile(path.join(f.root, "main.py"), "utf8"), "old\n");
    await assert.rejects(git(f.root, "cat-file", "-e", f.next)); // GET did not fetch a single object.
    const post = await localEngineUpdate("comfyui", { ...f.ctx, expected: f.expected });
    assert.equal(post.status, "updated", post.message); assert.equal(post.currentVersion, f.next);
    assert.equal(await git(f.root, "rev-parse", "HEAD"), f.next); assert.equal(await fs.readFile(file, "utf8"), "do not touch");
    await assert.rejects(fs.access(path.join(f.root, "ran-hook")));
    assert.equal((await localEngineUpdate("comfyui", f.ctx)).status, "current"); assert.equal(f.fetched(), 1);
});
for (const mode of ["dirty", "untracked", "fork", "detached", "tracking", "split", "skipworktree", "unsafe-config", "attributes", "ignored-attributes", "stale-confirm", "busy"] as const) {
    test("refuse " + mode + " without downloading or applying a commit", async t => {
        const f = await fixture(t);
        if (mode === "dirty") await fs.writeFile(path.join(f.root, "main.py"), "my changes\n");
        if (mode === "untracked") await fs.writeFile(path.join(f.root, "keep.txt"), "mine");
        if (mode === "fork") await git(f.root, "remote", "set-url", "origin", "https://example.test/Comfy-Org/ComfyUI.git");
        if (mode === "detached") await git(f.root, "checkout", "--detach", f.old);
        if (mode === "tracking") await git(f.root, "config", "branch.master.merge", "refs/heads/custom");
        if (mode === "split") {
            const original = f.ctx.dependencies!.json!;
            f.ctx.dependencies!.json = url => url.includes("/compare/") ? Promise.resolve({ status: "diverged" }) : original(url);
        }
        if (mode === "skipworktree") { await git(f.root, "update-index", "--skip-worktree", "main.py"); await fs.writeFile(path.join(f.root, "main.py"), "my changes"); }
        if (mode === "unsafe-config") await git(f.root, "config", "filter.custom.clean", "unused");
        if (mode === "attributes") await fs.writeFile(path.join(f.root, ".git", "info", "attributes"), "*.py filter=example\n");
        if (mode === "ignored-attributes") {
            await fs.appendFile(path.join(f.root, ".git", "info", "exclude"), "\n.gitattributes\n");
            await fs.writeFile(path.join(f.root, ".gitattributes"), "*.py filter=example\n");
        }
        if (mode === "stale-confirm") f.expected.latestVersion = "1".repeat(40);
        if (mode === "busy") f.ctx.beforeWrite = async () => "busy";
        const result = await localEngineUpdate("comfyui", { ...f.ctx, expected: f.expected });
        assert.equal(result.canUpdate, false); assert.notEqual(result.status, "updated"); assert.equal(f.fetched(), 0);
        assert.equal(await git(f.root, "rev-parse", "HEAD"), f.old);
    });
}
test("changes or an occupied engine after the fetch are checked again before modifying files", async t => {
    for (const dirty of [true, false]) {
        const f = await fixture(t), download = f.ctx.dependencies!.fetchSource!;
        f.ctx.dependencies!.fetchSource = async (...args) => {
            const value = await download(...args);
            if (dirty) await fs.writeFile(path.join(f.root, "main.py"), "during fetch");
            return value;
        };
        let checks = 0;
        f.ctx.beforeWrite = async () => ++checks === 2 && !dirty ? "occupied" : undefined;
        const out = await localEngineUpdate("comfyui", { ...f.ctx, expected: f.expected });
        assert.equal(out.status, "blocked");
        assert.equal(await git(f.root, "rev-parse", "HEAD"), f.old);
        if (dirty) assert.equal(await fs.readFile(path.join(f.root, "main.py"), "utf8"), "during fetch");
    }
});
test("an ignored local file that becomes tracked upstream is never overwritten", async t => {
    const f = await fixture(t, true), file = path.join(f.root, "notes.txt");
    await fs.writeFile(file, "keep this");
    const out = await localEngineUpdate("comfyui", { ...f.ctx, expected: f.expected });
    assert.notEqual(out.status, "updated"); assert.equal(await git(f.root, "rev-parse", "HEAD"), f.old);
    assert.equal(await fs.readFile(file, "utf8"), "keep this");
});
test("portable stable comparisons are numeric; unknown builds do not infer current", async t => {
    const base = await tmp(t);
    const ctx: UpdateContext = { env: { COMFYUI2API_LAUNCH_COMFYUI_ROOT: base, COMFYUI2API_LAUNCH_TELA_EXE: process.execPath },
        localBase: "http://127.0.0.1:8765", beforeWrite: async () => undefined,
        dependencies: { json: async url => url.endsWith("/system_stats") ? { system: { comfyui_version: "0.48.0" } }
            : url.includes("/releases?") ? [{ tag_name: "v0.10.0", draft: false, prerelease: false }] : { tag_name: "v0.10.0" },
            telaVersion: async () => "v0.9.9" } };
    const tela = await localEngineUpdate("tela", ctx);
    assert.equal(tela.status, "available"); assert.equal(tela.canUpdate, false); assert.equal(tela.latestVersion, "v0.10.0");
    assert.equal(tela.releaseUrl, "https://github.com/sfumato-ai/tela/releases/latest");
    ctx.dependencies!.telaVersion = async () => undefined;
    assert.equal((await localEngineUpdate("tela", ctx)).status, "unsupported");
    assert.equal((await localEngineUpdate("comfyui", ctx)).status, "current");
    await fs.writeFile(path.join(base, "main.py"), "not executed");
    await fs.writeFile(path.join(base, "comfyui_version.py"), '__version__ = "0.1.0"\n');
    const portable = await localEngineUpdate("comfyui", ctx); assert.equal(portable.status, "available"); assert.equal(portable.canUpdate, false);
    assert.equal(portable.currentVersion, "v0.1.0");
    ctx.dependencies!.json = async () => { throw Error("temporary upstream failure with private path"); };
    ctx.dependencies!.latestReleaseTag = async () => "v0.10.0";
    const fallback = await localEngineUpdate("comfyui", ctx);
    assert.equal(fallback.status, "available"); assert.equal(fallback.latestVersion, "v0.10.0", "public GitHub redirect bypasses REST API rate limits");
    ctx.dependencies!.latestReleaseTag = async () => { throw Error("offline"); };
    const offline = await localEngineUpdate("comfyui", ctx); assert.equal(offline.status, "unknown"); assert.equal(offline.currentVersion, "v0.1.0");
    assert.doesNotMatch(offline.message, /private/);
});
test("detached official stable tag updates to latest stable tag without switching branches", async t => {
    const f = await fixture(t);
    await git(f.root, "tag", "v0.48.0", f.old);
    await git(f.root, "checkout", "--detach", "v0.48.0");
    const tagged = async (url: string) => url.includes("/git/ref/tags/") ? { ref: url.endsWith("v0.48.0") ? "refs/tags/v0.48.0" : "refs/tags/v0.49.3", object: { type: "commit", sha: url.endsWith("v0.48.0") ? f.old : f.next } }
        : url.includes("/releases?") ? [{ tag_name: "v0.49.3", draft: false, prerelease: false }] : { tag_name: "v0.49.3" };
    const ctx = { ...f.ctx, dependencies: { ...f.ctx.dependencies!, json: tagged } };
    const check = await localEngineUpdate("comfyui", ctx);
    assert.equal(check.status, "available", check.message);
    assert.equal(check.canUpdate, true);
    assert.equal(check.currentVersion, "v0.48.0");
    assert.equal(check.latestVersion, "v0.49.3");
    const applied = await localEngineUpdate("comfyui", { ...ctx, expected: { currentVersion: "v0.48.0", latestVersion: "v0.49.3" } });
    assert.equal(applied.status, "updated", applied.message);
    assert.equal(await git(f.root, "rev-parse", "HEAD"), f.next);
    assert.equal(await git(f.root, "symbolic-ref", "--quiet", "--short", "HEAD").catch(() => ""), "");
});

test("fixed or detached ComfyUI checkout reports its stable release version without suggesting a branch switch", async t => {
    const f = await fixture(t);
    await git(f.root, "checkout", "--detach", f.old);
    const result = await localEngineUpdate("comfyui", f.ctx);
    assert.equal(result.status, "available", result.message);
    assert.equal(result.currentVersion, "v0.48.0");
    assert.equal(result.latestVersion, "v0.49.3");
    assert.equal(result.canUpdate, false);
    assert.match(result.message, /原安装工具升级/);
});
test("online Tela reports official health version without launching any executable", async () => {
    let execs = 0;
    const ctx: UpdateContext = { env: { COMFYUI2API_LAUNCH_TELA_EXE: process.execPath }, localBase: "http://127.0.0.1:8765",
        beforeWrite: async () => "active", dependencies: {
            json: async url => url.endsWith("/health") ? { ok: true, ready: true, abi_version: 1, jobs_queued: 0, jobs_in_progress: 1, version: "0.8.0" }
                : url.includes("/releases?") ? [{ tag_name: "v0.9.0", draft: false, prerelease: false }] : { tag_name: "v0.9.0" }, telaVersion: async () => { execs++; return "v0.1.0"; } } };
    const result = await localEngineUpdate("tela", ctx);
    assert.equal(result.currentVersion, "v0.8.0"); assert.equal(result.status, "available"); assert.equal(execs, 0);
    ctx.dependencies!.json = async url => url.endsWith("/health") ? { ok: true, version: "0.8.0" } : { tag_name: "v0.9.0" };
    assert.equal((await localEngineUpdate("tela", ctx)).status, "unsupported"); assert.equal(execs, 0);
});
const listen = async (server: http.Server) => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return "http://127.0.0.1:" + (server.address() as { port: number }).port;
};
const close = (server: http.Server) => new Promise<void>(resolve => server.close(() => resolve()));

test("API refuses unapproved fields, running engines, overlapping updates, launches and new admissions", { timeout: 30_000 }, async t => {
    const { createEngine } = await import("./engine.js"), { localEngineApi } = await import("./local-engines.js");
    const f = await fixture(t), listener = http.createServer(), url = await listen(listener);
    const engine = createEngine({ dirs: { dataDir: path.join(f.base, "gateway") }, comfyUrl: url, tela: { url } });
    t.after(() => { engine.close(); if (listener.listening) listener.close(); });
    const ctl = localEngineApi(engine, f.ctx.env, f.ctx.dependencies), peer = localEngineApi(engine, f.ctx.env, f.ctx.dependencies);
    t.after(() => { ctl.disposeCustomCalls(); peer.disposeCustomCalls(); });
    const endpoint = "/api/local-engines/comfyui/update";
    const run = (method: string, value: Record<string, unknown> = {}) => ctl(method, endpoint, async () => value);
    assert.equal((await run("POST", { ...f.expected, command: "ignored" })).status, 400);
    assert.equal((await run("POST", {})).status, 400);
    const occupied = await run("GET"); assert.equal((occupied.body as any).canUpdate, false); assert.match((occupied.body as any).message, /端口/);
    await close(listener);
    const release = peer.beginUse("comfyui", url);
    assert.equal(((await run("GET")).body as any).canUpdate, false);
    release(); assert.equal(((await run("GET")).body as any).canUpdate, true);

    let allow: () => void, entered: () => void;
    const proceed = new Promise<void>(res => { allow = res; });
    const gate = new Promise<void>(res => { entered = res; });
    const original = f.ctx.dependencies!.fetchSource!;
    f.ctx.dependencies!.fetchSource = async (...args) => { entered(); await proceed; return original(...args); };
    const updating = run("POST", f.expected);
    try {
        await gate;
        assert.throws(() => peer.beginUse("comfyui", url), /更新/); assert.throws(() => peer.beginUse("tela", url), /更新/);
        assert.equal((await peer("POST", "/api/local-engines/comfyui/start", async () => ({}))).status, 409);
        assert.equal(((await run("POST", f.expected)).body as any).status, "blocked");
    } finally { allow!(); }
    assert.equal(((await updating).body as any).status, "updated"); peer.beginUse("comfyui", url)();
});
test("both update routes inherit console authorization and reject arbitrary paths even with a token", async t => {
    const { createEngine } = await import("./engine.js"), { createEngineServer } = await import("./http.js");
    const dataDir = await tmp(t), engine = createEngine({ dirs: { dataDir } }), server = createEngineServer(engine, { token: "secret" });
    const url = await listen(server); t.after(async () => { await close(server); engine.close(); });
    for (const driver of ["comfyui","tela"]) {
        const endpoint = url + "/api/local-engines/" + driver + "/update";
        for (const method of ["GET","POST"]) assert.equal((await fetch(endpoint + "?token=secret", { method })).status, 401);
        const bad = await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" },
            body: JSON.stringify({ path: "/fake", url: "https://example.test/not-used" }) });
        assert.equal(bad.status, 400);
    }
});
