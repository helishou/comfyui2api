import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, realpath, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { identifyLocalEngine, localEngineIdentity, stopLocalEngine, type LocalEngineLookup } from "./external-engine-stop.js";

const base = "http://127.0.0.1:8765";
const tela: LocalEngineLookup = {driver:"tela",base};
const windows = {pid:424242,born:"35570",signature:"a".repeat(64),cwd:"",exe:"C:\\Tela\\tela.exe",argv:["C:\\Tela\\tela.exe","serve"]};
function fixture() {
    let record: typeof windows | null = structuredClone(windows), health = true, stopAck = true;
    let inspections=0,stops=0;
    const instance = localEngineIdentity({platform:"win32",resolvePath:async f=>f,checkTela:async()=>health,checkComfyRoot:async root=>root==="D:\\ComfyUI",
        probe:async (_platform,req) => {
            if(req.target) {stops++; return {stopped:stopAck};}
            inspections++; return record;
        }});
    return {instance,set:(r:typeof windows|null)=>{record=r;},health:(v:boolean)=>{health=v;},ack:(v:boolean)=>{stopAck=v;},
        counts:()=>[inspections,stops]};
}
test("Windows observation mocks: recognize official Tela serve on exact loopback endpoint without launcher config; no raw command returned",async()=>{
    const f=fixture(), observed=await f.instance.identify(tela);
    assert.deepEqual(observed,{pid:windows.pid,born:windows.born,signature:windows.signature});
    await f.instance.stop(tela,observed!); assert.deepEqual(f.counts(),[2,1]);
    f.health(false); assert.equal(await f.instance.identify(tela),null);
});
test("Remote, credentials and alternate routes never inspect a local process",async()=>{
    const f=fixture();
    for(const address of ["https://remote.test:8765","http://192.168.0.2:8765","http://abc@localhost:8765","http://localhost:8765/debug","http://localhost:8765/?id=123"])
        assert.equal(await f.instance.identify({...tela,base:address}),null);
    assert.deepEqual(f.counts(),[0,0]);
});
test("PID recycling, changed signature, wrong driver/port, wrong command and missing exit proof refuse stop",async()=>{
    const f=fixture(), target=(await f.instance.identify(tela))!;
    for(const delta of [{pid:windows.pid+1},{born:"999"},{signature:"9".repeat(64)},{exe:"C:\\Other\\server.exe"},{argv:["tela.exe","models"]},
        {argv:["tela.exe","serve","--listen","127.0.0.1:9900"]}]){
        f.set({...windows,...delta}); await assert.rejects(f.instance.stop(tela,target));
    }
    assert.equal(f.counts()[1],0);
    f.set(windows); assert.equal(await f.instance.identify({...tela,executable:"D:\\stale\\tela.exe"}),null);
    f.ack(false); await assert.rejects(f.instance.stop(tela,target),/退出尚未确认/);
});
test("ComfyUI matches actual Python entry point; -c, -m, decoy argument and unknown folder cannot match",async()=>{
    const f=fixture(), exe="C:\\python\\python.exe", root="D:\\ComfyUI", entry=root+"\\main.py";
    const lookup: LocalEngineLookup = {driver:"comfyui",base:"http://localhost:8188",root,executable:exe};
    f.set({...windows,exe,argv:[exe,"-s",entry,"--port","8188"]});
    assert.ok(await f.instance.identify(lookup));
    f.set({...windows,exe,argv:[exe,"-s","ComfyUI\\main.py"],cwd:"D:\\"});
    assert.ok(await f.instance.identify(lookup),"verified cwd identifies relative entry");
    f.set({...windows,exe,argv:[exe,"-s","ComfyUI\\main.py"],cwd:"D:\\another"});
    assert.equal(await f.instance.identify(lookup),null,"a lookalike directory is not the configured root");
    for(const argv of [[exe,"-c","pass",entry],[exe,"-m","http.server",entry],[exe,"D:\\other.py",entry],[exe,"main.py"]]) {
        f.set({...windows,exe,argv}); assert.equal(await f.instance.identify(lookup),null);
    }
});
// Set COMFYUI2API_TEST_PYTHON to a trusted Python on Windows CI. Nothing on the
// configured production ports is read: the fixture always binds an ephemeral port.
const windowsPython = process.platform === "win32" && process.env.COMFYUI2API_TEST_PYTHON;
const testPython = process.platform === "linux" ? "/usr/bin/python3" : windowsPython && path.isAbsolute(windowsPython) ? windowsPython : null;
test("native listener integration: stop only a temporary Python loopback listener, never a same-PID stale token",{
    skip:!testPython,timeout:90000
},async()=>{
    const root=await mkdtemp(path.join(os.tmpdir(),"comfyui2api-test-listener-")), file=path.join(root,"main.py");
    await writeFile(file,`import socket, time
s=socket.socket()
s.bind(('127.0.0.1',0))
s.listen(1)
print(s.getsockname()[1],flush=True)
time.sleep(60)
`);
    await mkdir(path.join(root,"comfy"));
    await writeFile(path.join(root,"folder_paths.py"),"# fixture");
    await writeFile(path.join(root,"comfy","model_management.py"),"# fixture");
    const child=spawn(testPython!,["-I",file],{stdio:["ignore","pipe","ignore"]}), exit=once(child,"exit");
    try{
        const [data] = await once(child.stdout!,"data");
        const lookup:LocalEngineLookup={driver:"comfyui",root,executable:await realpath(testPython!),base:"http://127.0.0.1:"+String(data).trim()};
        const found=await identifyLocalEngine(lookup); assert.ok(found); assert.equal(found.pid,child.pid);
        await assert.rejects(stopLocalEngine(lookup,{...found,born:"1"})); assert.equal(child.exitCode,null); assert.equal(child.signalCode,null);
        assert.equal(await identifyLocalEngine({...lookup,root:os.tmpdir()}),null);
        await stopLocalEngine(lookup,found);
        await exit;
        assert.equal(await identifyLocalEngine(lookup),null);
    }finally{
        if(child.exitCode===null && child.signalCode===null) child.kill();
        await exit;
        await rm(root,{recursive:true,force:true});
    }
});
