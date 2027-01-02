#!/usr/bin/env node
import { createEngine } from "../server/engine.js";
import { createEngineServer } from "../server/http.js";
import { scheduleRetention } from "../storage/retention.js";

const USAGE = `Media2API · 媒体生成网关（兼容 comfyui2api 命令）

用法：
  comfyui2api serve [选项]

选项：
  --port <n>            监听端口（默认 8189，环境变量 COMFYUI2API_PORT）
  --host <addr>         监听地址（默认 127.0.0.1，环境变量 COMFYUI2API_HOST）
  --comfy <url>         ComfyUI 地址（默认取设置或 http://127.0.0.1:8188）
  --data-dir <path>     数据目录（默认 ~/.comfyui2api，环境变量 COMFYUI2API_DATA_DIR）
  --media-dir <path>    媒体目录（默认 <data-dir>/runtime-media）
  --token <value>       Bearer 鉴权令牌（环境变量 COMFYUI2API_TOKEN）
  COMFYUI2API_LAUNCH_ON_DEMAND=0   关闭真实生成请求按需启动本机引擎（默认开启：ComfyUI 未启动时先拉起并写入任务日志）
  COMFYUI2API_TELA_URL   Tela 服务地址（配置启动路径时默认 http://127.0.0.1:8765）
  COMFYUI2API_TELA_MAGI_URL   MAGI-2 Tela 服务地址（独立端点；设置后启用 tela-magi2 与 tela-magi2-preset-*）
  COMFYUI2API_TELA_MAGI_AUTOSTART=0   关闭本机 MAGI-2 端点按需拉起（默认开启：调用 magi2 时若 127.0.0.1 服务不在线自动启动 tela-next.exe）
  COMFYUI2API_TELA_VRAM_BUDGET / COMFYUI2API_TELA_RAM_BUDGET   H3 与 MAGI 共用的显存/内存预算（默认 auto / auto）
  COMFYUI2API_TELA_MAGI_EXE / _ROOT / _MODELS / _WORK / _LOG   自定义 MAGI tela.exe 路径和模型目录（默认 D:\\TelaMAGI2）
  --sync-timeout <sec>  同步接口等待上限（默认 600）`;

function flag(name: string) {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

function main() {
    const command = process.argv[2] ?? "serve";
    if (command === "--help" || command === "-h" || command === "help") { console.log(USAGE); return; }
    if (command !== "serve") { console.error(`未知命令：${command}\n\n${USAGE}`); process.exitCode = 1; return; }

    const port = Number(flag("port") ?? (process.env.COMFYUI2API_PORT ?? process.env.MEDIA_ENGINE_PORT) ?? 8189);
    const host = flag("host") ?? (process.env.COMFYUI2API_HOST ?? process.env.MEDIA_ENGINE_HOST) ?? "127.0.0.1";
    const token = flag("token") ?? (process.env.COMFYUI2API_TOKEN ?? process.env.MEDIA_ENGINE_TOKEN) ?? "";
    const dataDir = flag("data-dir") ?? (process.env.COMFYUI2API_DATA_DIR ?? process.env.MEDIA_ENGINE_DATA_DIR);
    const mediaDir = flag("media-dir") ?? process.env.COMFYUI2API_MEDIA_DIR;
    const comfyUrl = flag("comfy") ?? (process.env.COMFYUI2API_COMFY_URL ?? process.env.MEDIA_ENGINE_COMFY_URL);
    const syncTimeoutMs = Number(flag("sync-timeout") ?? 600) * 1000;

    // 执行器遇到 /media/<storageKey> 会回来拉，所以要把自己的回环地址告诉它
    const loopback = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const telaUrl = process.env.COMFYUI2API_TELA_URL?.trim()
        || (process.env.COMFYUI2API_LAUNCH_TELA_EXE?.trim() ? "http://127.0.0.1:8765" : undefined);
    const tela = telaUrl ? { url: telaUrl, model: process.env.COMFYUI2API_TELA_MODEL?.trim(), key: process.env.COMFYUI2API_TELA_API_KEY } : undefined;
    const telaMagiUrl = process.env.COMFYUI2API_TELA_MAGI_URL?.trim();
    const telaMagi = telaMagiUrl ? { url: telaMagiUrl, model: process.env.COMFYUI2API_TELA_MAGI_MODEL?.trim(), key: process.env.COMFYUI2API_TELA_MAGI_API_KEY?.trim() || undefined, autostart: true } : undefined;
    const engine = createEngine({ dirs: { dataDir, mediaDir }, comfyUrl, mediaBaseUrl: `http://${loopback}:${port}`, tela, telaMagi });
    const localOnly = host === "127.0.0.1" || host === "::1" || host === "localhost";
    const server = createEngineServer(engine, { token: token || undefined, syncTimeoutMs, allowLocalEngineControl: localOnly });
    server.listen(port, host, () => {
        console.log(`Media2API 已启动：http://${host}:${port}`);
        console.log(`  数据目录 ${engine.dirs.dataDir}`);
        console.log(`  媒体目录 ${engine.dirs.mediaDir}`);
        console.log(`  ComfyUI  ${engine.bridge.getUrl()}`);
        console.log(token ? "  本机引擎启动：服务端令牌已配置；在「实例」检查各引擎启动条件。"
            : localOnly ? "  本机引擎启动：回环直连免令牌；在「实例」检查各引擎启动条件。"
            : "  ⚠ 本机引擎启动已锁定：非本机监听必须配置服务端令牌。");
        // 进程重启后遗留的 running/queued 任务没有活跃执行循环跟踪：启动后异步核对一次，
        // 能按 clientId 接回的接回，ComfyUI 在线但已消失的收敛成 failed 供用户重跑。
        // 保留期：默认 0 = 不清理，只有用户设了天数才会删；启动跑一次，之后每 6 小时一次。
        scheduleRetention(engine);
        engine.tela?.recover();
        engine.telaMagi?.recover();
        try { engine.runningHub.recover(); }
        catch (error) { console.warn("[startup] RunningHub 任务恢复失败：", error instanceof Error ? error.message : String(error)); }
        void engine.bridge.reapOrphanTasks(true)
            .then((r) => { if (r.scanned) console.log(`[startup] 孤儿任务回收：扫描 ${r.scanned}，接回 ${r.resumed}，判失败 ${r.failed}，ComfyUI 不可达 ${r.unreachable}`); })
            .catch((error) => console.warn("[startup] 孤儿任务回收失败：", error instanceof Error ? error.message : String(error)));
    });

    const shutdown = () => {
        engine.bridge.closeRecovery();
        server.close(() => { engine.close(); process.exit(0); });
        setTimeout(() => process.exit(0), 3000).unref?.();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}

main();
