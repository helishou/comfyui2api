import assert from "node:assert/strict";
import test from "node:test";

import { formatDuration, formatElapsed } from "./format-duration";

test("运行中耗时从 0.0 s 起算，结束后沿用统一耗时口径", () => {
    assert.equal(formatElapsed(0), "0.0 s");
    assert.equal(formatElapsed(420), "0.4 s");
    assert.equal(formatElapsed(1500), "1.5 s");
    assert.equal(formatElapsed(65_000), "1 分 5 秒");
    assert.equal(formatElapsed(Number.NaN), "0.0 s");
    assert.equal(formatElapsed(-500), "0.0 s");
    assert.equal(formatDuration(0), "—");
    assert.equal(formatDuration(1500), "1.5 s");
});
