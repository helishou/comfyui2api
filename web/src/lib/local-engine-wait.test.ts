import assert from "node:assert/strict";
import test from "node:test";
import { localEngineWait } from "./local-engine-wait";

test("handoff describes the waiting driver, peer and pre-submission state without replacing engine phase", () => {
    for (const [driver, peer, source, target] of [["comfyui","tela","Tela","ComfyUI"],["tela","comfyui","ComfyUI","Tela"]] as const) {
        const wait = localEngineWait({driver,resourceHandoff:{peer,waiting:2}})!;
        assert.equal(wait.label,"等资源 · 2");
        assert.match(wait.detail,new RegExp("2 个请求在等 "+source+".*尚未提交给 "+target));
    }
});
test("absent legacy state, admitted/aborted requests and malformed counters do not show a waiting badge", () => {
    assert.equal(localEngineWait(),undefined); assert.equal(localEngineWait({driver:"comfyui"}),undefined);
    for (const waiting of [0,-1,0.5,NaN]) assert.equal(localEngineWait({driver:"comfyui",resourceHandoff:{waiting,peer:"tela"}}),undefined);
    assert.equal(localEngineWait({driver:"comfyui",resourceHandoff:{waiting:1,peer:"comfyui"}}),undefined);
});
