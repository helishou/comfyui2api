import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { engineDirs } from "../dirs.js";
import type { EnginePersistence } from "../contracts.js";
import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import { readFieldOptions } from "./field-options.js";
import { mergeInheritedFields } from "./workflow-field-inherit.js";
import { convertComfyWorkflowToApi } from "./comfyui-workflow-conversion.js";
import { parseWorkflowDurationTarget } from "./duration.js";
import type { ComfyUiBackend } from "../comfyui/bridge.js";

const CUSTOM_SUBDIR = "custom";
// 放宽：允许空格、全角符号、生僻字等任意可见字符；仅禁控制字符和路径非法字符（防穿越另由 workflowFilePath 兜底）
const NAME_RE = /^[^\x00-\x1f\\/:*?"<>|]+\.json$/;
const MEDIA_INPUT_KEYS = ["image", "video", "audio", "mask", "filename", "file"];
const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?|mp4|webm|mov|m4v|avi|mkv|mp3|wav|m4a|aac|ogg|flac)(?:\?|$)/i;
/** 下拉里的“不用音色档案”哨兵：选中它就走无参考生成，音色由 seed 决定。 */
export const NO_SESSION_VOICE = "(不用音色档案·纯文本自抽音色)";

/** ComfyUI 里实际存在的 Drama3 音色档案；由 index.ts 定期从 object_info 刷新。 */
let drama3VoiceOptions: string[] = [];

/** 让画布的音色下拉跟随真实档案：新造一个 session 就自动出现在下拉里，不用改代码。 */
export function setDrama3VoiceOptions(names: string[]): void {
    drama3VoiceOptions = names.filter((n) => typeof n === "string" && n.trim().endsWith(".safetensors")).sort();
}

function normalizeConfigFieldOptions(config: WorkflowConfig): WorkflowConfig {
    return {
        ...config,
        fields: config.fields.map((field) => field?.options === undefined
            ? field
            : { ...field, options: readFieldOptions(field.options) as WorkflowField["options"] }),
    };
}

function withLiveVoiceOptions(config: WorkflowConfig | null, name: string): WorkflowConfig | null {
    if (!config || name !== "Drama3-TTS.json" || !drama3VoiceOptions.length) return config;
    const fields = config.fields.map((field) => {
        if (field.id !== "voice") return field;
        const fallback = drama3VoiceOptions.includes(String(field.default)) ? String(field.default) : drama3VoiceOptions[0];
        return { ...field, options: [NO_SESSION_VOICE, ...drama3VoiceOptions], default: fallback };
    });
    return { ...config, fields };
}

