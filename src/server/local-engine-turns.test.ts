import assert from "node:assert/strict";
import test from "node:test";
import { EngineTurns } from "./local-engine-turns.js";

test("release is idempotent and a cancelled granted waiter cannot strand or overlap the lane", async () => {
    const lane = new EngineTurns();
    const first = await lane.take(new AbortController().signal);
    const abort = new AbortController();
    const second = lane.take(abort.signal);
    const observed: string[] = [];
    const third = lane.take(new AbortController().signal).then(release => {
        observed.push("third");
        return release;
    });
    const fourth = lane.take(new AbortController().signal).then(release => {
        observed.push("fourth");
        return release;
    });
    first();
    // The granted waiter hasn't had a microtask to resume.
    abort.abort(new Error("cancelled after grant"));
    first();
    await assert.rejects(second, /cancelled after grant/);
    const release = await third;
    assert.deepEqual(observed, ["third"]);
    release();
    release();
    const last = await fourth;
    assert.deepEqual(observed, ["third", "fourth"]);
    last();
    assert.equal(lane.busy, false);
});
