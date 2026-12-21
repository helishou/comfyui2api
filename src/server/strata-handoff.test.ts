import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { localEngineApi } from "./local-engines.js";
import { createStrataHandoff, defaultStrataHandoff } from "./strata-handoff.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type RouterStub = { calls: string[]; fetchImpl: typeof fetch };
function mockRouter(options: { current?: string | null; failStatus?: boolean; failUnload?: boolean; switchDelayMs?: number } = {}): RouterStub {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const route = url.replace(/^https?:\/\/[^/]+/, "");
        calls.push(`${String(init?.method ?? "GET").toUpperCase()} ${route}`);
        const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        if (route === "/status") {
            if (options.failStatus) throw new Error("fetch failed: ECONNREFUSED");
            return response({ current: options.current === undefined ? "qwen4-35b-a3b-nvfp4" : options.current });
        }
        if (route === "/router/unload") return options.failUnload ? response({ error: "boom" }, 500) : response({ ok: true });
        if (route === "/router/switch") {
            if (options.switchDelayMs) await sleep(options.switchDelayMs);
            return response({ ok: true });
        }
        if (route === "/v1/chat/completions") return response({ choices: [] });
        return response({ error: "not_found" }, 404);
    }) as typeof fetch;
    return { calls, fetchImpl };
}

const settings = (overrides: Partial<typeof defaultStrataHandoff> = {}) => ({ ...defaultStrataHandoff, enabled: true, routerUrl: "http://127.0.0.1:9", ...overrides });

test("让卡卸载已加载模型；空闲、内存足够且过冷却期后恢复并探针", async () => {
    const router = mockRouter({ current: "qwen4" });
    let time = 0;
    const handoff = createStrataHandoff({
        settings: () => settings(), hasWork: () => false, fetchImpl: router.fetchImpl,
        freemem: () => 70 * 2 ** 30, now: () => time, cooldownMs: 100, pollMs: 5,
    });
    await handoff.yieldStrata();
    assert.equal(handoff.state, "unloaded");
    assert.equal(handoff.model, "qwen4");
    assert.deepEqual(router.calls, ["GET /status", "POST /router/unload"]);
    await sleep(25);
    assert.equal(handoff.state, "unloaded", "冷却期内不得恢复");
    time = 500;
    await sleep(30);
    assert.equal(handoff.state, "idle");
    assert.ok(router.calls.includes("POST /router/switch"));
    assert.ok(router.calls.includes("POST /v1/chat/completions"));
    handoff.dispose();
});

test("队列忙或空闲内存不足时不恢复，条件齐备后恢复", async () => {
    const router = mockRouter({ current: "qwen4" });
    let time = 0, freeGb = 70, busy = false;
    const handoff = createStrataHandoff({
        settings: () => settings(), hasWork: () => busy, fetchImpl: router.fetchImpl,
        freemem: () => freeGb * 2 ** 30, now: () => time, cooldownMs: 0, pollMs: 5,
    });
    await handoff.yieldStrata();
    time = 1000; busy = true;
    await sleep(25);
    assert.equal(handoff.state, "unloaded");
    assert.equal(router.calls.some((call) => call === "POST /router/switch"), false, "队列忙时不得恢复");
    busy = false; freeGb = 10;
    await sleep(25);
    assert.equal(router.calls.some((call) => call === "POST /router/switch"), false, "空闲内存不足时不得恢复");
    freeGb = 45;
    await sleep(30);
    assert.equal(handoff.state, "idle");
    assert.ok(router.calls.includes("POST /router/switch"));
    handoff.dispose();
});

test("幂等、Strata 本就空闲、卸载被拒与 router 不可达都不抛错", async () => {
    const idleRouter = mockRouter({ current: null });
    const idle = createStrataHandoff({ settings: () => settings(), hasWork: () => false, fetchImpl: idleRouter.fetchImpl });
    await idle.yieldStrata();
    assert.equal(idle.state, "idle");
    assert.deepEqual(idleRouter.calls, ["GET /status"], "没有已加载模型时不发卸载");
    idle.dispose();

    const loaded = mockRouter({ current: "qwen4" });
    const twice = createStrataHandoff({ settings: () => settings(), hasWork: () => false, fetchImpl: loaded.fetchImpl });
    await twice.yieldStrata();
    await twice.yieldStrata();
    assert.equal(loaded.calls.filter((call) => call === "POST /router/unload").length, 1, "重复让卡只卸载一次");
    twice.dispose();

    const rejected = mockRouter({ current: "qwen4", failUnload: true });
    const refuse = createStrataHandoff({ settings: () => settings(), hasWork: () => false, fetchImpl: rejected.fetchImpl });
    await refuse.yieldStrata();
    assert.equal(refuse.state, "idle", "卸载被拒时不进入让卡状态");
    refuse.dispose();

    const down = mockRouter({ failStatus: true });
    let time = 0;
    const offline = createStrataHandoff({ settings: () => settings(), hasWork: () => false, fetchImpl: down.fetchImpl, now: () => time });
    await offline.yieldStrata();
    assert.equal(offline.state, "idle");
    const count = down.calls.length;
    await offline.yieldStrata();
    assert.equal(down.calls.length, count, "router 不可达后退避，不再反复打 router");
    offline.dispose();
});

