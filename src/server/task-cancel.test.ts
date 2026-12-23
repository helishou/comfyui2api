import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

/**
 * 取消必须分发给真正持有执行上下文的一方。
 *
 * 历史故障：`/v1/tasks/{id}/cancel` 只调 `tasks.cancel` + `bridge.cancel`，
 * 而工作流任务的 AbortController 与 promptId 在 executor 里，bridge 两个 Map 都没有它。
 * 结果任务表变成 cancelled，ComfyUI 里的 prompt 继续满载跑，直到被外部中断
 * （实测 21:19:28 标记取消，同一个 prompt 跑到 21:27:26，白占八分钟显存）。
 *
 * 这里只验证分发契约，不碰 ComfyUI：谁在跟踪任务，就必须由谁下发中断。
 */
function boot() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "comfyui2api-cancel-"));
    const engine = createEngine({ dirs: { dataDir: root, mediaDir: path.join(root, "media") }, comfyUrl: "http://127.0.0.1:1" });
    return {
        engine,
        close() {
            engine.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

function runningTask(engine: ReturnType<typeof createEngine>, id: string) {
    engine.tasks.create(id, "workflow", {}, {});
    engine.tasks.update(id, { status: "running" });
    return engine.tasks.get(id)!;
}

test("取消：任务由执行器跟踪时交给执行器下发，不再只改状态", () => {
    const app = boot();
    try {
        const calls: string[] = [];
        app.engine.executor.owns = (id: string) => id === "t-exec";
        app.engine.executor.cancel = (id: string) => {
            calls.push(`executor:${id}`);
            return app.engine.tasks.cancel(id);
        };
        app.engine.bridge.cancel = (id: string) => {
            calls.push(`bridge:${id}`);
            return app.engine.tasks.cancel(id);
        };
        runningTask(app.engine, "t-exec");

        const cancelled = app.engine.cancelTask("t-exec");

        assert.deepEqual(calls, ["executor:t-exec"], "取消必须落到执行器，bridge 不该被调用");
        assert.equal(cancelled?.status, "cancelled");
    } finally {
        app.close();
    }
});

test("取消：内置预设任务由 bridge 下发", () => {
    const app = boot();
    try {
        const calls: string[] = [];
        app.engine.executor.owns = () => false;
        app.engine.bridge.owns = (id: string) => id === "t-preset";
        app.engine.bridge.cancel = (id: string) => {
            calls.push(`bridge:${id}`);
            return app.engine.tasks.cancel(id);
        };
        runningTask(app.engine, "t-preset");

        app.engine.cancelTask("t-preset");

        assert.deepEqual(calls, ["bridge:t-preset"]);
    } finally {
        app.close();
    }
});

test("取消：没有活跃执行（进程重启遗留）时只收敛状态，不抛错", () => {
    const app = boot();
    try {
        runningTask(app.engine, "t-orphan");
        const cancelled = app.engine.cancelTask("t-orphan");
        assert.equal(cancelled?.status, "cancelled", "遗留任务仍要能取消，否则永远挂在 running");
    } finally {
        app.close();
    }
});

test("取消：已终态的任务原样返回，不重复下发", () => {
    const app = boot();
    try {
        const calls: string[] = [];
        app.engine.executor.owns = () => {
            calls.push("executor:owns");
            return true;
        };
        app.engine.tasks.create("t-done", "workflow", {}, {});
        app.engine.tasks.update("t-done", { status: "succeeded" });

        const returned = app.engine.cancelTask("t-done");

        assert.equal(returned?.status, "succeeded");
        assert.deepEqual(calls, [], "终态任务不该再打扰执行端");
        assert.equal(app.engine.cancelTask("t-missing"), undefined);
    } finally {
        app.close();
    }
});

test("取消：HTTP 取消路由走统一入口（工作流任务落到执行器）", async () => {
    const app = boot();
    const server = createEngineServer(app.engine);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
        const calls: string[] = [];
        app.engine.executor.owns = (id: string) => id === "t-http";
        app.engine.executor.cancel = (id: string) => {
            calls.push(`executor:${id}`);
            return app.engine.tasks.cancel(id);
        };
        runningTask(app.engine, "t-http");

        const res = await fetch(`${base}/v1/tasks/t-http/cancel`, { method: "POST" });
        assert.equal(res.status, 200);
        const body = await res.json() as { status: string };
        assert.equal(body.status, "cancelled");
        assert.deepEqual(calls, ["executor:t-http"], "/v1/tasks/:id/cancel 必须走 executor");

        // 控制台同一条链路（/api/tasks/:id/cancel）也要一致。
        calls.length = 0;
        runningTask(app.engine, "t-http2");
        app.engine.executor.owns = (id: string) => id === "t-http2";
        const res2 = await fetch(`${base}/api/tasks/t-http2/cancel`, { method: "POST" });
        assert.equal(res2.status, 200);
        assert.deepEqual(calls, ["executor:t-http2"], "/api/tasks/:id/cancel 必须走 executor");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        app.close();
    }
});

for (const api of ["api", "v1"]) {
    test(`${api} 取消长视频：超过 100 个活跃任务时仍只取消有明确归属的分段`, async (t) => {
        const app = boot();
        const { engine } = app;
        const server = createEngineServer(engine);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        t.after(async () => {
            await new Promise<void>(resolve => server.close(() => resolve()));
            app.close();
        });
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const { tasks } = engine;
        tasks.create("film", "workflow", {}, { longVideo: { segments: [{ index: 0 }, { index: 1 }, { index: 2 }] } });
        tasks.create("film-seg1", "workflow", {}, { parentTaskId: "film" });
        tasks.update("film-seg1", { status: "running" });
        for (let i = 0; i < 110; i++) runningTask(engine, `other-${i}`);
        tasks.create("film-seg2", "workflow", {}, { parentTaskId: "film" });
        tasks.create("film-seg3", "workflow", {}, { parentTaskId: "another" });
        tasks.create("film-segment-not-a-child", "workflow", {}, {});
        assert.equal(tasks.list({ status: "running" }).some(row => row.id === "film-seg1"), false);
        for (let i = 0; i < 2; i++) {
            const res = await fetch(`${base}/${api}/tasks/film/cancel`, { method: "POST" });
            assert.equal(res.status, 200);
            assert.equal((await res.json() as { status: string }).status, "cancelled");
            for (const id of ["film", "film-seg1", "film-seg2"]) {
                assert.equal(tasks.get(id)?.status, "cancelled", id);
                assert.equal(tasks.events(id).filter(e => e.payload.status === "cancelled").length, 1);
            }
            for (const id of ["film-seg3", "film-segment-not-a-child"]) assert.equal(tasks.get(id)?.status, "queued", id);
        }
    });
}

test("after restart cancellation reaches only the exact original workflow prompt and instance", async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-cancel-restart-"));
    const newer = "http://reconfigured.test", original = "http://original.test";
    const options = { dirs:{dataDir:root,mediaDir:path.join(root,"media")},comfyUrl:newer };
    const initial = createEngine(options);
    for (const id of ["mine","other-owner","replaced","missing","changed-instance","without-receipt"]) {
        runningTask(initial,id);
        initial.tasks.addEvent(id,"local_engine.bound",{driver:"comfyui",base:original});
        if(id!=="without-receipt") initial.tasks.addEvent(id,"submitted",{
            comfyUrl:id==="changed-instance"?newer:original,promptId:"p-"+id});
        if(id==="replaced") initial.tasks.update(id,{result:{workflowObservation:{phase:"submitting",url:original,previousPromptIds:["p-"+id]}}});
    }
    initial.close();
    const engine = createEngine(options);
    const realFetch = globalThis.fetch;
    const server = createEngineServer(engine);
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    const gateway = "http://127.0.0.1:"+(server.address() as {port:number}).port;
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r())); engine.close();fs.rmSync(root,{recursive:true,force:true});});
    const writes: Array<[string,unknown]> = [], queries:string[] = [];
    t.mock.method(globalThis,"fetch",async(input:string,init:RequestInit={})=>{
        const url=new URL(input);
        assert.equal(url.origin,original,"never contact the new instance");
        if((init.method??"GET")==="GET") {
            queries.push(url.pathname);
            if(url.pathname==="/queue") return Response.json({queue_running:[[1,"p-mine",{},{client_id:"mine"}]],
                queue_pending:[[2,"p-other-owner",{},{client_id:"a-different-task"}],[3,"p-replaced",{},{client_id:"replaced"}]]});
            return Response.json({});
        }
        writes.push([url.pathname,JSON.parse(String(init.body))]);return Response.json({});
    });
    for(const id of ["mine","mine","other-owner","replaced","missing","changed-instance","without-receipt"]) {
        const res=await realFetch(gateway+"/v1/tasks/"+id+"/cancel",{method:"POST"});
        assert.equal((await res.json() as {status:string}).status,"cancelled");
    }
    for(let i=0;i<100&&!writes.length;i++)await new Promise(r=>setTimeout(r,5));
    assert.deepEqual(writes.sort((a,b)=>a[0].localeCompare(b[0])),[["/interrupt",{prompt_id:"p-mine"}],["/queue",{delete:["p-mine"]}]]);
    assert.ok(queries.includes("/queue"));
    assert.ok(!queries.includes("/history/p-replaced"));
    assert.equal(engine.tasks.get("mine")?.status,"cancelled");
});