/** 解析持久化的输出节点选择。坏数据退化成空数组（= 不过滤，保留全部输出），不会误删产物。 */
function parseOutputNodes(raw: string): string[] {
    try {
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch { return []; }
}

/** 解析持久化的时长输入目标。空串 / 坏数据一律视为未配置，绝不阻断生成。 */
function parseStoredDurationTarget(raw: string) {
    if (!raw) return null;
    try { return parseWorkflowDurationTarget(JSON.parse(raw)); } catch { return null; }
}
export type WorkflowListItem = {
    name: string;
    title: string;
    fieldCount: number;
    addedAt: number;
};

export type WorkflowDetail = {
    name: string;
    workflow: Record<string, unknown>;
    config: WorkflowConfig;
    source?: WorkflowSourceLink;
};

export type WorkflowSourceLink = {
    instance: string;
    relativePath: string;
    syncedSha256: string;
    syncedAt: string;
    syncState?: "current" | "changed" | "missing" | "unavailable";
    /** 忽略同步：批量对比时跳过该流（用户主动选择永远不对比） */
    ignoreSync?: boolean;
};

export type WorkflowPackage = {
    format: "infinite-canvas-workflow";
    version: 1;
    name: string;
    workflow: Record<string, unknown>;
    config: WorkflowConfig;
};

/** 配置里的 JSON 列可能被手改成坏数据：读不回来就当没配，不要让整条配置炸掉。 */
function safeJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function workflowDir(): string {
    const dirs = engineDirs();
    return dirs.workflowsDir ?? path.join(dirs.dataDir, "workflows");
}

/** 配置旁挂文件：和工作流 JSON 放在一起，随仓库版本化（DB 仍是运行时主存储）。 */
function configSidecarPath(name: string): string {
    return `${workflowFilePath(name)}.config.json`;
}

function workflowFilePath(name: string): string {
    // 允许 "custom/filename.json" 格式，但 basename 必须匹配 NAME_RE
    const parts = name.split('/');
    const basename = parts[parts.length - 1];
    if (!NAME_RE.test(basename)) {
        throw new Error('工作流名称不合法：不能含路径符 / \\ : * ? " < > | 或控制字符');
    }
    const fullPath = path.resolve(workflowDir(), ...parts);
    const rootPath = path.resolve(workflowDir());
    const rel = path.relative(rootPath, fullPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error("工作流名称不合法：路径穿越");
    }
    return fullPath;
}

/** 节点图编辑器的布局旁挂文件：坐标不属于 workflow 执行数据，单独存，不改 workflow 本体。 */
function layoutSidecarPath(name: string): string {
    return `${workflowFilePath(name)}.layout.json`;
}

// A layout is persisted as <workflow>.json.layout.json. Preserve real workflows
// even if the user happened to pick that suffix; only coordinate maps are sidecars.
async function isLibraryWorkflowFile(dir: string, filename: string): Promise<boolean> {
    if (!filename.endsWith(".json") || filename.endsWith(".config.json")) return false;
    if (!filename.endsWith(".json.layout.json")) return true;
    try {
        const layout: unknown = JSON.parse(await fs.readFile(path.join(dir, filename), "utf8"));
        return !(layout !== null && typeof layout === "object" && !Array.isArray(layout)
            && Object.values(layout).every(row => row && typeof row === "object" && !("class_type" in row)
                && ["x", "y", "w", "h"].every(key => Number.isFinite(row[key]))));
    } catch {
        return true; // An unreadable workflow must remain visible for diagnosis.
    }
}

function workflowSourcePath(name: string) {
    return `${workflowFilePath(name)}.source`;
}

function validateImportWorkflow(workflow: Record<string, unknown>): void {
    if (typeof workflow !== "object" || workflow === null || Object.keys(workflow).length === 0) {
        throw new Error("工作流 JSON 为空");
    }
    // UI source (including virtual nodes, widgets and layout) is authoritative.
    // Compilation here is validation only; the derived prompt is never stored.
    if (Array.isArray(workflow.nodes)) convertComfyWorkflowToApi(workflow);
    else {
        const sample = Object.values(workflow)[0];
        if (typeof sample !== "object" || sample === null || !("class_type" in sample)) {
            throw new Error("不是有效的 ComfyUI API 工作流 JSON（需包含 class_type）");
        }
    }
}

function normalizeLocalSource({ instance, relativePath }: Pick<WorkflowSourceLink, "instance" | "relativePath">) {
    return {
        instance: instance.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, ""),
        relativePath: path.posix.normalize(relativePath.replace(/\\/g, "/").replace(/^\/+/, "")),
    };
}

function localSourceIdentity(source: Pick<WorkflowSourceLink, "instance" | "relativePath">): string {
    const { instance, relativePath } = normalizeLocalSource(source);
    return JSON.stringify([instance.toLowerCase(), relativePath]);
}

export class WorkflowStore {
    private localImports: Promise<unknown> = Promise.resolve();

    constructor(private readonly db: EnginePersistence) {}

    async list(): Promise<WorkflowListItem[]> {
        const dir = workflowDir();
        try { await fs.access(dir); } catch { return []; }
        const items: Array<Omit<WorkflowListItem, "addedAt">> = [];
        const seen = new Set<string>();

        // 扫描根目录（内置工作流）
        try {
            const rootFiles = await fs.readdir(dir);
            for (const fn of rootFiles) {
                if (!await isLibraryWorkflowFile(dir, fn)) continue;
                const name = fn;
                const config = this.getConfig(name);
                items.push({
                    name,
                    title: config?.title || fn.replace(".json", ""),
                    fieldCount: config?.fields?.length ?? 0,
                });
                seen.add(fn);
            }
        } catch { /* ignore */ }

        // 扫描 custom 子目录（用户上传）
        const customDir = path.join(dir, CUSTOM_SUBDIR);
        try {
            const files = await fs.readdir(customDir);
            for (const fn of files) {
                if (!await isLibraryWorkflowFile(customDir, fn)) continue;
                if (seen.has(fn)) continue;
                const name = `${CUSTOM_SUBDIR}/${fn}`;
                const config = this.getConfig(name);
                items.push({
                    name,
                    title: config?.title || fn.replace(".json", ""),
                    fieldCount: config?.fields?.length ?? 0,
                });
            }
        } catch { /* custom dir may not exist */ }
        const listed = await Promise.all(items.map(async (item) => {
            try {
                // File creation time represents when it was added; edits/reimports leave it unchanged.
                const { birthtimeMs } = await fs.stat(workflowFilePath(item.name));
                return { ...item, addedAt: birthtimeMs };
            } catch {
                return { ...item, addedAt: 0 };
            }
        }));
        listed.sort((a, b) => a.title.localeCompare(b.title));
        return listed;
    }

