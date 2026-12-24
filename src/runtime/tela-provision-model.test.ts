import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEngine } from "../server/engine.js";
import { TelaH3 } from "./tela-h3.js";

type ManagedHooks = Parameters<TelaH3["bindManaged"]>[0];

test("Tela provision row keeps model/executor when handoff capture throws and binds once process is available", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "tela-provision-model-"));
    const engine = createEngine({ dirs: { dataDir: root } });
    const tela = new TelaH3({ url: "http://127.0.0.1:8765/v1", model: "minimax_h3.safetensors" } as never, engine.tasks, engine.media, () => {});
    let captureThrows = true;
    tela.bindManaged({
        capture: () => {
            if (captureThrows) throw new Error("local_engine_stopping");
            return "instance-2";
        },
        identity: () => "same",
        stop: async () => "cancelled",
    } as unknown as ManagedHooks);

    try {
        const sink = tela.provisionSink({ prompt: "clip prompt", size: "864x480" }, "全能视频模型V");
        sink.notify("engine_handoff_wait", { reason: "engine_stopping" });

        assert.ok(sink.task);
        assert.equal(sink.task?.model, "全能视频模型V", "交接等待抛错也必须立即写入模型名");
        assert.equal(sink.task?.executor, "tela");

        captureThrows = false;
        sink.notify("engine_autostart", { driver: "tela" });

        const bound = engine.tasks.events(sink.task!.id).filter(event => event.type === "local_engine.bound");
        assert.equal(bound.length, 1, "首次 capture 失败后，下一次 notify 应补绑实例且只绑一次");
        assert.equal((bound[0].payload as { instanceId?: string }).instanceId, "instance-2");

        const failedSink = tela.provisionSink({ prompt: "p2", size: "864x480" }, "全能视频模型V");
        failedSink.notify("engine_handoff_wait", {});
        failedSink.fail(new Error("引擎已退出"));
        assert.equal(failedSink.task?.model, "全能视频模型V");
        assert.equal(engine.tasks.get(failedSink.task!.id)?.status, "failed");
    } finally {
        engine.close();
        await fs.rm(root, { recursive: true, force: true });
    }
});
