import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createEngine, type Engine } from "./engine.js";
import { handleWorkflowApi } from "./workflow-api.js";
import { planRemakeSegments } from "../workflows/long-video.js";

const plan = planRemakeSegments(520);
assert.equal(plan.segments.length, 2);

function fixture(t: TestContext) {
    const dataDir = mkdtempSync(join(tmpdir(), "c2-long-restart-"));
    const opts = { dirs: { dataDir }, comfyUrl: "http://default.invalid" };
    let engine = createEngine(opts);
    t.after(() => { engine.close(); rmSync(dataDir, { recursive: true, force: true }); });
    return { dataDir, get engine() { return engine; }, restart() { engine.close(); engine = createEngine(opts); } };
}
function parent(e: Engine, id: string) {
    e.tasks.create(id, "workflow", { longVideo: plan }, { longVideo: plan });
    e.tasks.update(id, { status: "running" });
}
function segment(e: Engine, parentId: string, index: number, bytes?: Buffer) {
    const id = parentId + "-seg" + index;
    e.tasks.create(id, "workflow", {}, { parentTaskId: parentId });
    if (bytes) {
        const file = e.media.store(bytes, { name: "seg.mp4", mimeType: "video/mp4", category: "output" });
        const video = { filename: "seg.mp4", storageKey: file.storageKey, url: e.media.url(file), mimeType: "video/mp4" };
        e.tasks.update(id, { status: "succeeded", result: { promptId: "p-" + id, media: [video] } });
        return video;
    }
}
async function detail(e: Engine, id: string) {
    const url = new URL("http://fixture/api/tasks/" + id);
    const response = await handleWorkflowApi(e, "GET", url.pathname, url, async () => ({}));
    assert.ok(response && "body" in response);
    return response.body as { status: string; error: string; media: Array<{ storageKey: string; segment?: number }>; longVideoRecovery?: { state: string; taskId?: string; receipts: Array<{ taskId: string }> } };
}
async function terminal(e: Engine, id: string) {
    for (let i = 0; i < 500; i++) {
        const row = await detail(e, id);
        if (["failed", "succeeded", "cancelled"].includes(row.status)) return row;
        await delay(10);
    }
    assert.fail("parent did not settle: " + id);
}
const ffmpegAvailable = spawnSync("ffmpeg", ["-version"]).status === 0;
function clip(dir: string, color: string) {
    const file = join(dir, color + ".mp4");
    const cmd = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=" + color + ":s=16x16:r=10:d=0.2",
        "-threads", "1", "-c:v", "mpeg4", "-y", file]);
    assert.equal(cmd.status, 0, String(cmd.stderr)); return readFileSync(file);
}

