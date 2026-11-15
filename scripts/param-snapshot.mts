/**
 * 迁移回归快照 CLI：把"模型 → 工作流 → ComfyUI /prompt 入参"整条链路拍成 json。
 *
 *   node --import tsx scripts/param-snapshot.mts out.json
 *
 * 与 src/models/param-regression.test.ts 用同一套 harness，测试里比对的就是这个 json。
 */
import fs from "node:fs";
import path from "node:path";

import { capturePromptSnapshot } from "../src/models/param-harness.js";

async function main() {
    const outFile = path.resolve(process.argv[2] ?? "param-snapshot.json");
    const snapshot = await capturePromptSnapshot();
    fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2), "utf8");
    const total = Object.values(snapshot).reduce<number>((sum, value) => sum + (Array.isArray(value) ? value.length : 0), 0);
    console.log(`已写入 ${outFile}：${Object.keys(snapshot).length} 个场景，${total} 次 /prompt`);
}

void main();