    async get(name: string): Promise<WorkflowDetail> {
        const filePath = workflowFilePath(name);
        let workflow: Record<string, unknown>;
        try {
            workflow = JSON.parse(await fs.readFile(filePath, "utf8"));
        } catch {
            throw new Error("Workflow not found");
        }
        const config = this.getConfig(name) ?? {
            title: name.split('/').pop()!.replace(/\.json$/, ""),
            backend: "",
            operation: "",
            description: "",
            fields: [],
        };
        const source = await this.getSourceLink(name);
        return { name, workflow, config, ...(source ? { source } : {}) };
    }

    async getSourceLink(name: string): Promise<WorkflowSourceLink | null> {
        try {
            const value = JSON.parse(await fs.readFile(workflowSourcePath(name), "utf8")) as Partial<WorkflowSourceLink>;
            if (typeof value.instance !== "string" || typeof value.relativePath !== "string" || typeof value.syncedSha256 !== "string" || typeof value.syncedAt !== "string") return null;
            return {
                instance: value.instance, relativePath: value.relativePath, syncedSha256: value.syncedSha256, syncedAt: value.syncedAt,
                ...(value.ignoreSync === true ? { ignoreSync: true } : {}),
            };
        } catch { return null; }
    }

    async saveSourceLink(name: string, source: WorkflowSourceLink): Promise<void> {
        const filePath = workflowFilePath(name);
        try { await fs.access(filePath); } catch { throw new Error("Workflow not found"); }
        if (!source.instance || !source.relativePath || !/^[a-f\d]{64}$/i.test(source.syncedSha256)) throw new Error("ComfyUI 工作流来源信息无效");
        await fs.writeFile(workflowSourcePath(name), JSON.stringify({ ...source, syncState: undefined }, null, 2), "utf8");
    }

    async upload(name: string, workflow: Record<string, unknown>, createOnly = false): Promise<{ name: string }> {
        const cleanName = path.basename(name.trim());
        const finalName = cleanName.endsWith(".json") ? cleanName : `${cleanName}.json`;
        if (!NAME_RE.test(finalName)) {
            throw new Error('工作流名称不合法：不能含路径符 / \\ : * ? " < > | 或控制字符');
        }
        validateImportWorkflow(workflow);
        const storedName = `${CUSTOM_SUBDIR}/${finalName}`;
        const dir = path.join(workflowDir(), CUSTOM_SUBDIR);
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.writeFile(workflowFilePath(storedName), JSON.stringify(workflow, null, 2), { encoding: "utf8", flag: createOnly ? "wx" : "w" });
        return { name: storedName };
    }

    /** 复制一份工作流到 custom/：图、字段配置、节点布局一起带走，标题改为副本名；
     *  ComfyUI 来源链接与 RunningHub 云端档案绑定属于原文件，不跟随副本。 */
    async duplicate(name: string, options: { name?: string; title?: string } = {}): Promise<{ name: string; title: string }> {
        const detail = await this.get(name);
        validateImportWorkflow(detail.workflow);
        const requested = String(options.name ?? "").trim().replace(/\.json$/i, "");
        const stem = (requested || `${path.basename(name).replace(/\.json$/i, "")} 副本`).trim();
        if (!stem || !NAME_RE.test(`${stem}.json`)) {
            throw new Error('工作流名称不合法：不能含路径符 / \\ : * ? " < > | 或控制字符');
        }
        // 根目录与 custom/ 一起查重（同名 custom 会被内置项遮住，列表里看不见）；占用则顺延 (2)(3)…
        const occupied = new Set((await this.list()).map(item => path.posix.basename(item.name).toLowerCase()));
        let saved: { name: string } | undefined;
        for (let slot = 1; ; slot++) {
            const candidate = `${stem}${slot === 1 ? "" : ` (${slot})`}.json`;
            if (occupied.has(candidate.toLowerCase())) continue;
            try {
                saved = await this.upload(candidate, detail.workflow, true);
                break;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
                throw error;
            }
        }
        const title = String(options.title ?? "").trim() || `${detail.config.title || stem} 副本`;
        const { runningHubProfileId: _cloudProfile, ...rest } = detail.config;
        const config: WorkflowConfig = { ...rest, title, ...(rest.runTarget === "cloud" ? { runTarget: "local" } : {}) };
        await this.saveConfig(saved.name, config);
        const layout = await this.getLayout(name);
        if (Object.keys(layout).length) await this.saveLayout(saved.name, layout);
        return { name: saved.name, title };
    }

