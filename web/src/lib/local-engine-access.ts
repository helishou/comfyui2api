import { ApiError } from "../api";

export type AccessIssue = "server-token" | "browser-token" | "wrong-token" | "unavailable";
export function localEngineAccessIssue(error: unknown, sentToken: boolean): AccessIssue {
    if (!(error instanceof ApiError)) return "unavailable";
    if (error.status === 403 && (error.code === "local_engine_server_token_missing" ||
        error.message === "请先为 comfyui2api 配置控制台令牌，再使用启动入口")) return "server-token"; // Also supports older gateway builds.
    if (error.status === 401) return sentToken ? "wrong-token" : "browser-token";
    return "unavailable";
}
