import { createHash } from "node:crypto";
import type { WorkflowConfig, WorkflowField } from "../contracts.js";
import { convertComfyWorkflowToApi } from "./comfyui-workflow-conversion.js";
import { cleanText } from "../runtime/generation-settings.js";

import { isWorkflowMediaOutput } from "./media-output.js";

type Dict = Record<string, unknown>;
type GraphNode = { class_type?: string; inputs?: Dict };
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const digestPattern = /^[a-f0-9]{64}$/;
export type PromptEvidence = { fieldId: string; sha256: string; bytes: number };
export type ExecutionOnlyEvidence = {
    version: 1;
    requestSha256?: string;
    prompt: PromptEvidence;
    negativePrompt?: PromptEvidence;
    textCalls: 0;
    textCallScope: "gateway";
};

export class ExecutionOnlyError extends Error {
    readonly status: number;
    constructor(readonly code: string, message: string, readonly action: string, readonly details: Dict = {}, status = 409) {
        super(message);
        this.name = "ExecutionOnlyError";
        this.status = status;
    }
    get extra() { return {code:this.code, action:this.action, ...this.details}; }
}

/** Require an unambiguous explicit boolean at every media entrypoint. A typo
 * must never fall through to the default automatic / LLM-enabled behavior. */
export function executionOnlyRequested(value: unknown): boolean {
    if (value === undefined || value === false) return false;
    if (value === true) return true;
    throw new ExecutionOnlyError("execution_only_invalid_flag", "executionOnly 必须是 JSON 布尔值", "correct_request", {}, 400);
}

const reservedExecutionKeys = new Set(["__executionOnly","__llm","__route","__executionRoute","__engineContinuation","__requestedResolution"]);
export function assertNoClientExecutionMetadata(request:Dict) {
    const conflict = (obj:unknown)=>!!obj && typeof obj==="object" && Object.keys(obj).some(k=>reservedExecutionKeys.has(k));
    if(conflict(request) || ["params","fields","overrides"].some(k=>conflict(request[k]))) throw new ExecutionOnlyError(
        "execution_only_receipt_conflict","执行回执由网关生成，不接受客户端内部字段","correct_request",{},400);
    if(typeof request.prompt==="string" && typeof request.input==="string" && request.prompt!==request.input)
        throw new ExecutionOnlyError("execution_only_prompt_unbound","prompt 和 input 的创作原文冲突","correct_request",{},422);
}

export function strictPromptField(config: WorkflowConfig): WorkflowField {
    if((config.fields??[]).some(f=>reservedExecutionKeys.has(f.id))) throw new ExecutionOnlyError(
        "execution_only_workflow_unverified","工作流字段与网关保留字段冲突","choose_fixed_workflow");
    const fields = (config.fields ?? []).filter(f => f.role === "prompt" || f.isPrompt === true);
    if (fields.length !== 1 || fields[0].type !== "text" || !fields[0].node || !fields[0].input
        || fields[0].derive || fields[0].role === "negative_prompt") {
        throw new ExecutionOnlyError("execution_only_prompt_unbound",
            "纯执行要求唯一明确绑定的正向提示词字段；当前工作流不能证明实际接收创作原文",
            "choose_fixed_workflow");
    }
    return fields[0];
}

function strictNegativeField(config: WorkflowConfig): WorkflowField | undefined {
    const fields = (config.fields ?? []).filter(f => f.role === "negative_prompt");
    if (fields.length !== 1 || fields[0].type !== "text" || !fields[0].node || !fields[0].input || fields[0].derive) return;
    return fields[0];
}

const addressedNodes = (field: WorkflowField) => field.node.split(",").map(s=>s.trim()).filter(Boolean);
function bindingExists(graph: Record<string, unknown>, field: WorkflowField): boolean {
    return addressedNodes(field).length > 0 && addressedNodes(field).every(id => {
        const node = graph[id] as GraphNode | undefined;
        // Literal authored text must never overwrite a connected upstream input
        // or a media loader. Missing widget metadata cannot prove a binding.
        const value = node?.inputs?.[field.input];
        return typeof value === "string" && !/^(?:Load(?:Image|Video|Audio)|VHS_LoadVideo)/.test(node?.class_type ?? "");
    });
}

