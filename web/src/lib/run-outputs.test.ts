import assert from "node:assert/strict";
import test from "node:test";
import { outputsForLog } from "./run-history";
import { runOutputKind } from "./run-output-kind";

const origin = "https://engine.example";
const clip = { storageKey: "output:片/段", url: "/media/output%3A%E7%89%87%2F%E6%AE%B5", name: "片段.webm" };
const sound = { url: "/media/output%3Asound", storageKey: "output:sound", name: "mix.wav" };
const remote = { url: "https://cdn.example/archive/mix.wav?sig=A" };
const other = { url: "/history/mix.wav" };
const all = [clip, remote, sound, other];

test("legacy single object, snake_case keys and local archive links resolve to canonical output objects", () => {
    assert.deepEqual(outputsForLog({ storage_key: "output:片/段" }, all), [clip]);
    assert.deepEqual(outputsForLog({ url: origin + "/media/output:sound?variant=archive#ignored" }, all, origin), [sound]);
    assert.deepEqual(outputsForLog([{url: "/media/output:片%2F段?old=1"}, {url: "/history/mix.wav"}], all), [clip, other]);
});

test("attribution follows snapshot order and deduplicates aliases, without filling unmatched records from the run", () => {
    assert.deepEqual(outputsForLog([null, {url: remote.url}, {storageKey: sound.storageKey}, {url: sound.url}, 42], all), [remote, sound]);
    for (const raw of [null, 17, "mix.wav", {}, [], {storageKey: "gone", url: sound.url}, {name: "mix.wav"}]) {
        assert.deepEqual(outputsForLog(raw, all), []);
    }
    assert.deepEqual(outputsForLog({storageKey: clip.storageKey, url: sound.url}, all), [clip]);
});

test("URL aliases do not cross origins, reuse filenames, or strip signed parameters from external media", () => {
    for (const url of ["https://other.example" + sound.url, "//engine.example" + sound.url, "https://user@engine.example" + sound.url,
        remote.url.replace("=A", "=B"), "https://cdn.example/mix.wav", "/media/%ZZ", "mix.wav"]) {
        assert.deepEqual(outputsForLog({url}, all, origin), []);
    }
});

test("MIME wins; extension inference uses a real suffix and never guesses from query, path segment or unsupported MIME", () => {
    assert.equal(runOutputKind({...sound, mimeType: " VIDEO/MP4 ; codecs=avc1"}), "video");
    assert.equal(runOutputKind({...clip, mimeType: "application/octet-stream"}), "video");
    assert.equal(runOutputKind({url: "https://cdn.example/A%2EWeBp?file=x.wav"}), "image");
    assert.equal(runOutputKind({url: "/archive/file", storageKey: "sample.flac"}), "audio");
    assert.equal(runOutputKind({url: "/image/video/sample.jpg", mimeType: "text/html"}), "file");
    assert.equal(runOutputKind({url: "/archive/video/file?name=x.mp4"}), "file");
});
