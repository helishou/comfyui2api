import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "vite";
import { createEngine } from "../src/server/engine.ts";
import { createEngineServer } from "../src/server/http.ts";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await fs.mkdtemp(path.join(os.tmpdir(),"runtime-stage-ui-"));
const engine = createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
const server = createEngineServer(engine,{token:"stage-test"});
const make=(id,kind,status,event,payload,model)=> {
    engine.tasks.create(id,kind,{prompt:"subject_definitions fixture"},{});
    engine.tasks.update(id,{status,model});
    if(event)engine.tasks.addEvent(id,event,payload);
};
make("one","workflow","queued","engine_handoff_wait",{reason:"peer_work"},"等待任务");
make("two","workflow","queued","engine_handoff_wait",{reason:"startup_protection"},"保护任务");
make("three","workflow","cancelled","submitted",{promptId:"old"},"取消任务");
make("four","tela:video","failed","submitted",{provider:"tela",taskId:"job-4",origin:"http://fixture"},"归档任务");
engine.tasks.addEvent("four","tela.output_ready",{taskId:"job-4",origin:"http://fixture"});
make("five","workflow","failed","submitted",{promptId:"p-5",comfyUrl:"http://fixture"},"ComfyUI归档");
engine.tasks.addEvent("five","comfy.output_ready",{promptId:"p-5",comfyUrl:"http://fixture",files:[{filename:"result.mp4"}]});
make("six","runninghub:video","failed","submitted",{backend:"runninghub",taskId:"rh-6",config:{baseUrl:"https://example.invalid"},credentialFingerprint:"fixture"},"RunningHub归档");
engine.tasks.addEvent("six","runninghub.output_ready",{taskId:"rh-6"});
server.listen(0,"127.0.0.1");await once(server,"listening");
const backend="http://127.0.0.1:"+server.address().port;
const vite=await createServer({configFile:path.resolve(import.meta.dirname,"../web/vite.config.ts"),
    server:{host:"127.0.0.1",port:0,hmr:false,proxy:{"/api":backend,"/v1":backend,"/media":backend,"/health":backend}}});
await vite.listen();
let browser;
try {
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const page=await browser.newPage({viewport:{width:1440,height:900}});
    await page.addInitScript(()=>localStorage.setItem("comfyui2api-token","stage-test"));
    const errors=[];page.on("pageerror",e=>errors.push(e.message));
    await page.goto("http://127.0.0.1:"+vite.httpServer.address().port+"/tasks");
    const row=name=>page.getByRole("row").filter({hasText:name});
    await row("等待任务").getByText("等待资源",{exact:true}).first().waitFor({timeout:60000});
    await row("保护任务").getByText("等待启动保护期",{exact:true}).first().waitFor();
    await row("归档任务").getByRole("button",{name:"取回成片"}).waitFor();
    for (const label of ["ComfyUI归档","RunningHub归档"]) await row(label).getByRole("button",{name:"取回成片"}).waitFor();
    assert.equal(await row("取消任务").getByRole("button",{name:"接回原任务"}).count(),0);
    assert.equal(await page.locator(".task-prompt-snippet").filter({hasText:"subject_definitions fixture"}).count(),6);
    const summary=page.locator('[aria-label="全局执行任务汇总"]');
    await summary.waitFor(); console.log("SUMMARY",await summary.innerText());
    assert.match(await summary.innerText(),/排队中\s*2/);
    assert.match(await summary.innerText(),/归档待恢复\s*3/);
    await row("归档任务").getByRole("button",{name:"详情"}).click();
    await page.getByText("引擎已出片，归档失败",{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
    console.log("PASS lifecycle list/detail, counts, canceled no reclaim, archive-only action");
}finally{
    await browser?.close();await vite.close();server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));engine.close();await fs.rm(root,{recursive:true,force:true});
}