    async importLocalSource(workflow: Record<string, unknown>, source: WorkflowSourceLink): Promise<{ name: string }> {
        // Batch imports can arrive concurrently. Allocate the name and persist the link together
        // so the next import can find the same source before it chooses a new name.
        const operation = this.localImports.then(async () => {
            const link = { ...source, ...normalizeLocalSource(source) };
            const identity = localSourceIdentity(link);
            const library = await this.list();
            const sameSource = await Promise.all(library.map(async item => ({ item, source: await this.getSourceLink(item.name) })));
            for (const existing of sameSource) {
                if (!existing.source || localSourceIdentity(existing.source) !== identity) continue;
                // Same source keeps the same workflow ID and all field/model bindings.
                validateImportWorkflow(workflow);
                await this.saveWorkflow(existing.item.name, workflow);
                await this.saveSourceLink(existing.item.name, { ...link, ignoreSync: existing.source.ignoreSync });
                return { name: existing.item.name };
            }

            // A different source (or a standalone import) with the same basename is a different asset.
            // Count built-ins too, since they shadow custom entries with the same filename in list().
            const occupied = new Set(library.map(item => path.posix.basename(item.name).toLowerCase()));
            const original = path.posix.basename(link.relativePath).trim();
            const stem = original.replace(/\.json$/i, "");
            for (let slot = 1; ; slot++) {
                const candidate = `${stem}${slot === 1 ? "" : ` (${slot})`}.json`;
                if (occupied.has(candidate.toLowerCase())) continue;
                let saved: { name: string };
                try {
                    saved = await this.upload(candidate, workflow, true);
                } catch (error) {
                    // The exclusive create also protects against a concurrent standalone upload.
                    if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
                    throw error;
                }
                await this.saveSourceLink(saved.name, link);
                return saved;
            }
        });
        this.localImports = operation.catch(() => undefined);
        return operation;
    }

    async exportPackage(name: string): Promise<WorkflowPackage> {
        const detail = await this.get(name);
        return {
            format: "infinite-canvas-workflow",
            version: 1,
            name: detail.name,
            workflow: detail.workflow,
            config: detail.config,
        };
    }

    async importPackage(fallbackName: string, value: unknown): Promise<{ name: string; inheritedFrom?: string }> {
        if (!value || typeof value !== "object") throw new Error("工作流包格式不正确");
        const pkg = value as Partial<WorkflowPackage>;
        if (pkg.format !== "infinite-canvas-workflow") throw new Error("不是无限画布工作流包");
        if (pkg.version !== 1) throw new Error(`不支持的工作流包版本：${String(pkg.version)}`);
        if (!pkg.config || typeof pkg.config !== "object"
            || typeof pkg.config.title !== "string"
            || typeof pkg.config.backend !== "string"
            || typeof pkg.config.operation !== "string"
            || typeof pkg.config.description !== "string"
            || !Array.isArray(pkg.config.fields)) {
            throw new Error("工作流包缺少有效的字段配置");
        }
        const result = await this.upload(typeof pkg.name === "string" && pkg.name.trim() ? pkg.name : fallbackName, pkg.workflow as Record<string, unknown>);
        // 上传到 RunningHub 时只带了节点图，云端档案的字段是平台自动发现的；
        // 再下载回来时要沿用本地那份自定义字段配置，否则用户改过的名称/类型/默认值全丢。
        const inherited = this.inheritFromCloudSibling(pkg.config as WorkflowConfig, result.name);
        await this.saveConfig(result.name, inherited.config);
        return { name: result.name, ...(inherited.inheritedFrom ? { inheritedFrom: inherited.inheritedFrom } : {}) };
    }

