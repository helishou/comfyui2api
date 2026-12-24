import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../api.js";

test("Tela preview uses a same-origin request with bearer auth, keeps 404 quiet and reads only PNG", async t => {
    const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "local-test-token" } });
    t.after(() => {
        if (storage) Object.defineProperty(globalThis, "localStorage", storage);
        else Reflect.deleteProperty(globalThis, "localStorage");
    });
    const replies = [
        new Response(null, { status: 404 }),
        new Response("wrong", { status: 200, headers: { "content-type": "text/html" } }),
        new Response(new Uint8Array([1, 2, 3]), { headers: {
            "content-type": "Image/PNG", "x-tela-preview-step": "4", "x-tela-preview-steps": "12", "x-tela-preview-seq": "3",
        } }),
    ];
    const { signal } = new AbortController();
    t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
        assert.equal(url, "/v1/videos/tela%2Ftask/preview");
        assert.equal(new Headers(options.headers).get("authorization"), "Bearer local-test-token");
        assert.equal(options.cache, "no-store");
        assert.equal(options.signal, signal);
        return replies.shift()!;
    });
    assert.equal(await api.telaPreview("tela/task", signal), null);
    await assert.rejects(api.telaPreview("tela/task", signal), /暂时读不到预览帧/);
    const frame = await api.telaPreview("tela/task", signal);
    assert.equal(frame?.step, "4");
    assert.equal(frame?.total, "12");
    assert.equal(frame?.seq, "3");
    assert.ok(frame);
    assert.deepEqual(new Uint8Array(await frame.image.arrayBuffer()), new Uint8Array([1, 2, 3]));
});
