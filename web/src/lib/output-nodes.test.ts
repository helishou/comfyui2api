import assert from "node:assert/strict";
import test from "node:test";

import { derivedConfigDefaults, lastOutputNodeId, normalizeOutputNodeSelection, pickerOutputNodeSelection, preferredPreviewNodeId } from "./output-nodes.js";

/** 图：1 文本 → 2 采样 → 3 SaveImage；另有一个孤立的 PreviewImage(9) 和末端 VideoCombine(12)。 */
const GRAPH = {
    "1": { class_type: "PrimitiveString", inputs: { value: "x" } },
    "2": { class_type: "KSampler", inputs: { positive: ["1", 0] } },
    "3": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
    "9": { class_type: "PreviewImage", inputs: { images: ["1", 0] } },
    "11": { class_type: "KSamplerAdv", inputs: { samples: ["3", 0] } },
    "12": { class_type: "VHS_VideoCombine", inputs: { images: ["11", 0] } },
};

test("默认输出节点 = 链路末端那个，不是编号最大或第一个", () => {
    assert.equal(lastOutputNodeId(GRAPH), "12", "深度最大的 VideoCombine 才是末端");
    assert.deepEqual(pickerOutputNodeSelection([], GRAPH), ["12"], "从未配置就默认勾末端");
    assert.deepEqual(pickerOutputNodeSelection([], GRAPH, true), [], "用户清空过就保持空");
    assert.deepEqual(pickerOutputNodeSelection(["3"], GRAPH), ["3"], "用户选过的优先");
});

test("过滤掉图里不存在的输出节点", () => {
    assert.deepEqual(normalizeOutputNodeSelection(["3", "264"], GRAPH), ["3"]);
    assert.deepEqual(normalizeOutputNodeSelection(["2"], GRAPH), [], "采样节点不是输出节点");
});

test("预览节点：只有一个逐帧预览桥时才自动采用", () => {
    const one = { ...GRAPH, "20": { class_type: "PreviewImageKJ", inputs: {} } };
    assert.equal(preferredPreviewNodeId(one), "20");
    const two = { ...one, "21": { class_type: "KJPreview", inputs: {} } };
    assert.equal(preferredPreviewNodeId(two), "", "多个桥归属有歧义，不能猜");
});

test("载入详情时的默认值补丁：只补从未配置的项", () => {
    const fresh = derivedConfigDefaults({}, GRAPH);
    assert.deepEqual(fresh.outputNodes, ["12"]);
    assert.equal(fresh.persistPreview, false, "没有预览桥就不该落盘");

    const withBridge = derivedConfigDefaults({}, { ...GRAPH, "20": { class_type: "ModelPreviewOverride", inputs: {} } });
    assert.equal(withBridge.previewNodeId, "20");
    assert.equal(withBridge.persistPreview, true, "自动采用的预览桥要落盘，后端才读得到");

    const explicit = derivedConfigDefaults({ outputNodes: [], previewNodeId: "" }, GRAPH);
    assert.equal(explicit.outputNodes, undefined, "显式清空不算未配置");
    assert.equal(explicit.previewNodeId, undefined);

    const stale = derivedConfigDefaults({ outputNodes: ["3", "404"] }, GRAPH);
    assert.deepEqual(stale.outputNodes, ["3"], "失效节点要顺手清掉");
});