    /**
     * 同一个云端档案若已经有本地工作流（用户上传后一直在本地编辑），把它的配置继承到新副本上。
     * 字段以本地为准，云端新发现、本地没有的 `node::input` 追加在后面，避免丢掉云端新增节点。
     */
    private inheritFromCloudSibling(config: WorkflowConfig, selfName: string): { config: WorkflowConfig; inheritedFrom?: string } {
        const profileId = config.runningHubProfileId;
        if (!profileId) return { config };
        const source = this.db.listWorkflowNamesByRunningHubProfile(profileId).find((name) => name !== selfName);
        if (!source) return { config };
        const sibling = this.getConfig(source);
        if (!sibling) return { config };
        return {
            config: {
                ...config,
                fields: mergeInheritedFields(sibling.fields || [], config.fields || []),
                ...(sibling.outputNodes?.length ? { outputNodes: sibling.outputNodes } : {}),
                ...(sibling.mediaInputs ? { mediaInputs: sibling.mediaInputs } : {}),
                ...(sibling.miniCards ? { miniCards: sibling.miniCards } : {}),
            },
            inheritedFrom: source,
        };
    }

    async saveConfig(name: string, config: WorkflowConfig): Promise<{ config: WorkflowConfig }> {
        config = normalizeConfigFieldOptions(config);
        const filePath = workflowFilePath(name);
        try { await fs.access(filePath); } catch { throw new Error("Workflow not found"); }
        this.db.upsertWorkflowConfig(name, {
            title: config.title,
            backend: config.backend,
            operation: config.operation,
            description: config.description,
            fieldsJson: JSON.stringify(config.fields),
            mediaInputsJson: JSON.stringify(config.mediaInputs ?? {}),
            miniCardsJson: JSON.stringify(config.miniCards ?? {}),
            runningHubProfileId: config.runningHubProfileId ?? "",
            runTarget: config.runTarget ?? "local",
            // 没带这个字段就沿用旧值；显式传 [] 要存成 '[]'，与「从未配置」的空串区分开。
            // 数组 = 明确选择；null/非数组 = 清空回「从未配置」（存空串），undefined = 沿用旧值。
            outputNodesJson: config.outputNodes === undefined
                ? undefined
                : Array.isArray(config.outputNodes) ? JSON.stringify(config.outputNodes) : "",
            // 预览桥节点：没带沿用旧值，显式传 '' 表示清空选择。
            previewNodeId: config.previewNodeId === undefined ? undefined : config.previewNodeId,
            // 时长输入节点：没带沿用旧值；显式 null 表示清空（存空串）。
            // LLM 前置解析：undefined = 沿用旧值；null = 显式关闭（存空串）；对象 = 存 JSON
            llmJson: config.llm === undefined
                ? undefined
                : config.llm === null ? "" : JSON.stringify(config.llm),
            durationTargetJson: config.durationTarget === undefined
                ? undefined
                : config.durationTarget ? JSON.stringify(config.durationTarget) : "",
        });
        // 旁挂一份：工作流 JSON 在仓库里，字段映射也跟着它走，才能在新机器上开箱可用。
        await fs.writeFile(configSidecarPath(name), `${JSON.stringify(config, null, 2)}
`, "utf8").catch(() => undefined);
        return { config };
    }

    async saveWorkflow(name: string, workflow: Record<string, unknown>): Promise<{ workflow: Record<string, unknown> }> {
        const filePath = workflowFilePath(name);
        try { await fs.access(filePath); } catch { throw new Error("Workflow not found"); }
        if (!workflow || typeof workflow !== "object" || Object.keys(workflow).length === 0) throw new Error("工作流不能为空");
        if (Array.isArray(workflow.nodes)) convertComfyWorkflowToApi(workflow);
        await fs.writeFile(filePath, JSON.stringify(workflow, null, 2), "utf8");
        return { workflow };
    }

