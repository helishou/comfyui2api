import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";
import { createModel, updateModel } from "../models/registry.js";
import { TELA_H3_MODEL } from "../runtime/tela-h3.js";

test("read-only dynamic budget unions all declared enabled candidates without route selection or task writes", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "omni-budget-http-"));
    const engine = createEngine({dirs:{dataDir:root,mediaDir:path.join(root,"media")},databaseFile:path.join(root,"engine.sqlite")});
    const server = createEngineServer(engine);
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        engine.close(); fs.rmSync(root,{recursive:true,force:true});
    });
    const base = "http://127.0.0.1:"+(server.address() as {port:number}).port;
    const makeWorkflow = async (name:string,n:number) => {
        const graph:Record<string,unknown>={"output":{class_type:"SaveVideo",inputs:{video:"fixture"}}};
        const fields=Array.from({length:n},(_,i)=>{
            const id=String(i+1);
            graph[id]={class_type:"LoadImage",inputs:{image:"fixture.png"}};
            (graph.output as {inputs:Record<string,unknown>}).inputs["image"+id]=[id,0];
            return {id:"ref"+id,node:id,input:"image",type:"image" as const,name:"Image "+id};
        });
        const {name:workflow}=await engine.workflows.upload(name,graph);
        await engine.workflows.saveConfig(workflow,{title:name,backend:"comfyui",operation:"video",description:"",fields,outputNodes:["output"]});
        return workflow;
    };
    const short=await makeWorkflow("short.json",2), wide=await makeWorkflow("wide.json",5), disabled=await makeWorkflow("disabled.json",9);
    const candidate=(workflow:string,enabled=true)=>({workflow,enabled,triggers:["untrusted keyword"]});
    const model=createModel(engine,{name:"omni-budget",alias:"budget-alias",capability:"video",workflows:[short,wide],
        omni:{enabled:true,indexPrompt:"",candidates:[candidate(short),candidate(wide),candidate(disabled,false)],defaultByScenario:{multi:short}}});
    let providerCalls=0;
    t.mock.method(engine.executor,"runBackground",async()=>{providerCalls++;throw new Error("unexpected provider");});
    const get=async()=>{
        const response=await fetch(base+"/v1/models/budget-alias?omni_reference_budget=1");
        assert.equal(response.status,200);
        assert.equal(response.headers.get("cache-control"),"no-store");
        const body=await response.json() as any;
        assert.equal(body.id,"budget-alias");
        assert.equal(body.requested_model,"budget-alias");
        assert.equal(body.routing_mode,"llm");
        assert.equal(body.workflow_capability_provisional,true);
        assert.equal(body.workflow_revision,undefined);
        assert.deepEqual(body.fields,[]);
        return body.omni_reference_budget;
    };
    const expectUnknown=async()=>{
        const result=await get();
        assert.equal(result.status,"unverified");
        assert.equal(result.max_images,undefined);
    };
    const exact=await get();
    assert.deepEqual(exact,{version:1,scope:"enabled_candidates_total_image_upper_bound",status:"verified",max_images:5,
        candidates:[{workflow:short,status:"verified",max_images:2},{workflow:wide,status:"verified",max_images:5}]});
    // Re-read the current configuration, not a previously selected default.
    const d=await engine.workflows.get(wide);
    await engine.workflows.saveConfig(wide,{...d.config,fields:d.config.fields.slice(0,4)});
    assert.equal((await get()).max_images,4);
    for(const unknown of [TELA_H3_MODEL,"custom/missing.json"]){
        updateModel(engine,model.id,{omni:{...model.omni!,candidates:[candidate(short),candidate(unknown)]}});
        await expectUnknown();
        assert.equal((await get()).candidates.length,2);
    }
    await engine.workflows.saveConfig(wide,{...d.config,runTarget:"cloud"});
    updateModel(engine,model.id,{omni:{...model.omni!,candidates:[candidate(short),candidate(wide)]}});
    await expectUnknown();
    await engine.workflows.saveConfig(wide,{...d.config,runTarget:"local",
        fields:[...d.config.fields,{id:"bad",node:"missing",input:"image",type:"image",name:"bad"}]});
    await expectUnknown();
    await engine.workflows.saveConfig(wide,{...d.config,runTarget:"local"});
    updateModel(engine,model.id,{omni:{...model.omni!,candidates:[]}});
    await expectUnknown();
    updateModel(engine,model.id,{omni:model.omni});
    const plan=await fetch(base+"/v1/models/budget-alias?video_workflow_plan=1&reference_count=2");
    assert.equal(plan.status,409);
    assert.equal((await plan.json() as any).error.code,"workflow_revision_unavailable");
    assert.equal(providerCalls,0);
    assert.equal(engine.tasks.list().length,0);
});