test("restart joins exact owned archives in order; checking HTTP and restarting again cannot regenerate", { skip: !ffmpegAvailable }, async t => {
    const f = fixture(t);
    const id = "ordered";
    parent(f.engine, id);
    // Intentionally insert in reverse order, with two different, valid video fixtures.
    const blue = segment(f.engine, id, 2, clip(f.dataDir, "blue"))!;
    const red = segment(f.engine, id, 1, clip(f.dataDir, "red"))!;
    const log = f.engine.persistence.createGenerationLog({ runtimeTaskId: id, projectId: "", platform: "workflow", status: "running",
        startedAt: new Date().toISOString(), references: [], outputs: [], inputCounts: {}, params: {} });
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => { calls.push(url); throw Error("no provider calls allowed"); });
    f.restart();
    const events: string[] = [];
    f.engine.bus.subscribe(e => { if (e.entityId === id) events.push(e.type); });
    const remnant = await f.engine.bridge.reapOrphanTasks();
    assert.equal(remnant.scanned, 0, "parent has no provider prompt to reconcile");
    const done = await terminal(f.engine, id);
    assert.equal(done.status, "succeeded", done.error);
    assert.deepEqual(done.media.slice(1).map(m => [m.segment, m.storageKey]), [[1, red.storageKey], [2, blue.storageKey]]);
    assert.deepEqual(events, ["task.completed"]);
    assert.equal(f.engine.db.prepare("SELECT status FROM generation_logs WHERE id=?").get(log.id)?.status, "success");
    const joined = f.engine.media.meta(done.media[0].storageKey)!;
    const content = spawnSync("ffmpeg", ["-v", "error", "-i", joined.filePath, "-vf", "scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
    assert.equal(content.status, 0, String(content.stderr));
    assert.ok(content.stdout[0] > 150 && content.stdout.at(-1)! > 150, "first pixel red, last pixel blue");
    f.restart(); assert.deepEqual((await detail(f.engine, id)).media, done.media);
    assert.equal(f.engine.media.list().length, 3); assert.deepEqual(calls, []);
});

test("restart holds unprovable plans, projects only completed receipts, and never submits missing segments", async t => {
    const f = fixture(t);
    const seeded = ["gap", "foreign", "no-receipt", "old-receipt", "bad-file", "cancelled"];
    for (const id of seeded) {
        parent(f.engine, id); segment(f.engine, id, 1, Buffer.from("archived"));
    }
    f.engine.tasks.create("foreign-seg2", "workflow", {}, { parentTaskId: "other" });
    segment(f.engine, "no-receipt", 2);
    segment(f.engine, "old-receipt", 2);
    f.engine.tasks.addEvent("old-receipt-seg2", "submitted", { promptId: "unknown-instance" });
    segment(f.engine, "bad-file", 2, Buffer.from("archived other"));
    const gone = (f.engine.tasks.get("bad-file-seg2")!.result!.media as Array<{ storageKey: string }>)[0];
    f.engine.media.delete(gone.storageKey);
    f.engine.tasks.cancel("cancelled");
    f.engine.db.prepare("UPDATE tasks SET updated_at='2000-01-01'").run();
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => { calls.push(url); throw Error("no provider calls allowed"); });
    f.restart(); await f.engine.bridge.reapOrphanTasks();
    for (const id of seeded.slice(0, -1)) {
        const row = await terminal(f.engine, id);
        assert.equal(row.status, "failed");
        assert.match(row.error, /未重新提交/);
        assert.equal(row.longVideoRecovery?.state, "needs_review");
        assert.equal(row.longVideoRecovery?.receipts[0].taskId, id + "-seg1");
        assert.deepEqual(row.media, [], "never present a fragment as the full video");
    }
    assert.equal((await detail(f.engine, "cancelled")).status, "cancelled");
    assert.equal(f.engine.tasks.get("gap-seg2"), null);
    assert.deepEqual(calls, []);
});

test("restart observes a last segment only at its own saved endpoint, and joins after it completes", { skip: !ffmpegAvailable }, async t => {
    const f = fixture(t);
    const id = "pinned", childId = id + "-seg2", promptId = "original-prompt", endpoint = "http://original.invalid";
    parent(f.engine, id); segment(f.engine, id, 1, clip(f.dataDir, "red")); segment(f.engine, id, 2);
    f.engine.tasks.addEvent(childId, "submitted", { promptId, comfyUrl: endpoint, outputNodes: ["1"] });
    const blue = clip(f.dataDir, "blue"), requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        const u = new URL(input); requests.push((init?.method || "GET") + " " + u.origin + u.pathname);
        if (u.origin !== endpoint || (init?.method && init.method !== "GET")) throw Error("wrong provider or write");
        if (u.pathname === "/queue") return Response.json({ queue_running: [], queue_pending: [] });
        if (u.pathname === "/history/" + promptId) return Response.json({ [promptId]: {
            prompt: [1, promptId, {}, { client_id: childId }], status: { status_str: "success", completed: true },
            outputs: { "1": { videos: [{ filename: "seg.mp4", type: "output" }] } },
        } });
        if (u.pathname === "/view") return new Response(blue, { headers: { "content-type": "video/mp4" } });
        throw Error(u.pathname);
    });
    f.restart();
    assert.equal((await detail(f.engine, id)).longVideoRecovery?.taskId, childId);
    assert.equal((await f.engine.bridge.reapOrphanTasks()).resumed, 1);
    const row = await terminal(f.engine, id);
    assert.equal(row.status, "succeeded", row.error);
    assert.equal(row.media.length, 3);
    assert.deepEqual(requests, ["/queue", "/history/" + promptId, "/view"].map(p => "GET " + endpoint + p));
});

test("cancel during local assembly wins over asynchronous finalization", { skip: !ffmpegAvailable }, async t => {
    const f = fixture(t), id = "cancel-assembly";
    parent(f.engine, id);
    const bytes = clip(f.dataDir, "red");
    segment(f.engine, id, 1, bytes); segment(f.engine, id, 2, bytes);
    f.restart(); assert.equal(f.engine.cancelTask(id)?.status, "cancelled");
    await delay(100);
    assert.equal((await detail(f.engine, id)).status, "cancelled");
    assert.deepEqual((await detail(f.engine, id)).media, []);
});

