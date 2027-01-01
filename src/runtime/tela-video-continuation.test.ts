import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { applyTelaVideoContinuation, parseTelaVideoContinuation, TelaVideoContinuationError } from "./tela-video-continuation.js";
import { telaRequestParameters } from "./tela-request-parameters.js";

const source = Buffer.from("fixture mp4 bytes");
const data = `data:video/mp4;base64,${source.toString("base64")}`;
const sha256 = createHash("sha256").update(source).digest("hex");

test("Tela continuation preserves the exact source fingerprint and emits native tail extend with a clean output length", () => {
    const continuation = parseTelaVideoContinuation({ mode: "video", save_latent: false, source_video: data,
        source_sha256: sha256, source_frames: 39, source_task_id: "previous-task_1" });
    const request = applyTelaVideoContinuation({ prompt: "next shot", seconds: 5, audio: "generate", options: ["lora=style.safetensors:0.7"] }, continuation);
    assert.equal(request.frames, 158, "39 locked prefix + requested 120 frames snaps to the nearest supported H3 grid");
    assert.equal(request.seconds, undefined);
    assert.deepEqual(request.options, [`lora=style.safetensors:0.7`, `extend=${data}:39:tail`]);
    assert.deepEqual(request.__canvasVideoContinuation, {
        mode: "video", requestedMode: "video", sourceSha256: sha256, sourceTaskId: "previous-task_1", prefixFrames: 39,
        prefixSeconds: 39 / 24, requestedFrames: 120, outputFrames: 158, generatedFrames: 119, audio: "generate",
    });
    const logged = telaRequestParameters(request);
    assert.equal(JSON.stringify(logged).includes(source.toString("base64")), false, "task snapshots must not persist the source data URL");
});

test("Tela continuation can explicitly omit audio and refuses changed identity, latent mode, or duplicate extend", () => {
    const valid = { mode: "video", save_latent: false, source_video: data, source_sha256: sha256, source_frames: 39 };
    assert.throws(() => parseTelaVideoContinuation({ ...valid, source_sha256: "0".repeat(64) }), TelaVideoContinuationError);
    assert.throws(() => parseTelaVideoContinuation({ ...valid, mode: "latent", save_latent: true }), TelaVideoContinuationError);
    const parsed = parseTelaVideoContinuation(valid);
    const noAudio = applyTelaVideoContinuation({ prompt: "next", seconds: 5, audio: "none" }, parsed);
    assert.equal((noAudio.options as string[])[0], `extend=${data}:39:tail:no-audio`);
    assert.equal(noAudio.audio, "none");
    assert.throws(() => applyTelaVideoContinuation({ seconds: 5, audio: "forced" }, parsed), TelaVideoContinuationError);
    assert.throws(() => applyTelaVideoContinuation({ seconds: 5, options: ["extend=other.mp4:39"] }, parsed), TelaVideoContinuationError);
    assert.throws(() => applyTelaVideoContinuation({ seconds: 0.2 }, parsed), TelaVideoContinuationError, "there must be an open generated span after the locked prefix");
});
