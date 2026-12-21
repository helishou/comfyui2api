import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../api";
import { localEngineAccessIssue } from "./local-engine-access";

test("launch cards distinguish service opt-in, missing/rejected browser auth and transport errors", () => {
    const denied = new ApiError("denied", 403, "local_engine_server_token_missing");
    for (const hasToken of [true, false]) assert.equal(localEngineAccessIssue(denied, hasToken), "server-token");
    assert.equal(localEngineAccessIssue(new ApiError("unauthorized", 401), false), "browser-token");
    assert.equal(localEngineAccessIssue(new ApiError("unauthorized", 401), true), "wrong-token");
    assert.equal(localEngineAccessIssue(new ApiError("请先为 comfyui2api 配置控制台令牌，再使用启动入口", 403), true), "server-token");
    assert.equal(localEngineAccessIssue(new ApiError("proxy denied", 403), true), "unavailable");
    assert.equal(localEngineAccessIssue(new Error("network"), true), "unavailable");
});