test("console run plans the UI source graph, submits each window once and checkpoints its original child receipt", { skip: !ffmpegAvailable }, async t => {
    const f = fixture(t), endpoint = "http://127.0.0.1:1";
    const source = {
        nodes: [
            { id: 1, type: "VHS_LoadVideo", inputs: [{ name: "video", widget: { name: "video" } }], widgets_values: ["source.mp4"] },
            { id: 2, type: "RemakeConditioning", inputs: [{ name: "source", link: 1 }] },
            { id: 3, type: "SaveVideo", inputs: [{ name: "video", link: 2 }] },
        ],
        links: [[1, 1, 0, 2, 0, "IMAGE"], [2, 2, 0, 3, 0, "VIDEO"]],
    };
    const { name } = await f.engine.workflows.upload("remake", source);
    await f.engine.workflows.saveConfig(name, { title: "remake", operation: "", backend: "", description: "", fields: [
        { id: "source", node: "1", input: "video", name: "source", type: "video" },
    ] });
    const video = clip(f.dataDir, "blue");
    const file = join(f.dataDir, "long.mp4");
    const result = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=16x16:r=1:d=20", "-threads", "1", "-c:v", "mpeg4", "-y", file]);
    assert.equal(result.status, 0, String(result.stderr));
    const body = { clientTaskId: "live", fields: { source: "data:video/mp4;base64," + readFileSync(file).toString("base64") } };
    const submissions: Array<[string, number, number]> = [];
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        assert.equal(url.origin, endpoint);
        if (url.pathname === "/object_info") return Response.json({
            VHS_LoadVideo:{input:{required:{video:["STRING"]},optional:{skip_first_frames:["INT"],frame_load_cap:["INT"]}},output:["IMAGE"]},
            RemakeConditioning:{input:{required:{source:["IMAGE"]}},output:["VIDEO"]},
            SaveVideo:{input:{required:{video:["VIDEO"]}},output:[]},
        });
        if (url.pathname === "/upload/image") return Response.json({ name: "source.mp4" });
        if (url.pathname === "/prompt") {
            const data = JSON.parse(String(init!.body));
            const loader = data.prompt["1"].inputs;
            submissions.push([data.client_id, loader.skip_first_frames, loader.frame_load_cap]);
            return Response.json({ prompt_id: "p-" + data.client_id });
        }
        if (url.pathname.startsWith("/history/")) return Response.json({ [url.pathname.slice(9)]: {
            status: { status_str: "success", completed: true }, outputs: { "3": { videos: [{ filename: "seg.mp4", type: "output" }] } },
        } });
        if (url.pathname === "/view") return new Response(video, { headers: { "content-type": "video/mp4" } });
        return Response.json({});
    });
    const url = new URL("http://fixture/api/workflows/" + name + "/run");
    const run = () => handleWorkflowApi(f.engine, "POST", url.pathname, url, async () => body, async () => endpoint);
    assert.equal((await run())?.status, 200);
    const row = await terminal(f.engine, "live");
    assert.equal(row.status, "succeeded", row.error);
    assert.equal((await run())?.status, 200);
    const expect = planRemakeSegments(20 * 24).segments;
    assert.deepEqual(submissions, expect.map(s => ["live-seg" + (s.index + 1), s.start, s.frames]));
    const checkpoints = f.engine.tasks.events("live").filter(e => e.type === "long_video_segment_ready");
    assert.equal(checkpoints.length, 2);
    for (const e of checkpoints) {
        const child = String(e.payload.taskId);
        assert.equal(e.payload.promptId, "p-" + child);
        assert.equal(f.engine.tasks.events(child).find(e => e.type === "submitted")?.payload.comfyUrl, endpoint);
    }
    assert.deepEqual((await f.engine.workflows.get(name)).workflow, source);
});

