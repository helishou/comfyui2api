import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

export type H3ContinuationIdentity = { workflow: string; group: string; run: string };

/**
 * 续写任务描述符里承载身份的主节点 id。南风 V15 用它校验 unique_id，
 * backend 侧的目录算法与任务构造器也必须用同一个值，否则两条路径会各自找不到上下文。
 */
export const H3_CONTINUATION_NODE_ID = "nf_v15";

/** Match NanFeng V15's json.dumps([...], ensure_ascii=False) namespace exactly. */
export function h3ContinuationFolder(identity: H3ContinuationIdentity) {
    for (const value of [identity.workflow, identity.group, identity.run]) {
        if (!value || value.length > 256) throw new Error("无效的 H3 潜空间续写身份");
    }
    const encoded = `[${[identity.workflow, H3_CONTINUATION_NODE_ID, identity.group, identity.run].map((value) => JSON.stringify(value)).join(", ")}]`;
    // 保持正斜杠：这个字符串同时要交给 ComfyUI 节点当 latent_path，必须与原生
    // latent_continuation.py 拼出来的一模一样（Windows 下 path.join 会写成反斜杠）。
    return `nanfeng_v15_context/${createHash("sha256").update(encoded).digest("hex")}`;
}

/** Seed a NEW run with the completed predecessor's AV latent; never write to the source run. */
export async function stageH3ContinuationSeed(rootDir: string, source: H3ContinuationIdentity, target: H3ContinuationIdentity, previousIndex: number) {
    if (!Number.isInteger(previousIndex) || previousIndex < 1 || previousIndex > 9998) throw new Error("无效的 H3 续写段号");
    if (source.workflow !== target.workflow || source.group !== target.group || source.run === target.run) throw new Error("H3 续写来源与新任务不匹配");
    const name = `clip_${String(previousIndex).padStart(5, "0")}.safetensors`;
    const output = path.join(rootDir, "output");
    const sourcePath = path.join(output, h3ContinuationFolder(source), name);
    const targetDir = path.join(output, h3ContinuationFolder(target));
    const targetPath = path.join(targetDir, name);
    await inspectLatent(sourcePath);
    await mkdir(targetDir, { recursive: true });
    if (await exists(targetPath)) {
        if (await sameFileContent(sourcePath, targetPath)) return targetPath;
        throw new Error("H3 新任务的潜变量种子已存在但与来源不同，拒绝覆盖");
    }
    const temporary = path.join(targetDir, `${name}.${randomUUID()}.tmp`);
    try {
        await copyFile(sourcePath, temporary);
        if (!await sameFileContent(sourcePath, temporary)) throw new Error("H3 潜变量复制校验失败");
        await rename(temporary, targetPath);
        return targetPath;
    } finally {
        await unlink(temporary).catch(() => undefined);
    }
}

/** 校验来源运行的输出潜变量槽位；命中时返回相对 output/ 的正斜杠文件路径，供 LoadLatent 直接消费。 */
export async function findH3ContinuationLatent(rootDir: string, folder: string): Promise<string | null> {
    const relative = `${folder}/clip_00001.safetensors`;
    try { await inspectLatent(path.join(rootDir, "output", relative)); } catch { return null; }
    return relative;
}

/** V15 续写运行以 index=2 保存（载入 1 号槽、输出 2 号槽）。收口后把输出归一到 1 号槽，
 *  保持「每个运行的输出都在自己目录的 clip_00001」不变量，下一段种子复制永远取 1 号槽。 */
export async function normalizeH3ContinuationSlot(rootDir: string, folder: string) {
    const dir = path.join(rootDir, "output", folder);
    const source = path.join(dir, "clip_00002.safetensors");
    const target = path.join(dir, "clip_00001.safetensors");
    await inspectLatent(source);
    const temporary = path.join(dir, `clip_00001.${randomUUID()}.tmp`);
    try {
        await copyFile(source, temporary);
        if (!await sameFileContent(source, temporary)) throw new Error("H3 潜变量槽位归一校验失败");
        await rename(temporary, target);
    } finally {
        await unlink(temporary).catch(() => undefined);
    }
}

async function inspectLatent(file: string) {
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.size < 32) throw new Error("上一段 H3 AV 潜变量不存在或不完整，请从组首重新运行");
    const handle = await open(file, "r");
    try {
        const prefix = Buffer.alloc(8);
        if ((await handle.read(prefix, 0, 8, 0)).bytesRead !== 8) throw new Error("H3 潜变量文件头不完整");
        const headerLength = Number(prefix.readBigUInt64LE());
        if (!Number.isSafeInteger(headerLength) || headerLength < 2 || headerLength > Math.min(info.size - 8, 1024 * 1024)) throw new Error("H3 潜变量文件头无效");
        const header = Buffer.alloc(headerLength);
        if ((await handle.read(header, 0, headerLength, 8)).bytesRead !== headerLength) throw new Error("H3 潜变量文件头不完整");
        const parsed = JSON.parse(header.toString("utf8")) as Record<string, any>;
        if (parsed.__metadata__?.format !== "h3_motion_context_av_v1" || !Array.isArray(parsed.video?.shape) || !Array.isArray(parsed.audio?.shape)) {
            throw new Error("来源文件不是完整的 H3 画面与音频潜变量");
        }
        const videoEnd = Number(parsed.video?.data_offsets?.[1]);
        const audioEnd = Number(parsed.audio?.data_offsets?.[1]);
        if (!Number.isSafeInteger(videoEnd) || !Number.isSafeInteger(audioEnd) || Math.max(videoEnd, audioEnd) !== info.size - 8 - headerLength) {
            throw new Error("H3 潜变量数据长度不完整");
        }
    } finally {
        await handle.close();
    }
}

async function exists(file: string) { return Boolean(await stat(file).catch(() => null)); }

async function sameFileContent(left: string, right: string) {
    await inspectLatent(right);
    const [leftStat, rightStat] = await Promise.all([stat(left), stat(right)]);
    if (leftStat.size !== rightStat.size) return false;
    const hash = async (file: string) => {
        const digest = createHash("sha256");
        for await (const chunk of createReadStream(file)) digest.update(chunk);
        return digest.digest("hex");
    };
    const [a, b] = await Promise.all([hash(left), hash(right)]);
    return a === b;
}

/** Only call after the exact engine output completed. A staged input slot is
 * never export evidence: V15 consumers must prove their own index-2 output.
 * Re-running after a restart is safe and does not modify the source run. */
export async function verifyCompletedH3Export(rootDir:string,taskId:string,continuation:Record<string,unknown>) {
    if(continuation.saveRequested!==true || !/^[a-zA-Z0-9_-]{1,128}$/.test(taskId) || typeof continuation.workflow!=="string")return false;
    const latent=continuation.latent as {family?:unknown;index?:unknown;folder?:unknown;saved?:unknown}|undefined;
    if(!latent || !rootDir)return false;
    const folder=h3ContinuationFolder({workflow:continuation.workflow,group:"media2api-video",run:taskId});
    if(latent.folder!==folder)return false;
    if(latent.family==="v15"){
        if(latent.index===2){
            await normalizeH3ContinuationSlot(rootDir,folder);
        }else if(latent.index!==1)return false;
    }else if(latent.family!=="h3-av"||latent.saved!==true)return false;
    return Boolean(await findH3ContinuationLatent(rootDir,folder));
}