/** Media2API has no assurance about opaque cloud graphs. Known text generator or
 * enhancer nodes in a local graph are also incompatible with strict execution.
 * This check is conservative even for dormant branches: ComfyUI may submit all
 * output nodes, not only the ones selected to archive. */
function assertGraphHasNoTextAutomation(graph: Record<string, unknown>, promptFields: WorkflowField[]) {
    const nodes = Object.entries(graph) as [string, GraphNode][];
    const auto = /(?:LLM|(?:OpenAI|ChatGPT|GPT[0-9]|Gemini|Claude|Ollama|DeepSeek|LLaVA|Florence2|ChatCompletion|TextGeneration|TextGenerate|PromptEnhanc|PromptExpan|PromptRewrit|PromptTranslat|TranslatePrompt|PromptOptimizer|PromptImprover|PromptTemplateSuffix|CaptionGenerator))/i;
    const suspicious = nodes.find(([, n]) => auto.test((typeof n?.class_type==="string" ? n.class_type:"").replace(/[\s_-]/g, "")));
    if (suspicious) throw new ExecutionOnlyError("execution_only_workflow_unverified",
        "工作流存在文字生成或提示词处理节点；纯执行不会运行该工作流",
        "choose_fixed_workflow", {nodeId:suspicious[0], classType:cleanText(suspicious[1].class_type ?? "")});
    // A literal prompt flowing through a string manipulator is not preserved
    // byte-for-byte. Do not forbid unrelated filename/metadata string nodes.
    const downstream = new Set(promptFields.flatMap(addressedNodes));
    const transforms = /(?:String(?:Function|Format|Concatenate|Replace|Join|Split|Trim)|JoinStrings|Prompt(?:Template|Concat|Suffix|Prefix|Styler)|Text(?:Concat|Replace|Format|Translate|Transform)|Translate)/i;
    let changed = true;
    while (changed) {
        changed = false;
        for (const [id, n] of nodes) {
            if (!n?.inputs || (!downstream.has(id) && !Object.values(n.inputs).some(v => Array.isArray(v) && typeof v[0] === "string" && downstream.has(v[0])))) continue;
            if (transforms.test((n.class_type ?? "").replace(/[\s_-]/g, ""))) throw new ExecutionOnlyError(
                "execution_only_workflow_unverified", "创作提示词经过字符串转换节点，无法保证原文不变",
                "choose_fixed_workflow", {nodeId:id, classType:cleanText(n.class_type ?? "")});
            if (!downstream.has(id)) {downstream.add(id);changed=true;}
        }
    }
}

/** Shared route discovery and actual execution qualification. The offline UI
 * conversion is only preliminary; prepareRun checks the metadata-backed API
 * graph and then confirms the final submitted node values. */
export function qualifyExecutionOnlyWorkflow(workflow: Dict, config: WorkflowConfig) {
    if ((config.runTarget ?? "local") !== "local") throw new ExecutionOnlyError(
        "execution_only_workflow_unverified", "云端工作流无法核实内部是否调用文字模型或改写提示词", "choose_fixed_workflow");
    let graph: Dict;
    try { graph = Array.isArray(workflow.nodes) ? convertComfyWorkflowToApi(workflow) : workflow; }
    catch { throw new ExecutionOnlyError("execution_only_workflow_unverified", "无法核实工作流图；请导入原生 API 工作流", "choose_fixed_workflow"); }
    const prompt = strictPromptField(config);
    const negative = strictNegativeField(config);
    const outputs = config.outputNodes?.length ? config.outputNodes.map(String)
        : Object.entries(graph).filter(([,n])=>isWorkflowMediaOutput(n)).map(([id])=>id);
    if (!outputs.length) throw new ExecutionOnlyError("execution_only_workflow_unverified","没有可核实的目标媒体输出","choose_fixed_workflow");
    {
        const upstream=new Set<string>();
        const visit=(id:string)=>{
            if(upstream.has(id)||!Object.hasOwn(graph,id))return;
            upstream.add(id);
            for(const value of Object.values((graph[id] as GraphNode)?.inputs??{}))
                if(Array.isArray(value)&&value.length===2&&typeof value[0]==="string"&&typeof value[1]==="number")visit(value[0]);
        };
        outputs.forEach(visit);
        if(!addressedNodes(prompt).some(id=>upstream.has(id))) throw new ExecutionOnlyError(
            "execution_only_prompt_unbound","提示词未连接到指定媒体输出","choose_fixed_workflow",{fieldId:prompt.id});
    }
    assertGraphHasNoTextAutomation(graph, [prompt, ...(negative ? [negative] : [])]);
    if (!bindingExists(graph,prompt)) throw new ExecutionOnlyError("execution_only_prompt_unbound",
        "提示词没有可核实的工作流字面量输入；请检查字段绑定", "choose_fixed_workflow", {fieldId:prompt.id});
    return {graph,prompt,negative};
}