    /** 节点图布局（坐标/尺寸）：存旁挂文件，不写进 workflow 执行图。 */
    async getLayout(name: string): Promise<Record<string, { x: number; y: number; w: number; h: number }>> {
        try {
            const parsed = JSON.parse(await fs.readFile(layoutSidecarPath(name), "utf8")) as Record<string, unknown>;
            const out: Record<string, { x: number; y: number; w: number; h: number }> = {};
            for (const [id, value] of Object.entries(parsed)) {
                const row = value as Record<string, unknown>;
                if (row && ["x", "y", "w", "h"].every((key) => typeof row[key] === "number" && Number.isFinite(row[key]))) {
                    out[id] = { x: row.x as number, y: row.y as number, w: row.w as number, h: row.h as number };
                }
            }
            return out;
        } catch {
            return {};
        }
    }

    async saveLayout(name: string, layout: Record<string, { x: number; y: number; w: number; h: number }>): Promise<{ ok: boolean; count: number }> {
        // 只接受「节点 id → 数值坐标」的扁平对象，防写入任意结构。
        const clean: Record<string, { x: number; y: number; w: number; h: number }> = {};
        for (const [id, value] of Object.entries(layout ?? {})) {
            if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
            const row = value as Record<string, unknown>;
            if (!row || !["x", "y", "w", "h"].every((key) => typeof row[key] === "number" && Number.isFinite(row[key]))) continue;
            clean[id] = { x: row.x as number, y: row.y as number, w: Math.max(80, row.w as number), h: Math.max(36, row.h as number) };
        }
        await fs.writeFile(layoutSidecarPath(name), `${JSON.stringify(clean, null, 2)}\n`, "utf8");
        return { ok: true, count: Object.keys(clean).length };
    }

    getFieldDefinitionsByIds(ids: string[]): Array<WorkflowField & { sourceWorkflow: string }> {
        return this.db.getWorkflowFieldDefinitionsByIds(ids).map(({ workflowName, field }) => ({
            ...field,
            sourceWorkflow: workflowName,
        }));
    }

    getConfig(name: string): WorkflowConfig | null {
        const config = this.readConfig(name);
        return config ? withLiveVoiceOptions(normalizeConfigFieldOptions(config), name) : null;
    }

