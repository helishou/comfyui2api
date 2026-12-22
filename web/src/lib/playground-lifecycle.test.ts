import assert from "node:assert/strict";
import test from "node:test";
import { createPlaygroundLifecycle, waitForPoll } from "./playground-lifecycle.js";

test("rapid submissions share an exclusion lock until the old request settles", () => {
    const life = createPlaygroundLifecycle();
    const first = life.begin()!;
    assert.ok(first);
    assert.equal(life.begin(), undefined);
    life.stop();
    assert.equal(first.signal.aborted, true);
    assert.equal(life.begin(), undefined);
    assert.equal(life.finish(first), true);
    const second = life.begin()!;
    assert.equal(life.finish(first), false);
    assert.equal(life.begin(), undefined);
    assert.equal(second.signal.aborted, false);
    assert.equal(life.finish(second), true);
});

test("stopping a pending poll prevents its next request", async () => {
    const owner = new AbortController();
    let reads = 0;
    const next = waitForPoll(60_000, owner.signal).then(() => { reads++; });
    owner.abort();
    await assert.rejects(next, { name: "AbortError" });
    await assert.rejects(waitForPoll(0, owner.signal), { name: "AbortError" });
    assert.equal(reads, 0);
    await waitForPoll(1, new AbortController().signal);
});
