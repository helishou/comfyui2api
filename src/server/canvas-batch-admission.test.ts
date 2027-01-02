import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CanvasBatchAdmission } from "./canvas-batch-admission.js";
import type { EngineDatabase } from "../storage/database.js";

const signal=()=>new AbortController().signal;
test("first admitted batch keeps exclusive dispatch across segment gaps, unrelated FIFO resumes after release",async()=>{
    const db=new DatabaseSync(":memory:") as EngineDatabase;
    const gate=new CanvasBatchAdmission(db);
    try {
        gate.renew("A");gate.renew("B");
        const a1=await gate.take("A",signal());
        assert.equal(gate.status().owner,"A");
        const observed:string[]=[];
        const single=gate.take(undefined,signal()).then(r=>{observed.push("single");return r;});
        const b=gate.take("B",signal()).then(r=>{observed.push("B");return r;});
        a1();
        await Promise.resolve();assert.deepEqual(observed,[]);
        const a2=await gate.take("A",signal());observed.push("A2");
        a2();assert.deepEqual(observed,["A2"]);
        gate.release("A");
        (await single)();(await b)();gate.release("B");
        assert.deepEqual(observed,["A2","single","B"]);
    }finally{gate.close();db.close();}
});
test("lease expiry, restart and abort never create an unbounded reservation or re-admit cancelled work",async()=>{
    const db=new DatabaseSync(":memory:") as EngineDatabase;let now=1000;
    let gate=new CanvasBatchAdmission(db,()=>now);
    try{
        gate.renew("A");(await gate.take("A",signal()))();gate.close();
        gate=new CanvasBatchAdmission(db,()=>now);
        assert.equal(gate.status().owner,"A");
        let admitted=false;
        const abort=new AbortController();
        const pending=gate.take(undefined,abort.signal).then(r=>{admitted=true;return r;});
        abort.abort(Error("cancelled"));
        await assert.rejects(pending,/cancelled/);assert.equal(admitted,false);
        now+=120001;
        const r=await gate.take(undefined,signal());r();
        assert.equal(gate.state("A")?.state,"expired");
        await assert.rejects(gate.take("A",signal()),/有效/);
        gate.renew("A");(await gate.take("A",signal()))();gate.release("A");
    }finally{gate.close();db.close();}
});