function promptEvidence(fieldId: string, value: string): PromptEvidence {
    return {fieldId,sha256:sha256(value),bytes:Buffer.byteLength(value)};
}

function matchesEvidence(value: unknown, proof: PromptEvidence): boolean {
    return typeof value === "string" && proof.sha256 === sha256(value) && proof.bytes === Buffer.byteLength(value);
}

/** Bind the actual gateway input to exactly the values used by the workflow. */
export function strictWorkflowValues(workflow: Dict, config: WorkflowConfig, values: Dict, prompt: unknown, negative?: unknown, requestSha256?: string): Dict {
    const qualified = qualifyExecutionOnlyWorkflow(workflow,config);
    if (typeof prompt !== "string" || !prompt.trim()) throw new ExecutionOnlyError(
        "execution_only_prompt_missing", "缺少已创作的提示词；纯执行不会自动撰写", "author_prompt", {}, 422);
    if (values[qualified.prompt.id] !== prompt) throw new ExecutionOnlyError(
        "execution_only_prompt_unbound", "提示词字段值与创作原文不一致；请提供明确且无冲突的字段映射", "correct_request", {fieldId:qualified.prompt.id}, 422);
    const proof: ExecutionOnlyEvidence = {version:1,textCalls:0,textCallScope:"gateway",prompt:promptEvidence(qualified.prompt.id,prompt),...(requestSha256 ? {requestSha256}: {})};
    if (negative !== undefined && (negative!=="" || qualified.negative)) {
        if (negative==="" && qualified.negative && values[qualified.negative.id]===undefined)
            values={...values,[qualified.negative.id]:""};
        if (typeof negative !== "string" || !qualified.negative || !bindingExists(qualified.graph,qualified.negative)
            || values[qualified.negative.id] !== negative) {
            throw new ExecutionOnlyError("execution_only_prompt_unbound", "负面提示词未原样绑定到工作流", "correct_request", {}, 422);
        }
        proof.negativePrompt = promptEvidence(qualified.negative.id,negative);
    }
    return {...values,__executionOnly:proof};
}

export function strictTelaEvidence(prompt: string, negative?: string, requestSha256?: string): ExecutionOnlyEvidence {
    return {version:1,textCalls:0,textCallScope:"gateway",prompt:promptEvidence("prompt",prompt),
        ...(negative !== undefined ? {negativePrompt:promptEvidence("prompt-neg",negative)} : {}),
        ...(requestSha256 ? {requestSha256}: {})};
}

function readPromptEvidence(value: unknown): PromptEvidence | undefined {
    if (!value || typeof value !== "object") return;
    const v = value as PromptEvidence;
    if (typeof v.fieldId !== "string" || !v.fieldId || v.fieldId.length>256 || !digestPattern.test(v.sha256)
        || !Number.isSafeInteger(v.bytes) || v.bytes<0) return;
    return {fieldId:v.fieldId,sha256:v.sha256,bytes:v.bytes};
}

