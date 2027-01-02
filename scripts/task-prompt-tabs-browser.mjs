import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "vite";
import { createEngine } from "../src/server/engine.ts";
import { createEngineServer } from "../src/server/http.ts";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = await fs.mkdtemp(path.join(os.tmpdir(),"task-prompt-tabs-"));
const engine = createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")}});
const server = createEngineServer(engine,{token:"fixture"});
const original="Original prompt\n"+"line of authored input\n".repeat(30);
const parsed="Parsed prompt\n"+"line of parser result\n".repeat(30);
engine.tasks.create("with-parse","tela:video",{prompt:parsed,requestParameters:{prompt:parsed}},{});
engine.tasks.addEvent("with-parse","llm_preparse",{promptBefore:original,promptAfter:parsed,model:"fixture",ms:42});
engine.tasks.update("with-parse",{status:"succeeded"});
const historical=engine.persistence.createGenerationLog({runtimeTaskId:"with-parse",platform:"workflow",status:"success",prompt:"Historical prompt",params:{}});
const parsedLog=engine.persistence.createGenerationLog({runtimeTaskId:"with-parse",platform:"workflow",status:"success",prompt:"Historical parsed prompt",params:{llm:{promptBefore:"Historical authored",promptAfter:"Historical parsed"}}});
engine.tasks.create("no-parse","tela:video",{prompt:"Unparsed prompt"},{});
engine.tasks.update("no-parse",{status:"succeeded"});
server.listen(0,"127.0.0.1");await once(server,"listening");
const backend="http://127.0.0.1:"+server.address().port;
const vite=await createServer({configFile:path.resolve(import.meta.dirname,"../web/vite.config.ts"),server:{host:"127.0.0.1",port:0,hmr:false,proxy:{"/api":backend,"/v1":backend,"/media":backend,"/health":backend}}});
await vite.listen();
let browser;
try{
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH});
    const page=await browser.newPage({viewport:{width:1440,height:900},permissions:["clipboard-read","clipboard-write"]});
    await page.addInitScript(()=>localStorage.setItem("comfyui2api-token","fixture"));
    const origin="http://127.0.0.1:"+vite.httpServer.address().port;
    const go=async id=>page.goto(origin+"/tasks?run="+encodeURIComponent("task:"+id));
    const prompt=page.locator(".run-prompt-versions:visible");
    const choose=async label=>prompt.getByText(label,{exact:true}).click();
    const copy=async()=>{await prompt.getByRole("button",{name:"复制",exact:true}).click();return page.evaluate(()=>navigator.clipboard.readText());};
    const see=async value=>{await prompt.locator(".run-prompt-text").waitFor({timeout:60000});assert.equal(await prompt.locator(".run-prompt-text").textContent(),value);};
    await go("with-parse");await see(original);
    await choose("解析后提示词");await see(parsed);
    await prompt.getByRole("button",{name:"展开全文"}).click();
    assert.equal(await prompt.locator(".run-prompt-text").getAttribute("data-collapsed"),"false");
    assert.equal(await copy(),parsed);
    await choose("原始提示词");await see(original);assert.equal(await copy(),original);
    // Explicit deep links exercise exact historical receipts independently of list ordering.
    await page.goto(origin+"/tasks?run=task%3Awith-parse&log="+encodeURIComponent(historical.id));
    await see("Historical prompt");await choose("解析后提示词");
    await prompt.getByText(/本次记录没有解析后提示词/).waitFor();
    assert.equal(await prompt.getByRole("button",{name:"复制",exact:true}).isDisabled(),true);
    await page.goto(origin+"/tasks?run=task%3Awith-parse&log="+encodeURIComponent(parsedLog.id));
    await see("Historical authored");await choose("解析后提示词");await see("Historical parsed");
    await go("no-parse");await see("Unparsed prompt");await choose("解析后提示词");
    await prompt.getByText(/本次记录没有解析后提示词/).waitFor();
    assert.equal(await prompt.getByRole("button",{name:"复制",exact:true}).isDisabled(),true);
    assert.equal(engine.tasks.list().length,2);
    console.log("PASS task/selected historical prompt versions, expansion, clipboard and missing receipt without new generation");
}finally{
    await browser?.close();await vite.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));engine.close();await fs.rm(root,{recursive:true,force:true});
}
