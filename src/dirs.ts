import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 引擎数据目录：宿主显式注入；独立服务走 COMFYUI2API_* 环境变量或默认目录。 */
export type EngineDirs = {
    dataDir: string;
    mediaDir: string;
    /** 工作流目录：默认用仓库自带的 workflows/（可版本化维护），否则回落数据目录。 */
    workflowsDir?: string;
    /** ffmpeg / ffprobe 所在目录；空串表示走 PATH。 */
    mediaToolsDir: string;
};

/**
 * 目录解析优先级：宿主注入 > COMFYUI2API_* > 画布既有 INFINITE_CANVAS_* > 引擎默认目录。
 * 兼容 INFINITE_CANVAS_* 是为了让同一份环境约定对测试、维护脚本和探针继续成立——它们只设这一组
 * 变量，不会先加载 backend config 去打 setEngineDirs。
 */
/** 新旧两套环境变量并存：改名后旧脚本里的 MEDIA_ENGINE_* 仍然生效。 */
function envAny(...names: string[]): string | undefined {
    for (const name of names) {
        const value = process.env[name];
        if (value) return value;
    }
    return undefined;
}

/**
 * 数据目录默认值：优先 ~/.comfyui2api；只有新目录不存在、旧目录还在时才回落到
 * ~/.media-engine，避免改名把已有模型/任务库当成空库。
 */
function defaultDataDir(): string {
    const home = os.homedir();
    const current = path.join(home, ".comfyui2api");
    const legacy = path.join(home, ".media-engine");
    if (fs.existsSync(current)) return current;
    if (fs.existsSync(legacy)) return legacy;
    return current;
}

/**
 * 工作流目录默认值：
 *   1. COMFYUI2API_WORKFLOWS_DIR（显式指定）
 *   2. 仓库自带的 workflows/（与代码同仓，工作流随引擎仓库版本化维护）
 *   3. <dataDir>/workflows（旧行为，安装包没有仓库目录时用）
 */
function defaultWorkflowsDir(dataDir: string): string {
    const fromEnv = envAny("COMFYUI2API_WORKFLOWS_DIR", "MEDIA_ENGINE_WORKFLOWS_DIR");
    if (fromEnv) return path.resolve(fromEnv);
    // 只有引擎服务进程（或显式 opt-in）才把仓库 workflows/ 当主目录：
    // 测试与嵌入式宿主随手指一个 dataDir 时，写到仓库里会污染版本库。
    const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "workflows");
    const servedByCli = process.argv.some((arg) => /(^|[\/])serve(?:\.js|\.mjs|\.ts)?$/.test(arg));
    const optedIn = process.env.COMFYUI2API_REPO_WORKFLOWS === "1";
    if ((servedByCli || optedIn) && fs.existsSync(repoDir)) return repoDir;
    return path.join(dataDir, "workflows");
}

export function resolveEngineDirs(override?: Partial<EngineDirs>): EngineDirs {
    const env = process.env;
    const dataDir = path.resolve(
        override?.dataDir
        ?? envAny("COMFYUI2API_DATA_DIR", "MEDIA_ENGINE_DATA_DIR")
        ?? env.INFINITE_CANVAS_DATA_DIR
        ?? defaultDataDir(),
    );
    const mediaDir = path.resolve(
        override?.mediaDir
        ?? envAny("COMFYUI2API_MEDIA_DIR", "MEDIA_ENGINE_MEDIA_DIR")
        ?? env.INFINITE_CANVAS_MEDIA_DIR
        ?? path.join(dataDir, "runtime-media"),
    );
    const mediaToolsDir = override?.mediaToolsDir ?? envAny("COMFYUI2API_MEDIA_TOOLS_DIR", "MEDIA_ENGINE_MEDIA_TOOLS_DIR") ?? "";
    // 宿主显式注入了 dataDir（测试/多实例）时，工作流跟着它走；
    // 只有完全默认启动才优先用仓库自带的 workflows/。
    const workflowsDir = path.resolve(
        override?.workflowsDir
        ?? envAny("COMFYUI2API_WORKFLOWS_DIR", "MEDIA_ENGINE_WORKFLOWS_DIR")
        ?? (override?.dataDir ? path.join(dataDir, "workflows") : defaultWorkflowsDir(dataDir)),
    );
    return { dataDir, mediaDir, mediaToolsDir, workflowsDir };
}

let current: EngineDirs | null = null;

/** 宿主启动时注入自己的目录（画布 Backend 传 DATA_DIR / MEDIA_DIR / MEDIA_TOOLS_DIR）。 */
export function setEngineDirs(dirs: EngineDirs): void {
    current = dirs;
}

/** 首次使用时解析（环境变量在 import 之后设置也生效）；宿主注入过的目录始终优先。 */
export function engineDirs(): EngineDirs {
    current ??= resolveEngineDirs();
    return current;
}