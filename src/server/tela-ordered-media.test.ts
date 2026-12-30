import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createEngine } from "./engine.js";
import { createEngineServer } from "./http.js";

const uri = (kind: string, n: number) => "data:" + kind + ";base64," + Buffer.from([n]).toString("base64");
const png = (n: number) => uri("image/png", n);
const video = (n: number) => uri("video/mp4", n);
const audio = (n: number) => uri("audio/wav", n);
async function listen(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}

test("Tela media: public video route retains native JSON roles, ordered multipart text and files, and rejects unusable refs before dispatch", async t => {
    const wire: Record<string, unknown>[] = [];
    const upstream = http.createServer(async (req, res) => {
        if (req.method === "POST" && req.url === "/v1/videos") {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            wire.push(JSON.parse(Buffer.concat(chunks).toString()));
            return res.writeHead(202, {"content-type":"application/json"}).end(JSON.stringify({id:"vid_" + wire.length,status:"queued"}));
        }
        if (req.url === "/health") return res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({ok:true, ready:true, jobs_queued:0, jobs_in_progress:0}));
        res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({status:"queued"}));
    });
    const url = await listen(upstream);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tela-ordered-"));
    const engine = createEngine({dirs:{dataDir:dir, mediaDir:path.join(dir, "media")}, tela:{url, model:"h3-ref.safetensors"}});
    const server = createEngineServer(engine, {});
    const base = await listen(server);
    t.after(async () => {
        engine.close();
        server.closeAllConnections();
        upstream.closeAllConnections();
        await Promise.all([server, upstream].map(s => new Promise<void>(resolve => s.close(() => resolve()))));
        fs.rmSync(dir, {recursive:true, force:true});
    });
    const common = {model:"tela-h3", prompt:" <Picture 1> and <Video 2> ", width:1920, height:1088, seconds:8.5, fps:24};
    const post = (x: Record<string, unknown>) => fetch(base + "/v1/videos", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({...common, ...x})});
    const waitWire = async (n: number) => {
        for (let i = 0; i < 200 && wire.length < n; i++) await sleep(10);
        assert.equal(wire.length,n);
    };
    const data = {input_reference:{image_url:png(1)}, refs:[audio(21), {data:video(22).replace("data:video/mp4;base64","DATA:VIDEO/MP4;BASE64"),size:"0.23mp",window:"0-2"}, {data:png(2),size:"1mp",window:"0..1",prompt_only:true}, video(23)],
        images:[png(3)], videos:[{data:video(4),window:"w0"}, video(5)], audios:[audio(6),audio(7)],
        "first-frame":png(8), last_frame:png(9)};
    const preview = await post({...data, dry_run:true});
    assert.equal(preview.status,200,await preview.clone().text());
    const pv = (await preview.json() as any).values;
    assert.deepEqual([pv.references,pv.videos,pv.audios,pv.first_frame,pv.last_frame],[3,4,3,true,true]);
    assert.deepEqual(wire,[]);
    const jsonResponse = await post(data);
    assert.equal(jsonResponse.status,200,await jsonResponse.text());
    await waitWire(1);
    assert.deepEqual(wire[0], {prompt:"<Picture 1> and <Video 2>", size:"1920x1088", seconds:8.5, model:"h3-ref.safetensors",
        refs:[{data:png(1)}, data.refs[2], {data:png(3)}], videos:[{data:video(22),size:"0.23mp",window:"0-2"},{data:video(23)},data.videos[0],{data:video(5)}],
        audios:[audio(21),audio(6),audio(7)], "first-frame":png(8), "last-frame":png(9)});
    for (const x of [{refs:["https://example.com/a.png"]},{refs:[{data:png(2),size:"1mp:prompt"}]},
        {input_reference:{file_id:"unresolved"}},{first_frame:png(1),"first-frame":png(2)},{"last-frame":video(1)},
        {images:[{data:audio(1)}]}, {refs:[{data:audio(1),window:"w0"}]}, {refs:[{data:video(1),size:"960x640"}]},
        {refs:[{data:video(1),size:"match"}]}, {refs:[{data:video(1),size:"max"}]},
        {refs:[{data:audio(1),size:"match"}]}, {refs:[{data:audio(1),size:"max"}]},
        {refs:[{data:video(1),window:"2..1"}]}, {refs:[{data:png(1),window:"w64"}]}, {fps:30},{frames:73}]) {
        const response = await post(x); assert.equal(response.status,400,await response.text());
    }
    assert.equal(wire.length,1);
    // Even with a valid top-level prompt, the gateway must not drop native multi-shot input.
    for (const dry_run of [true, false]) {
        const response = await post({shots: [{prompt: "second shot"}], dry_run});
        assert.equal(response.status, 400, await response.clone().text());
        assert.match(await response.text(), /shots/);
    }
    const shotsForm = new FormData();
    shotsForm.set("model", "tela-h3");
    shotsForm.set("prompt", "do not silently send only this");
    shotsForm.set("shots", JSON.stringify([{prompt: "second shot"}]));
    const shotResponse = await fetch(base + "/v1/videos", {method:"POST", body:shotsForm});
    assert.equal(shotResponse.status, 400);
    assert.match(await shotResponse.text(), /shots/);
    assert.equal(wire.length, 1);
    assert.equal(engine.tasks.list().length, 1);
    const form = new FormData();
    form.set("model","tela-h3"); form.set("prompt","mixed"); form.set("frames","73");
    const addFile = (name: string, mime:string,n:number) => form.append(name,new Blob([Uint8Array.of(n)],{type:mime}),"ref");
    addFile("image[]","image/png",10); form.append("image[]",png(11)); addFile("refs","image/png",12); form.append("images",png(13));
    form.append("refs",video(24)); addFile("ref","audio/wav",25); form.append("first-frame",png(14)); addFile("last_frame","image/png",15);
    addFile("video[]","video/mp4",16); form.append("videos",video(17)); form.append("audios",audio(18)); addFile("audios","audio/wav",19);
    const response = await fetch(base + "/v1/videos", {method:"POST", body:form});
    assert.equal(response.status,200,await response.text()); await waitWire(2);
    assert.deepEqual(wire[1],{prompt:"mixed", size:"1280x704", frames:73, model:"h3-ref.safetensors",
        refs:[10,11,12,13].map(i=>({data:png(i)})), videos:[24,16,17].map(i=>({data:video(i)})), audios:[audio(25),audio(18),audio(19)],
        "first-frame":png(14), "last-frame":png(15)});

    const sized = await post({ refs:[{data:png(30),size:"match"},{data:png(31),size:"max",window:"w0-1"}], videos:[{data:video(32),window:"1-2"}] });
    assert.equal(sized.status,200,await sized.text()); await waitWire(3);
    assert.deepEqual(wire[2],{prompt:"<Picture 1> and <Video 2>", size:"1920x1088", seconds:8.5, model:"h3-ref.safetensors",
        refs:[{data:png(30),size:"match"},{data:png(31),size:"max",window:"w0-1"}], videos:[{data:video(32),window:"1-2"}]});

    const textForm = new FormData();
    textForm.set("model","tela-h3"); textForm.set("prompt","text refs"); textForm.set("seconds","5");
    textForm.append("refs", JSON.stringify({data:png(40),size:"match"}));
    textForm.append("refs", JSON.stringify({data:png(41),size:"max",window:"w0"}));
    textForm.append("refs", png(42));
    const textResponse = await fetch(base + "/v1/videos", {method:"POST", body:textForm});
    assert.equal(textResponse.status,200,await textResponse.text()); await waitWire(4);
    assert.deepEqual(wire[3], {prompt:"text refs", size:"1280x704", seconds:5, model:"h3-ref.safetensors",
        refs:[{data:png(40),size:"match"},{data:png(41),size:"max",window:"w0"},{data:png(42)}]});

    form.append("first_frame",png(20));
    const duplicated = await fetch(base + "/v1/videos", {method:"POST", body:form});
    assert.equal(duplicated.status,400,await duplicated.text());
    assert.equal(wire.length,4); assert.equal(engine.tasks.list().length,4);
    const sizeForm = new FormData();
    sizeForm.set("model","tela-h3"); sizeForm.set("prompt","default image sizes");
    sizeForm.set("ref_image_size","max");
    sizeForm.append("images",new Blob([Uint8Array.of(51)],{type:"image/png"}),"ref.png");
    sizeForm.append("refs",JSON.stringify({data:png(52),size:"match",window:"w0"}));
    sizeForm.append("refs",video(53)); sizeForm.append("first_frame",png(54));
    const sizeResponse=await fetch(base+"/v1/videos",{method:"POST",body:sizeForm});
    assert.equal(sizeResponse.status,200,await sizeResponse.clone().text());
    await waitWire(5);
    assert.deepEqual(wire[4].refs,[{data:png(51),size:"max"},{data:png(52),size:"match",window:"w0"}]);
    assert.deepEqual(wire[4].videos,[{data:video(53)}]);
    assert.equal(wire[4]["first-frame"],png(54));
    assert.equal(Object.hasOwn(wire[4],"ref_image_size"),false);
});
