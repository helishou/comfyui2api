/**
 * 审计：真实引擎里每个工作流的标准字段绑定情况（不跑图，只读配置）。
 * 用法：node --import tsx scripts/standard-fields-audit.mts [baseUrl]
 */
import type { WorkflowField } from "../src/contracts.js";
import { detectRoles, roleCoverage, STANDARD_ROLES } from "../src/workflows/standard-fields.js";

const base = process.argv[2] ?? "http://127.0.0.1:8300";

type ListItem = { name: string; title?: string; config?: { fields?: WorkflowField[] } | null };

const response = await fetch(`${base}/api/workflows`);
if (!response.ok) throw new Error(`列工作流失败：${response.status}`);
const payload = (await response.json()) as { data: ListItem[] };
const workflows = payload.data ?? [];
if (!workflows.length) throw new Error("引擎里没有工作流");

const rows: Array<{ name: string; title: string; fields: number; bound: number; roles: string[]; missing: string[] }> = [];
for (const item of workflows) {
    const fields = (item.config?.fields ?? []) as WorkflowField[];
    const coverage = roleCoverage(fields);
    const bound = coverage.roles.filter((role) => role.bound);
    rows.push({
        name: item.name,
        title: item.title ?? item.name,
        fields: fields.length,
        bound: bound.length,
        roles: bound.map((role) => role.role),
        missing: coverage.missing,
    });
}

rows.sort((a, b) => b.bound - a.bound);
const pad = (text: string, width: number) => {
    const chars = [...text];
    return chars.length >= width ? chars.slice(0, width).join("") : text + " ".repeat(width - chars.length);
};

console.log(`${pad("工作流", 34)}${pad("字段", 6)}${pad("已绑", 6)}missing`);
for (const row of rows) {
    console.log(`${pad(row.title, 34)}${pad(String(row.fields), 6)}${pad(String(row.bound), 6)}${row.missing.join(",") || "-"}`);
}

const total = rows.length;
const withPrompt = rows.filter((row) => row.roles.includes("prompt")).length;
const withSize = rows.filter((row) => row.roles.some((role) => ["width", "size_option", "aspect_ratio"].includes(role))).length;
const withSeed = rows.filter((row) => row.roles.includes("seed")).length;
const withAnything = rows.filter((row) => row.bound > 0).length;
const roleTally = new Map<string, number>();
for (const row of rows) for (const role of row.roles) roleTally.set(role, (roleTally.get(role) ?? 0) + 1);

console.log("");
console.log(`共 ${total} 个工作流｜有任意绑定 ${withAnything}｜prompt ${withPrompt}｜尺寸 ${withSize}｜seed ${withSeed}`);
console.log("角色覆盖：" + [...roleTally.entries()].sort((a, b) => b[1] - a[1]).map(([role, count]) => `${role}=${count}`).join(" "));
const unbound = STANDARD_ROLES.filter((role) => !roleTally.has(role));
console.log("一个都没绑上的角色：" + (unbound.join(",") || "无"));
