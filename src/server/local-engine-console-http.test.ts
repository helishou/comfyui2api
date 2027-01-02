import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

const listen=(s:http.Server)=>new Promise<string>(r=>s.listen(0,"127.0.0.1",()=>r("http://127.0.0.1:"+(s.address() as {port:number}).port)));
const close=(s:http.Server)=>new Promise<void>(r=>s.close(()=>r()));
async function address(){const s=http.createServer(), u=await listen(s);await close(s);return u;}
test("two live managed children: authenticated HTTP shows separate merged streams; stop retains output",async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),"engine-console-http-"));
    const exe=path.join(root,process.platform==="win32"?"tela.exe":"tela");
    if(process.platform==="win32") await fs.copyFile(process.execPath,exe); else await fs.symlink(process.execPath,exe);
    const env={COMFYUI2API_FRESH_ENGINE_GUARD_MS:"0",COMFYUI2API_LAUNCH_TELA_EXE:exe,COMFYUI2API_LAUNCH_COMFYUI_EXE:process.execPath,COMFYUI2API_LAUNCH_COMFYUI_ROOT:root};
    const prev=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
    for(const [name,file] of [["comfyui","main.py"],["tela","serve"]]){
        await fs.writeFile(path.join(root,file), "const http=require('node:http'); console.log('stdout-"+name+"'); console.error('error-from-"+name+"'); console.log('Authorization: Bearer do-not-leak');const args=process.argv.slice(2); const port="+
            (name==="tela"?"args[args.indexOf('--listen')+1].split(':').at(-1)":"args[args.indexOf('--port')+1]")+
            ";http.createServer((req,res)=>res.end(JSON.stringify(req.url==='/health'?{ok:true,ready:true,jobs_queued:0,jobs_in_progress:0}:req.url==='/queue'?{queue_pending:[],queue_running:[]}:{system:{},devices:[]}))).listen(+port,'127.0.0.1');setTimeout(()=>process.exit(0),15000).unref();");
    }
    const engine=createEngine({dirs:{dataDir:root},comfyUrl:await address(),tela:{url:await address()}});
    const server=createEngineServer(engine,{token:"gateway-fixture-key"});const url=await listen(server);
    t.after(async()=>{await close(server);engine.close();for(const [k,v] of Object.entries(prev)){if(v===undefined) delete process.env[k];else process.env[k]=v;}await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:50});});
    const req=(p:string,body?:object,h:Record<string,string>={})=> fetch(url+p,{method:body?"POST":"GET",headers:{authorization:"Bearer gateway-fixture-key","content-type":"application/json","x-comfyui2api-local-engine":"1",...h},body:body?JSON.stringify(body):undefined});
    for(const d of ["comfyui","tela"]){
        const base="/api/local-engines/"+d;
        assert.equal((await req(base+"/logs?token=gateway-fixture-key",undefined,{authorization:""})).status,401);
        assert.equal((await req(base+"/terminal",{}, {origin:"https://example.invalid"})).status,403);
        assert.equal((await req(base+"/terminal",{cwd:"D:\\untrusted"})).status,400);
        const started=await req(base+"/start",{}); assert.equal(started.status,200,await started.clone().text());
        const id=(await started.json()).instanceId;
        let result;
        for(let i=0;i<40;i++){result=await(await req(base+"/logs")).json();if(result.lines?.includes("error-from-"+d))break;await delay(100);}
        assert.equal(result.managed,true);assert.ok(result.lines.includes("stdout-"+d)); assert.ok(result.lines.includes("error-from-"+d));assert.doesNotMatch(JSON.stringify(result),/do-not-leak/);
        assert.equal((await(await req(base+"/logs?revision="+result.revision)).json()).unchanged,true);
        // Logs can arrive before the engine listens. Wait for the same instance
        // to have a proven idle queue before asking to stop it.
        let ready=false;
        for(let i=0;i<60;i++){
            const state=await(await req("/api/local-engines")).json();
            const row=state.data.find((item:{driver:string})=>item.driver===d);
            if(row?.instanceId===id && row.canStop){ready=true;break;}
            await delay(100);
        }
        assert.ok(ready,"managed engine did not become safely stoppable");
        const stopped=await req(base+"/stop",{instanceId:id});assert.equal(stopped.status,200,await stopped.clone().text());
        const after=await req(base+"/logs");assert.match(after.headers.get("cache-control")??"",/no-store/);
        const archive=await after.json();assert.equal(archive.managed,false);assert.ok(archive.lines.includes("stdout-"+d));
    }
});