test("an offline restart retries the original segment and assembles without another submission", { skip: !ffmpegAvailable }, async t => {
    const f = fixture(t), id = "late-engine", childId = id + "-seg2";
    const endpoint = "http://original.invalid", promptId = "accepted-before-restart";
    parent(f.engine, id);
    segment(f.engine, id, 1, clip(f.dataDir, "red"));
    segment(f.engine, id, 2);
    f.engine.tasks.addEvent(childId, "submitted", { promptId, comfyUrl: endpoint, outputNodes: ["1"] });
    const bytes = clip(f.dataDir, "blue");
    const paths: string[] = [];
    let online = false;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        const u = new URL(input); paths.push(u.pathname);
        assert.equal(u.origin, endpoint);
        assert.equal(init?.method ?? "GET", "GET", "recovery cannot re-submit");
        if (u.pathname === "/queue") return online
            ? Response.json({ queue_running: [], queue_pending: [] }) : new Response(null, { status: 503 });
        if (u.pathname === "/history/" + promptId) return Response.json({ [promptId]: {
            prompt: [1, promptId, {}, { client_id: childId }], status: { status_str: "success", completed: true },
            outputs: { "1": { videos: [{ filename: "seg.mp4", type: "output" }] } },
        } });
        if (u.pathname === "/view") return new Response(bytes, { headers: { "content-type": "video/mp4" } });
        throw Error(u.pathname);
    });

    f.restart();
    assert.equal((await f.engine.bridge.reapOrphanTasks()).unreachable, 1);
    assert.equal((await f.engine.bridge.reapOrphanTasks()).scanned, 0, "a retry is already scheduled");
    online = true;
    t.mock.timers.tick(5000);
    t.mock.timers.reset();
    const done = await terminal(f.engine, id);
    assert.equal(done.status, "succeeded", done.error);
    assert.equal(done.media.length, 3);
    assert.deepEqual(paths, ["/queue", "/queue", "/history/" + promptId, "/view"]);
});

for (const change of ["cancel", "replace", "close"] as const) test(`deferred recovery discards a late response after ${change}`, async t => {
    const f = fixture(t), id = "race-" + change, childId = id + "-seg2";
    const endpoint = "http://original.invalid", promptId = "stale-accepted";
    parent(f.engine, id);
    segment(f.engine, id, 1, Buffer.from("archive"));
    segment(f.engine, id, 2);
    f.engine.tasks.addEvent(childId, "submitted", { promptId, comfyUrl: endpoint });
    let attempts = 0;
    let finish!: (r: Response) => void;
    const wait = new Promise<Response>(resolve => { finish = resolve; });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(globalThis, "fetch", async (input: string) => {
        attempts++;
        assert.equal(new URL(input).pathname, "/queue");
        return attempts === 1 ? new Response(null, { status: 503 }) : wait;
    });
    f.restart();
    assert.equal((await f.engine.bridge.reapOrphanTasks()).unreachable, 1);
    t.mock.timers.tick(5000);
    assert.equal(attempts, 2);
    if (change === "cancel") f.engine.cancelTask(id);
    if (change === "replace") f.engine.tasks.addEvent(childId, "submitted", { promptId: "latest-prompt", comfyUrl: endpoint });
    if (change === "close") f.engine.bridge.closeRecovery();
    finish(Response.json({ queue_running: [[1, promptId, {}, { client_id: childId }]], queue_pending: [] }));
    await delay(10);
    assert.equal(f.engine.bridge.owns(childId), false);
    assert.equal(attempts, 2);
    assert.equal(f.engine.tasks.get(childId)?.status, change === "cancel" ? "cancelled" : "queued");
});

test("absence from the recent history list does not settle an accepted long-video child", async t => {
    const f = fixture(t), id = "limited-history", childId = id + "-seg2";
    parent(f.engine, id);
    segment(f.engine, id, 1, Buffer.from("archive"));
    segment(f.engine, id, 2);
    f.engine.tasks.addEvent(childId, "submitted", { promptId: "old-submission", comfyUrl: "http://original.invalid" });
    let providerHasExactHistory = false;
    const paths: string[] = [];
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
        assert.equal(init?.method ?? "GET", "GET");
        const u = new URL(input); paths.push(u.pathname);
        if (u.pathname === "/queue") return Response.json({ queue_running: [], queue_pending: [] });
        if (u.pathname === "/history") return Response.json({});
        return providerHasExactHistory ? Response.json({}) : new Response(null, { status: 404 });
    });
    f.restart();
    assert.equal((await f.engine.bridge.reapOrphanTasks()).unreachable, 1);
    assert.equal(f.engine.tasks.get(id)?.status, "running");
    assert.equal(f.engine.tasks.get(childId)?.status, "queued");
    providerHasExactHistory = true;
    t.mock.timers.tick(5000);
    t.mock.timers.reset();
    const done = await terminal(f.engine, id);
    assert.equal(done.status, "failed");
    assert.equal(done.longVideoRecovery?.state, "needs_review");
    assert.match(f.engine.tasks.get(childId)?.error ?? "", /请先确认原实例和产物/);
    assert.deepEqual(paths, ["/queue", "/history/old-submission", "/history", "/queue", "/history/old-submission"]);
});
