import type { WorkflowField } from "../contracts.js";
import { applyWorkflowFieldDefaults, buildParams } from "./executor.js";

type Node = { class_type?: string; inputs?: Record<string, unknown> };
export type TelaGraph = Record<string, Node>;
const literals = /^(?:Primitive(?:Int|Float|String|StringMultiline|Boolean)|INTConstant|FloatConstant|easy int|easy float|easy boolean)$/;
function link(graph: TelaGraph, value: unknown): [string, number] | undefined {
    if (!Array.isArray(value) || value.length !== 2 || !Number.isInteger(value[1]) || !Object.hasOwn(graph, String(value[0]))) return;
    return [String(value[0]), value[1]];
}

export function inspectTelaGraph(graph: TelaGraph, roots: string[], fields: WorkflowField[]) {
    const overrides = buildParams(fields, applyWorkflowFieldDefaults(fields, {}), graph);
    const multi = new Map<string, Record<string, unknown>>();
    for (const field of fields) {
        if (!field.node.includes(",") || field.default === undefined) continue;
        for (const id of field.node.split(",")) multi.set(id, { ...multi.get(id), [field.input]: field.default });
    }
    const input = (id: string, name: string): unknown => {
        if (fields.some(f => f.derive && f.input === name && f.node.split(",").includes(id))) return undefined;
        const values = overrides[id] as Record<string, unknown> | undefined;
        return Object.hasOwn(multi.get(id) ?? {}, name) ? multi.get(id)![name]
            : Object.hasOwn(values ?? {}, name) ? values![name] : graph[id]?.inputs?.[name];
    };
    function scalar(value: unknown, seen = new Set<string>()): unknown {
        if (!Array.isArray(value)) return value;
        const at = link(graph, value);
        if (!at || at[1] !== 0 || seen.has(at[0])) return;
        const id = at[0], trail = new Set(seen).add(id);
        if (literals.test(graph[id].class_type ?? "")) return scalar(input(id, "value"), trail);
        const key = switchKey(id, trail);
        if (typeof key === "string") return scalar(input(id, key), trail);
    }
    function switchKey(id: string, seen = new Set<string>([id])): string | null | undefined {
        const type = graph[id].class_type;
        if (type === "easy anythingIndexSwitch") {
            const x = scalar(input(id, "index"), seen);
            return typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 9 ? "value" + x : null;
        }
        if (type === "ComfySwitchNode") {
            const x = scalar(input(id, "switch"), seen);
            return typeof x === "boolean" ? x ? "on_true" : "on_false" : null;
        }
    }
    const branches = (id: string) => {
        const key = switchKey(id);
        if (typeof key === "string") return [input(id, key)];
        return Object.keys(graph[id].inputs ?? {}).map(name => input(id, name));
    };
    const collect = (values: unknown[]) => {
        const used = new Map<string, Set<number>>();
        const pending = [...values];
        while (pending.length) {
            const hit = link(graph, pending.pop());
            if (!hit) continue;
            const [id, port] = hit;
            const ports = used.get(id) ?? new Set<number>();
            if (ports.has(port)) continue;
            ports.add(port); used.set(id, ports);
            pending.push(...branches(id));
        }
        return used;
    };
    const active = collect(roots.map(id => [id, 0]));
    return { input, scalar, switchKey, branches, collect, active, link: (value: unknown) => link(graph, value) };
}