/** Bounded receipt projection: no prompt, inline media, URLs or credentials. */
export function readExecutionOnlyEvidence(value: unknown): ExecutionOnlyEvidence | undefined {
    if (!value || typeof value !== "object") return;
    const v = value as ExecutionOnlyEvidence;
    const prompt = readPromptEvidence(v.prompt), negativePrompt=readPromptEvidence(v.negativePrompt);
    if (v.version!==1 || v.textCalls!==0 || v.textCallScope!=="gateway" || !prompt || (v.negativePrompt && !negativePrompt)
        || (v.requestSha256 && !digestPattern.test(v.requestSha256))) return;
    return {version:1,textCalls:0,textCallScope:"gateway",prompt,...(negativePrompt?{negativePrompt}:{}),...(v.requestSha256?{requestSha256:v.requestSha256}:{})};
}

export function assertStrictValues(graph: Dict, config: WorkflowConfig, values: Dict): ExecutionOnlyEvidence | undefined {
    if (values.__executionOnly === undefined) return;
    const proof=readExecutionOnlyEvidence(values.__executionOnly);
    if (!proof || values.__llm!==undefined || values.__route!==undefined) throw new ExecutionOnlyError(
        "execution_only_receipt_conflict", "纯执行任务包含不一致的文字处理回执", "review_original_task");
    const {prompt,negative}=qualifyExecutionOnlyWorkflow(graph,config);
    if (prompt.id!==proof.prompt.fieldId || !matchesEvidence(values[prompt.id],proof.prompt)
        || (proof.negativePrompt && (negative?.id!==proof.negativePrompt.fieldId || !matchesEvidence(values[proof.negativePrompt.fieldId],proof.negativePrompt)))) {
        throw new ExecutionOnlyError("execution_only_receipt_conflict", "执行参数与已保存的创作原文摘要不同", "review_original_task");
    }
    return proof;
}

/** Repeat the proof on the native executable graph after all field injection /
 * graph transformations. This is the exact graph passed to /prompt. */
export function proveStrictGraph(graph: Dict, config: WorkflowConfig, proof: ExecutionOnlyEvidence) {
    const {prompt,negative}=qualifyExecutionOnlyWorkflow(graph,config);
    const addresses = (field: WorkflowField, expected: PromptEvidence) => addressedNodes(field).map(nodeId => {
        const value=(graph[nodeId] as GraphNode | undefined)?.inputs?.[field.input];
        if (!matchesEvidence(value,expected)) throw new ExecutionOnlyError(
            "execution_only_prompt_unbound", "最终工作流提示词与创作原文摘要不一致；未提交", "correct_request", {fieldId:field.id,nodeId},422);
        return {nodeId,input:field.input,sha256:expected.sha256,bytes:expected.bytes};
    });
    return {scope:"gateway_prepared_graph",prompt:addresses(prompt,proof.prompt), ...(proof.negativePrompt && negative ? {negativePrompt:addresses(negative,proof.negativePrompt)}:{})};
}

/** Check the serialized prompt after runner-side compatibility rewrites, immediately
 * before transmission, against the verified addresses from graph preparation. */
export function validateStrictSubmittedGraph(graph: Dict, addresses: unknown) {
    const a=addresses as {prompt?:Array<{nodeId:string;input:string;sha256:string;bytes:number}>;negativePrompt?:Array<{nodeId:string;input:string;sha256:string;bytes:number}>}|undefined;
    if (!a || !Array.isArray(a.prompt) || !a.prompt.length) throw new ExecutionOnlyError(
        "execution_only_receipt_conflict","缺少实际执行图的提示词绑定摘要","review_original_task");
    for (const address of [...a.prompt,...(a.negativePrompt??[])]) {
        if (!address || !matchesEvidence((graph[address.nodeId] as GraphNode|undefined)?.inputs?.[address.input],
            {fieldId:address.nodeId,sha256:address.sha256,bytes:address.bytes})) throw new ExecutionOnlyError(
                "execution_only_prompt_unbound","执行器最终提交图与创作原文不同；未提交","correct_request",{},422);
    }
}
