/** Metadata-backed decoder for UI-only widgets. ComfyUI serializes pure
 * widgets in widgets_values even though they are absent from node.inputs.
 * A named value is authoritative; positional decoding requires an exact
 * schema/order and must not guess custom frontend widget layouts. */
import type { ObjectInfoMap } from "./api-to-ui.js";

type Row = Record<string, any>;
const row = (v: unknown): Row | undefined => v && typeof v === "object" && !Array.isArray(v) ? v as Row : undefined;
const controls = new Set(["fixed", "increment", "decrement", "randomize"]);
const primitives = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"]);
function widgetSpec(spec: unknown) {
    if (!Array.isArray(spec)) return false;
    const flags = row(spec[1]);
    return !flags?.forceInput && !flags?.defaultInput && (Array.isArray(spec[0]) || primitives.has(String(spec[0])));
}
function normalizedValue(spec: unknown, value: unknown): unknown {
    if (!Array.isArray(spec)) return value;
    if ((spec[0] === "INT" || spec[0] === "FLOAT") && typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
        const n=Number(value);
        if(Number.isFinite(n)&&(spec[0]!=="INT"||Number.isSafeInteger(n))) return n;
    }
    return value;
}
function compatible(spec: unknown, value: unknown) {
    if (!Array.isArray(spec)) return true;
    const type = spec[0];
    if (Array.isArray(type) || type === "COMBO") return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    if (type === "INT" || type === "FLOAT") return typeof value === "number" && Number.isFinite(value) && (type!=="INT"||Number.isSafeInteger(value));
    if (type === "BOOLEAN") return typeof value === "boolean";
    if (type === "STRING") return typeof value === "string";
    return true;
}
export function decodeComfyWidgets(node: Row, info?: ObjectInfoMap[string]): Record<string, unknown> {
    const named = row(node.widgets_values_named) || row(node.widgets_values) || {};
    const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
    const sockets: Row[] = Array.isArray(node.inputs) ? node.inputs : [];
    const specs = {...info?.input?.required, ...info?.input?.optional};
    const explicit = sockets.filter(s => s?.widget && typeof s.name === "string");
    const result: Record<string, unknown> = {};
    // Preserve actual serialized names, not UI-only controls.
    for (const [key,value] of Object.entries(named)) {
        const socket = explicit.find(s => (s.widget?.name || s.name) === key);
        const name = socket?.name || key;
        if (Object.hasOwn(specs,name) || socket || !info && key !== "control_after_generate") result[name] = normalizedValue(specs[name],value);
    }
    if (!info) return result;
    const orderedNames = [...(info.input_order?.required || Object.keys(info.input?.required || {})), ...(info.input_order?.optional || Object.keys(info.input?.optional || {}))];
    const slots = [...new Set([...orderedNames,...Object.keys(specs)])].filter(name=>Object.hasOwn(specs,name))
        .map(name=>[name,specs[name]] as const).filter(([name,spec])=>widgetSpec(spec)||explicit.some(s=>s.name===name));
    if (!values.length || slots.every(([name])=>Object.hasOwn(result,name)||sockets.some(s=>s.name===name&&s.link!=null))) return result;
    // A converted-to-input widget may still have a serialized value, or may
    // be omitted by the frontend. Explore only those two layouts; require a
    // unique mapping for every positional literal. Never synthesize defaults.
    const layouts: Record<string,unknown>[] = [];
    let explored=0, exhausted=false;
    const walk = (i: number, cursor: number, mapped: Record<string,unknown>) => {
        if (++explored>4096) { exhausted=true; return; }
        if (layouts.length >= 2 || exhausted) return;
        if (i===slots.length) {
            if (cursor===values.length) layouts.push(mapped);
            return;
        }
        const [name,spec]=slots[i];
        const socket=sockets.find(s=>s?.name===name);
        const linked=socket?.link!==null && socket?.link!==undefined;
        if (linked || (Object.hasOwn(info.input?.optional || {},name) && !Object.hasOwn(result,name))) walk(i+1,cursor,mapped);
        if (cursor>=values.length) return;
        const value=normalizedValue(spec,values[cursor]);
        if (!compatible(spec,value) || (Object.hasOwn(result,name) && !linked && JSON.stringify(result[name])!==JSON.stringify(value))) return;
        const flags=Array.isArray(spec) ? row(spec[1]) : undefined;
        const seedControl=flags?.control_after_generate || /^(?:seed|noise_seed|rand_seed)$/i.test(name);
        const next=cursor+1+(seedControl && controls.has(String(values[cursor+1])) ? 1 : 0);
        // frontend upload button is a string marker, not an API input
        const after=next+(flags?.image_upload && values[next]==="image" ? 1 : 0);
        walk(i+1,after,linked?mapped:{...mapped,[name]:value});
    };
    walk(0,0,{});
    if (!exhausted && layouts.length === 1) return {...layouts[0],...result};
    // Refuse custom/ambiguous layouts even if all sockets happen to be
    // visible: their positional values could have shifted.
    throw new Error(`ComfyUI 节点 ${node.id}（${node.type}）控件序列无法按当前 object_info 唯一解析；请在对应 ComfyUI 中通过 graphToPrompt 导出原生 API JSON。`);
}
