import test from "node:test";
import assert from "node:assert/strict";
import { configuredCommand, localEngineApi } from "./local-engines.js";
import { createEngine } from "./engine.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";

test("typed acceleration replaces only conflicting flags; automatic preserves external config", () => {
    const env = {COMFYUI2API_LAUNCH_COMFYUI_EXE:process.execPath, COMFYUI2API_LAUNCH_COMFYUI_ROOT:path.dirname(process.execPath),
        COMFYUI2API_LAUNCH_COMFYUI_ARGS:JSON.stringify(["--use-pytorch-cross-attention","--reserve-vram","1","--preview-method","auto"])};
    const profile = {device:0, vram:"auto" as const, idleUnload:null};
    const automatic = configuredCommand("comfyui",profile,8188,env).args;
    assert.ok(automatic.includes("--use-pytorch-cross-attention"));
    const args = configuredCommand("comfyui",{...profile,attention:"sage",reserveVramGb:2},8188,env).args;
    assert.equal(args.filter(v=>v==="--use-sage-attention").length,1);
    assert.equal(args.includes("--use-pytorch-cross-attention"),false);
    assert.equal(args[args.indexOf("--reserve-vram")+1],"2");
    assert.equal(args[args.indexOf("--preview-method")+1],"auto");
    assert.equal(args[args.indexOf("--port")+1],"8188");
    assert.equal(args[args.indexOf("--listen")+1],"127.0.0.1");
});
test("status reports observed flag without exposing argv and old setting writes preserve acceleration", async () => {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"attention-profile-"));
    const server=http.createServer((_req,res)=>res.end(JSON.stringify({system:{argv:["main.py","--use-sage-attention","private-file"]},devices:[]})));
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const engine=createEngine({dirs:{dataDir:root},comfyUrl:"http://127.0.0.1:"+(server.address() as {port:number}).port});
    try {
        const api=localEngineApi(engine,{});
        const save=async (body:Record<string,unknown>)=>api("PUT","/api/local-engines/comfyui/settings",async()=>body);
        assert.equal((await save({attention:"nonsense"})).status,400);
        assert.equal((await save({attention:"sage",reserveVramGb:2})).status,200);
        const result=await save({device:0,vram:"auto"});
        assert.equal(result.status,200);
        const row=result.body as {attentionRequested:string;profile:{attention:string;reserveVramGb:number}};
        assert.equal(row.attentionRequested,"sage");
        assert.equal(row.profile.attention,"sage");
        assert.equal(row.profile.reserveVramGb,2);
        assert.equal(JSON.stringify(row).includes("private-file"),false);
    } finally {engine.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await fs.rm(root,{recursive:true,force:true});}
});
