import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { api } from "../api.js";

function mockToken(t: TestContext) {
    const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "test-token" } });
    t.after(() => {
        if (storage) Object.defineProperty(globalThis, "localStorage", storage);
        else Reflect.deleteProperty(globalThis, "localStorage");
    });
}

test("each local engine checks without writing; only explicit apply sends an authenticated POST", async t => {
    mockToken(t);
    const requests: string[] = [];
    const checked = { currentVersion: "a".repeat(40), latestVersion: "b".repeat(40) };
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
        const driver = path.split("/")[3];
        const headers = new Headers(init.headers);
        assert.equal(headers.get("authorization"), "Bearer test-token");
        assert.equal(headers.get("x-comfyui2api-local-engine"), "1");
        assert.equal(init.cache, "no-store");
        assert.deepEqual(init.body && JSON.parse(init.body as string), init.method === "GET" ? undefined : checked);
        requests.push(init.method + " " + path);
        return Response.json({ driver, status: init.method === "GET" ? "available" : "updated", message: "ok", canUpdate: init.method === "GET" });
    });
    for (const driver of ["comfyui", "tela"] as const) {
        assert.equal((await api.checkLocalEngineUpdate(driver)).status, "available");
        assert.equal((await api.applyLocalEngineUpdate(driver, checked)).status, "updated");
    }
    assert.deepEqual(requests, ["GET /api/local-engines/comfyui/update", "POST /api/local-engines/comfyui/update",
        "GET /api/local-engines/tela/update", "POST /api/local-engines/tela/update"]);
});

test("live update progress is read from the dedicated read-only endpoint", async t => {
    mockToken(t);
    const requests: string[] = [];
    const progress = { driver: "tela", active: true, phase: "downloading", label: "下载发行包", percent: 42.5,
        receivedBytes: 100, totalBytes: 235, at: "2027-01-02T08:00:00.000Z" };
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
        assert.equal(headersOf(init).get("authorization"), "Bearer test-token");
        assert.equal(headersOf(init).get("x-comfyui2api-local-engine"), "1");
        assert.equal(init.cache, "no-store");
        requests.push((init.method ?? "GET") + " " + path);
        return Response.json(progress);
    });
    const result = await api.localEngineUpdateProgress("tela");
    assert.deepEqual(result, progress);
    assert.deepEqual(requests, ["GET /api/local-engines/tela/update/progress"]);
});

function headersOf(init: RequestInit) { return new Headers(init.headers); }

test("stale gateway, wrong-engine, invalid and rejected responses cannot be mistaken for success", async t => {
    mockToken(t);
    const valid = { driver: "tela", status: "available", message: "ok", canUpdate: true };
    const replies = [new Response("<html>old gateway</html>"), Response.json({ ...valid, driver: "comfyui" }),
        Response.json({ ...valid, status: "newer" }), Response.json({ ...valid, canUpdate: "yes" }),
        Response.json({ ...valid, currentVersion: {} }), Response.json({ error: { message: "队列非空" } }, { status: 409 })];
    t.mock.method(globalThis, "fetch", async () => replies.shift());
    for (let n = 0; n < 5; n++) await assert.rejects(api.checkLocalEngineUpdate("tela"), /有效的引擎版本/);
    await assert.rejects(api.applyLocalEngineUpdate("tela", { currentVersion: "v1", latestVersion: "v2" }), /队列非空/);
});
