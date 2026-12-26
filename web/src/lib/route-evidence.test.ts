import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyMedia, mediaScenario, mediaText, previewEvidence, routeInputs } from "./route-evidence";
import type { ExecutionRoute, GenerationLog, OmniPreview, RunDetail } from "../api";
const route = { version: 1, requestedModel: "H3 展开流", workflowId: "custom/H3 展开流.json", engine: "comfyui", scenario: "text", requestedScenario: "text", referenceCount: 0, match: "scene" } satisfies ExecutionRoute;
const archive = (id: string, n: number) => ({ id, references: Array.from({length:n}, (_,i) => ({type:"image",file:i + ".png"})) }) as GenerationLog;
const detail = (logs: GenerationLog[], logId: string | null = null) => ({logs, logId});
test("旧 H3 回执 0 与生成日志 4 张图片冲突：只报有证据的数字", () => {
    const label = routeInputs(route, detail([archive("this",4)]));
    assert.match(label, /4 张输入图.*不一致/); assert.doesNotMatch(label, /纯文本|0 个参考/);
});
test("日志页切换不会将其他尝试的图归给当前路线", () => {
    const logs = [archive("other",7), archive("this",4)];
    assert.match(routeInputs(route,detail(logs,"this")), /4 张/);
    assert.doesNotMatch(routeInputs(route,detail(logs)), /张输入图/);
});
test("旧的通用计数 5 不能还原为五张图", () => {
    assert.equal(routeInputs({...route,referenceCount:5},detail([])), "旧路由计数 5（未区分素材类型）");
});
test("分开记录图、视频、音频、首尾帧；真正无输入才显示纯文本", () => {
    const m = {images:2,videos:1,audios:1,firstFrame:1,lastFrame:0};
    assert.equal(routeInputs({...route,inputMedia:m},detail([])), "参考图 2 · 视频 1 · 音频 1 · 首帧");
    assert.equal(mediaScenario(m), "multi"); assert.equal(mediaText(emptyMedia),"纯文本（无输入素材）");
    assert.equal(mediaScenario({...emptyMedia,lastFrame:1}),"single");
    assert.doesNotMatch(routeInputs({...route,inputMedia:emptyMedia},detail([archive("this",2)])), /纯文本/);
});
test("原图证据不重复累加；损坏或不完整的素材快照不当 0", () => {
    const d = {...detail([archive("this",4)]),submittedReferences:archive("this",4).references} satisfies Pick<RunDetail,"logs"|"logId"|"submittedReferences">;
    assert.match(routeInputs({...route,inputMedia:{images:0} as typeof emptyMedia},d),/4 张/);
    assert.doesNotMatch(routeInputs(route,detail([])),/纯文本/);
});
test("旧试跑返回的匹配不能冒充大模型；无匹配或解析错误时不兜底", () => {
    const p: OmniPreview={workflow:"viggle", matchedTriggers:["remake"], reason:"关键字", llm:{model:"m",ms:0}};
    assert.equal(previewEvidence(p).legacy,true);
    assert.equal(previewEvidence({...p,match:"llm"}).success,true);
    assert.equal(previewEvidence({...p,workflow:null}).success,false);
    assert.equal(previewEvidence({...p,match:"llm",llm:{...p.llm,error:"连接中断"}}).success,false);
});
test("置信度不足回退场景默认：试跑不标成旧版，标签说明走默认", () => {
    const p: OmniPreview = { workflow: "viggle", matchedTriggers: [], reason: "置信度中，走默认", llm: { model: "m", ms: 0 }, match: "default", confidence: "medium" };
    const proof = previewEvidence(p);
    assert.equal(proof.legacy, false);
    assert.equal(proof.success, true);
    assert.match(proof.label, /场景默认/);
});