    private readConfigSidecar(name: string): WorkflowConfig | null {
        try {
            const raw = readFileSync(configSidecarPath(name), "utf8");
            const parsed = JSON.parse(raw) as WorkflowConfig;
            if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.fields)) return null;
            return parsed;
        } catch {
            return null;
        }
    }

    private readConfig(name: string): WorkflowConfig | null {
        const row = this.db.getWorkflowConfig(name);
        if (!row) {
            // 仓库里跟着工作流一起维护的配置（新克隆/换机时直接生效，不依赖旧 DB）
            const sidecar = this.readConfigSidecar(name);
            if (sidecar) return sidecar;
            return null;
        }
        try {
            const fields: unknown = JSON.parse(row.fieldsJson);
            if (!Array.isArray(fields)) return null;
            const config: WorkflowConfig = {
                title: row.title,
                backend: row.backend,
                operation: row.operation,
                description: row.description,
                fields: fields as WorkflowField[],
                mediaInputs: JSON.parse(row.mediaInputsJson),
                miniCards: JSON.parse(row.miniCardsJson),
                ...(row.runningHubProfileId ? { runningHubProfileId: row.runningHubProfileId } : {}),
                ...(row.runTarget && row.runTarget !== "local" ? { runTarget: row.runTarget as WorkflowConfig["runTarget"] } : {}),
                ...(row.llmJson ? { llm: safeJson(row.llmJson) as WorkflowConfig["llm"] } : {}),
                // 空串 = 从未配置过（前端据此默认勾选链路末端的输出节点）；'[]' = 用户显式清空，要如实返回空数组。
                ...(row.outputNodesJson ? { outputNodes: parseOutputNodes(row.outputNodesJson) } : {}),
                // 空串 = 用户显式关闭预览；字段缺失 = 从未配置（前端据此推荐唯一的预览桥）。
                // 两者行为不同，不能合并成一个默认值。
                previewNodeId: row.previewNodeId,
                // 空串 / 坏数据 = 未配置，旧工作流完全不注入时长。
                durationTarget: parseStoredDurationTarget(row.durationTargetJson),
            };
            if (name === "custom/视频修复FlashVSR1.1.json") {
                config.fields = config.fields.map((field) => field.node === "10" && field.input === "video" ? { ...field, type: "video", required: true } : field);
            }
            return config;
        } catch { return null; }
    }

    async delete(name: string): Promise<{ ok: true }> {
        const filePath = workflowFilePath(name);
        try { await fs.access(filePath); } catch { throw new Error("Workflow not found"); }
        await fs.unlink(filePath);
        await fs.unlink(workflowSourcePath(name)).catch(() => undefined);
        // 仓库里跟着工作流走的配置旁挂也要一起删，否则下次列表还会读回旧字段
        await fs.unlink(configSidecarPath(name)).catch(() => undefined);
        this.db.deleteWorkflowConfig(name);
        return { ok: true };
    }

    /** 仅重命名显示标题（title），不动文件名与 config 其他字段 */
    async renameTitle(name: string, title: string): Promise<{ name: string; title: string }> {
        const filePath = workflowFilePath(name);
        try { await fs.access(filePath); } catch { throw new Error("Workflow not found"); }
        const existing = this.getConfig(name);
        const config: WorkflowConfig = existing ?? {
            title: name.split('/').pop()!.replace(/\.json$/, ""),
            backend: "",
            operation: "",
            description: "",
            fields: [],
        };
        config.title = title;
        this.db.upsertWorkflowConfig(name, {
            title: config.title,
            backend: config.backend,
            operation: config.operation,
            description: config.description,
            fieldsJson: JSON.stringify(config.fields),
            mediaInputsJson: JSON.stringify(config.mediaInputs ?? {}),
            miniCardsJson: JSON.stringify(config.miniCards ?? {}),
        });
        return { name, title: config.title };
    }

    /** 扫描工作流中所有媒体输入引用 */
    scanMediaInputs(workflow: Record<string, unknown>): string[] {
        if (Array.isArray(workflow.nodes)) workflow = convertComfyWorkflowToApi(workflow);
        const required: string[] = [];
        for (const nodeId of Object.keys(workflow)) {
            const node = workflow[nodeId];
            if (typeof node !== "object" || node === null) continue;
            const inputs = (node as any).inputs;
            if (typeof inputs !== "object" || inputs === null) continue;
            for (const [inputName, value] of Object.entries(inputs)) {
                if (this.isMediaValue(inputName, value)) {
                    required.push(String(value));
                }
            }
        }
        return [...new Set(required)];
    }

    private isMediaValue(inputName: string, value: unknown): boolean {
        if (typeof value !== "string" || !value.trim()) return false;
        const key = inputName.toLowerCase();
        if (MEDIA_INPUT_KEYS.some((token) => key.includes(token))) return true;
        return MEDIA_EXT_RE.test(value);
    }

    getWorkflowPath(name: string): string {
        return workflowFilePath(name);
    }

    /**
     * 查询 ComfyUI 获取当前 workflow 中各节点 COMBO 输入的选项列表。
     * 返回 { node_id: { input_name: [choice, ...] } }；ComfyUI 不可达时返回空对象。
     */
    async getComboOptions(name: string, bridge: ComfyUiBackend, signal?: AbortSignal): Promise<Record<string, Record<string, string[]>>> {
        let workflow: Record<string, unknown>;
        try {
            workflow = JSON.parse(await fs.readFile(workflowFilePath(name), "utf8"));
        } catch { return {}; }

        if (Array.isArray(workflow.nodes)) workflow = convertComfyWorkflowToApi(workflow);
        const classTypes = new Map<string, string>();
        for (const [nodeId, rawNode] of Object.entries(workflow)) {
            const node = typeof rawNode === "object" && rawNode !== null ? (rawNode as Record<string, unknown>) : {};
            const classType = typeof node.class_type === "string" ? node.class_type : "";
            if (classType) classTypes.set(nodeId, classType);
        }

        const options: Record<string, Record<string, string[]>> = {};
        const uniqueClassTypes = [...new Set(classTypes.values())];
        const classOptionsMap = new Map<string, Record<string, string[]>>();
        await Promise.all(
            uniqueClassTypes.map(async (classType) => {
                const opts = await bridge.getNodeComboOptions(classType, signal);
                if (Object.keys(opts).length > 0) classOptionsMap.set(classType, opts);
            }),
        );

        for (const [nodeId, classType] of classTypes) {
            const nodeOptions = classOptionsMap.get(classType);
            if (nodeOptions && Object.keys(nodeOptions).length > 0) options[nodeId] = nodeOptions;
        }
        return options;
    }
}