test("恢复载入途中新任务到达：打断载入、保留待恢复模型、轮询继续", async () => {
    const router = mockRouter({ current: "qwen4", switchDelayMs: 80 });
    let time = 0;
    const handoff = createStrataHandoff({
        settings: () => settings(), hasWork: () => false, fetchImpl: router.fetchImpl,
        freemem: () => 70 * 2 ** 30, now: () => time, cooldownMs: 100, pollMs: 5,
    });
    await handoff.yieldStrata();
    time = 1000;
    await sleep(25);
    assert.equal(handoff.state, "restoring");
    await handoff.yieldStrata();
    assert.equal(handoff.state, "unloaded");
    assert.equal(handoff.model, "qwen4");
    await sleep(120);
    assert.equal(handoff.state, "unloaded", "迟到的 switch 完成不得清掉待恢复模型；冷却期内也不得立即再恢复");
    time = 5000;
    await sleep(30);
    assert.equal(router.calls.filter((call) => call === "POST /router/switch").length, 2, "打断后轮询仍在，冷却期满再次恢复");
    await sleep(120);
    assert.equal(handoff.state, "idle");
    handoff.dispose();
});

test("tela 设置校验并物化 Strata 让卡块；comfyui 不接受", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "strata-handoff-settings-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const api = localEngineApi(engine, {});
    const put = (driver: string, input: unknown) => api("PUT", `/api/local-engines/${driver}/settings`, async () => input as Record<string, unknown>);
    const get = () => api("GET", "/api/local-engines", async () => ({}));
    type Row = { driver: string; profile: { strata?: unknown }; strataHandoff?: unknown };
    try {
        const initial = (await get()).body as { data: Row[] };
        assert.deepEqual(initial.data.find((row) => row.driver === "tela")!.profile.strata, defaultStrataHandoff);
        assert.deepEqual(initial.data.find((row) => row.driver === "tela")!.strataHandoff, { state: "idle", restoreModel: null });
        assert.equal(initial.data.find((row) => row.driver === "comfyui")!.strataHandoff, undefined);

        const saved = await put("tela", { device: null, idleUnload: null, strata: { enabled: true, routerUrl: "http://127.0.0.1:8080", minFreeRamGb: 50 } });
        assert.equal(saved.status, 200);
        assert.deepEqual((saved.body as { profile: { strata?: unknown } }).profile.strata, { enabled: true, routerUrl: "http://127.0.0.1:8080", minFreeRamGb: 50 });

        const partial = await put("tela", { strata: { enabled: true } });
        assert.equal(partial.status, 200);
        assert.deepEqual((partial.body as { profile: { strata?: unknown } }).profile.strata, { ...defaultStrataHandoff, enabled: true });

        assert.equal((await put("tela", { strata: { routerUrl: "http://evil.example:8080" } })).status, 400);
        assert.equal((await put("tela", { strata: { routerUrl: "http://127.0.0.1:8080/v1" } })).status, 400);
        assert.equal((await put("tela", { strata: { minFreeRamGb: 0 } })).status, 400);
        assert.equal((await put("tela", { strata: { enabled: "yes" } })).status, 400);
        assert.equal((await put("tela", { strata: { bogus: 1 } })).status, 400);
        assert.equal((await put("comfyui", { device: 1, vram: "auto", strata: { enabled: true } })).status, 400);

        const after = (await get()).body as { data: Row[] };
        assert.deepEqual(after.data.find((row) => row.driver === "tela")!.profile.strata, { ...defaultStrataHandoff, enabled: true }, "无效输入不得破坏已存设置");
    } finally {
        api.disposeStrataHandoff();
        engine.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});