import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { createEngine } from "../server/engine.js";

// This is the real WebSocket listener, SQLite event store and live update bus.
// The mock peer never contacts a provider or submits a generation.
test("RunningHub keeps 1000 sampling updates live without journaling every node or hiding errors and outputs", { timeout: 12_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-journal-"));
    const gateway = createEngine({ dirs: { dataDir: dir, mediaDir: path.join(dir, "media") } });
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const stop = new AbortController();
    t.after(async () => {
        stop.abort(); for (const socket of server.clients) socket.terminate();
        await new Promise<void>(resolve => server.close(() => resolve()));
        gateway.close(); fs.rmSync(dir, { recursive: true, force: true });
    });
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const connected = once(server, "connection");
    const id = "test-sampling";
    gateway.tasks.create(id, "workflow", {}, {});
    gateway.tasks.update(id, { status: "running" });
    const seen: number[] = [];
    gateway.bus.subscribe(e => { if (e.entityId === id && e.type === "task.updated") seen.push(Number(e.payload?.progress)); });
    gateway.runningHub["listen"](id, "ws://127.0.0.1:" + address.port, stop.signal, { config: gateway.runningHub.getConfig(), outputNodes: ["unused"] });
    const [peer] = await connected;
    const emit = (type: string, data: object) => peer.send(JSON.stringify({ type, data }));
    for (let i = 1; i <= 1000; i++) {
        emit("executing", { node: "node-" + i });
        emit("progress", { node: "node-" + i, value: i, max: 1000 });
        emit("executed", { node: "node-" + i, output: {} });
    }
    emit("execution_error", { node_id: "node-1000", exception_type: "TestFailure", exception_message: "demo" });
    emit("executed", { node: "output-1", output: { images: [{ filename: "test.png", type: "output" }] } });
    for (let i = 0; i < 500 && !gateway.tasks.events(id).some(e => e.type === "ws_executed_received"); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const events = gateway.tasks.events(id);
    assert.equal(events.filter(e => e.type === "sampling_started").length, 1);
    assert.equal(events.filter(e => e.type === "ws_message_received").length, 0);
    const failures = events.filter(e => e.type === "ws_execution_error");
    assert.equal(failures.length, 1); assert.equal(failures[0].payload.node, "node-1000");
    assert.equal(failures[0].payload.step, 1000); assert.equal(failures[0].payload.total, 1000);
    assert.equal(events.filter(e => e.type === "ws_executed_received").length, 1);
    assert.ok(events.length < 10); assert.equal(seen.length, 1000);
    assert.ok(seen.includes(0.5)); assert.equal(gateway.tasks.get(id)?.progress, 0.95);
});
