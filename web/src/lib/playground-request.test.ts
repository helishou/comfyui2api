import assert from "node:assert/strict";
import test from "node:test";
import { playgroundBody, playgroundRequest, playgroundTelaRoute, playgroundTelaFamily } from "./playground-request.js";

test("validation-only wins over advanced JSON, with JSON or multipart transport", () => {
    for (const forced of [false, true]) {
        const body = playgroundBody({ model: "tela-h3", prompt: "fixture" }, '{"dry_run":false}', {
            cap: "video", validateOnly: !forced, forceValidation: forced, telaPreview: true,
        });
        assert.equal(body.dry_run, true);
        assert.equal(body.preview, true);
        const json = playgroundRequest(body, [], "", {});
        assert.equal(JSON.parse(String(json.body)).dry_run, true);
        const multipart = playgroundRequest(body, [["first_frame", new File(["mock"], "first.png", { type: "image/png" })]], "", {});
        assert.equal((multipart.body as FormData).get("dry_run"), "true");
        assert.equal((multipart.body as FormData).get("preview"), "true");
        assert.ok((multipart.body as FormData).get("first_frame") instanceof File);
    }
});

test("normal submit and text requests do not inherit media switches", () => {
    const baseline = { model: "ordinary" };
    assert.deepEqual(playgroundBody(baseline, "", { cap: "video" }), baseline);
    assert.deepEqual(playgroundBody(baseline, "", { cap: "text", validateOnly: true, forceValidation: true }), baseline);
    assert.equal(playgroundBody(baseline, '{"dry_run":true}', { cap: "audio" }).dry_run, true);
    assert.throws(() => playgroundBody(baseline, "[]", { cap: "video", forceValidation: true }), /必须是对象/);
});

test("a mixed exposed video model uses its current scene's Tela preview capability", () => {
    const model = { driver: "comfyui", routing: { text: "ordinary", single: "tela-h3-preset-a", multi: "ordinary" } };
    assert.equal(playgroundTelaRoute(model, 0), false);
    assert.equal(playgroundTelaRoute(model, 1), true);
    assert.equal(playgroundTelaRoute(model, 2), false);
    assert.equal(playgroundTelaRoute({ routing: { single: "__unsupported__", multi: "tela-h3" } }, 1), true);
    assert.equal(playgroundTelaRoute({ driver: "tela" }, 0), true);
    assert.equal(playgroundTelaRoute(undefined, 0), false);
});

test("sampler family follows current fixed Tela route, including single to multi fallback", () => {
    const model = { driver: "comfyui", routing: { text: "tela-h3", single: "__unsupported__", multi: "tela-magi2-preset-a" } };
    assert.equal(playgroundTelaFamily(model, 0), "h3");
    assert.equal(playgroundTelaFamily(model, 1), "magi2");
    assert.equal(playgroundTelaFamily(model, 2), "magi2");
    assert.equal(playgroundTelaFamily({ driver: "tela", id: "tela-magi2" }, 0), "magi2");
    assert.equal(playgroundTelaFamily({ driver: "tela" }, 0, "magi2"), "magi2");
});
