import assert from "node:assert/strict";
import test from "node:test";

import { redactInlineMedia } from "../runtime/redact-inline-media.js";
import { injectParams, removeEmptyMediaNodes, resolveOptionalManualSigmas, validatePromptGraph, detachDanglingVideoComponents, comfyGraphIssues, comboChoicesOf } from "./executor.js";
import { isWorkflowMediaOutput } from "./media-output.js";
import { buildParams } from "./executor.js";

test("分辨率派生的百万像素保留小数，步数仍取整", () => {
    const params = buildParams([
        { id: "std_megapixels", name: "百万像素", type: "number", node: "115", input: "megapixels" },
        { id: "steps", name: "步数", type: "number", node: "17", input: "steps" },
    ], { std_megapixels: 0.4, steps: 7.9 }, { "115": { class_type: "ResolutionSelector", inputs: {} } });
    assert.equal(params["115"].megapixels, 0.4);
    assert.equal(params["17"].steps, 8);
});

test("展开流可选自定义 Sigma：留空回退调度器，填写则归一化落图", () => {
    const graph: Record<string, any> = {
        nf_scheduler: { class_type: "BasicScheduler", inputs: { steps: 8 } },
        nf_sigma_custom: { class_type: "ManualSigmas", inputs: { sigmas: "" }, _meta: { fallbackSigmaLink: ["nf_scheduler", 0] } },
        nf_sample: { class_type: "SamplerCustomAdvanced", inputs: { sigmas: ["nf_sigma_custom", 0] } },
    };
    const empty = JSON.parse(JSON.stringify(graph));
    resolveOptionalManualSigmas(empty);
    assert.equal(Object.hasOwn(empty, "nf_sigma_custom"), false);
    assert.deepEqual(empty.nf_sample.inputs.sigmas, ["nf_scheduler", 0]);

    const filled = injectParams(JSON.parse(JSON.stringify(graph)), { nf_sigma_custom: { sigmas: "1.0, 0.5, 0" } });
    resolveOptionalManualSigmas(filled);
    assert.equal((filled.nf_sigma_custom as any).inputs.sigmas, "1, 0.5, 0");
    assert.deepEqual((filled.nf_sample as any).inputs.sigmas, ["nf_sigma_custom", 0]);

    const bad = injectParams(JSON.parse(JSON.stringify(graph)), { nf_sigma_custom: { sigmas: "1, 0.5" } });
    assert.throws(() => resolveOptionalManualSigmas(bad), /必须以 0 结尾/);
});

test("原生 H3 未提供的可选媒体保留合法 COMBO 空值，不让必填槽位消失", () => {
    const source = { h3: { class_type: "NanFengH3MultiReferenceGeneratorV15", inputs: { 图片1: "first.png", 图片2: "未选择", 视频1: "未选择", 音频1: "未选择", 提示词: "test" } }, image: { class_type: "LoadImage", inputs: { image: "stale.png" } } };
    const prepared = injectParams(source, { h3: { 图片2: null, 视频1: null, 音频1: null }, image: { image: null } }) as typeof source;
    assert.equal(prepared.h3.inputs.图片1, "first.png");
    assert.equal(prepared.h3.inputs.图片2, "未选择");
    assert.equal(prepared.h3.inputs.视频1, "未选择");
    assert.equal(prepared.h3.inputs.音频1, "未选择");
    assert.equal(Object.hasOwn(prepared.image.inputs, "image"), false);
    assert.equal(source.image.inputs.image, "stale.png");
});

test("南风 V17 未提供的可选媒体槽同样保留「未选择」，NanFengSaveVideoV3 被识别为媒体输出", () => {
    const source = {
        nf_v17: { class_type: "NanFengH3MultiReferenceGeneratorV17", inputs: { 图片1: "first.png", 图片2: "未选择", 视频1: "未选择", 音频1: "未选择", 提示词: "test" } },
        nf_output: { class_type: "NanFengSaveVideoV3", inputs: { images: ["nf_v17", 0], audio: ["nf_v17", 1] } },
    };
    const prepared = injectParams(source, { nf_v17: { 图片2: null, 视频1: null, 音频1: null } }) as typeof source;
    assert.equal(prepared.nf_v17.inputs.图片1, "first.png");
    assert.equal(prepared.nf_v17.inputs.图片2, "未选择");
    assert.equal(prepared.nf_v17.inputs.视频1, "未选择");
    assert.equal(prepared.nf_v17.inputs.音频1, "未选择");
    assert.equal(isWorkflowMediaOutput(prepared.nf_output), true);
    assert.equal(isWorkflowMediaOutput(prepared.nf_v17), false);
});

test("工作流持久化数据会移除嵌套 data URL，但保留普通句柄和文本", () => {
    const value = redactInlineMedia({
        prompt: "test",
        image: "data:image/png;base64,AAAA",
        nested: [{ image: "data:image/jpeg;base64,BBBB" }, { storageKey: "image:ref-1" }],
    });

    assert.deepEqual(value, {
        prompt: "test",
        image: "[inline-media:image/png]",
        nested: [{ image: "[inline-media:image/jpeg]" }, { storageKey: "image:ref-1" }],
    });
    assert.doesNotMatch(JSON.stringify(value), /base64|AAAA|BBBB/);
});

test("Qwen 双图编辑裁掉未提供图片时保留提示词链和媒体输出", () => {
    const graph = {
        "1": { class_type: "LoadImage", inputs: { image: "first.png" } },
        "2": { class_type: "LoadImage", inputs: { image: "second.png" } },
        "3": { class_type: "LoadImage", inputs: { image: null } },
        "4": { class_type: "TE_Qwen_Image_2_1_Prompt_Enhancer", inputs: { 图片: ["1", 0], 图片2: ["2", 0], 图片3: ["3", 0] } },
        "5": { class_type: "TE_text_display", inputs: { input_text: ["4", 0] } },
        "6": { class_type: "TextEncodeQwenImage21", inputs: { prompt: ["5", 0], "images.image_1": ["1", 0], "images.image_2": ["2", 0], "images.image_3": ["3", 0] } },
        "7": { class_type: "KSampler", inputs: { positive: ["6", 0] } },
        "8": { class_type: "SaveImageAdvanced", inputs: { images: ["7", 0] } },
    };
    const fields = ["1", "2", "3"].map((node) => ({ id: `image-${node}`, node, input: "image", type: "image" as const, name: `图${node}` }));

    const prepared = removeEmptyMediaNodes(graph, fields, {});
    assert.equal(prepared["3"], undefined);
    assert.deepEqual((prepared["4"] as { inputs: Record<string, unknown> }).inputs, { 图片: ["1", 0], 图片2: ["2", 0] });
    assert.deepEqual((prepared["6"] as { inputs: Record<string, unknown> }).inputs, { prompt: ["5", 0], "images.image_1": ["1", 0], "images.image_2": ["2", 0] });
    assert.ok(prepared["8"]);
    assert.doesNotThrow(() => validatePromptGraph(prepared));
});

test("H3 参考槽位缺失时保留 MiniMaxH3ReferenceToVideo 并断开空槽", () => {
    const graph = {
        "51": { class_type: "LoadImage", inputs: { image: "first.png" } },
        "49": { class_type: "LoadImage", inputs: { image: null } },
        "27": { class_type: "VHS_LoadVideo", inputs: { video: "" } },
        "48": { class_type: "LoadAudio", inputs: { audio: null } },
        "265": {
            class_type: "MiniMaxH3ReferenceToVideo",
            inputs: {
                prompt: "test",
                "ref_images.ref_image_0": ["51", 0],
                "ref_images.ref_image_1": ["49", 0],
                "ref_videos.ref_video_0": ["27", 0],
                "ref_audios.ref_audio_0": ["48", 0],
            },
        },
        "364": { class_type: "VHS_VideoCombine", inputs: { images: ["265", 0] } },
    };
    const fields = [
        { id: "reference_image_1", node: "51", input: "image", type: "image" as const, name: "参考图 1" },
        { id: "reference_image_2", node: "49", input: "image", type: "image" as const, name: "参考图 2" },
        { id: "reference_video_1", node: "27", input: "video", type: "video" as const, name: "参考视频 1" },
        { id: "reference_audio_1", node: "48", input: "audio", type: "audio" as const, name: "参考音频 1" },
    ];

    const prepared = removeEmptyMediaNodes(graph, fields, {});
    assert.equal(prepared["49"], undefined);
    assert.equal(prepared["27"], undefined);
    assert.equal(prepared["48"], undefined);
    assert.deepEqual((prepared["265"] as { inputs: Record<string, unknown> }).inputs, {
        prompt: "test",
        "ref_images.ref_image_0": ["51", 0],
    });
    assert.ok(prepared["364"]);
    assert.doesNotThrow(() => validatePromptGraph(prepared));
});

test("Viggle Remake 缺 ref_2..ref_4 时保留 RemakeConditioning 并断开空槽", () => {
    const graph = {
        "1": { class_type: "LoadImage", inputs: { image: "ref1.png" } },
        "2": { class_type: "LoadImage", inputs: { image: "" } },
        "10": { class_type: "VHS_LoadVideo", inputs: { video: "source.mp4" } },
        "6": {
            class_type: "RemakeConditioning",
            inputs: {
                source: ["10", 0],
                audio: ["10", 2],
                prompt: "test",
                ref_1: ["1", 0],
                ref_2: ["2", 0],
            },
        },
        "14": { class_type: "VAEDecode", inputs: { samples: ["6", 1] } },
        "17": { class_type: "SaveVideo", inputs: { video: ["14", 0] } },
    };
    const fields = [
        { id: "ref_1", node: "1", input: "image", name: "参考图 1", type: "image" as const, required: true },
        { id: "ref_2", node: "2", input: "image", name: "参考图 2", type: "image" as const },
        { id: "source", node: "10", input: "video", name: "源视频", type: "video" as const, required: true },
    ];
    const prepared = removeEmptyMediaNodes(graph as any, fields, {});
    assert.equal(prepared["2"], undefined, "空参考图加载器应被剪掉");
    assert.ok(prepared["6"], "RemakeConditioning 不能因可选参考缺失被级联删除");
    assert.deepEqual((prepared["6"] as { inputs: Record<string, unknown> }).inputs, {
        source: ["10", 0],
        audio: ["10", 2],
        prompt: "test",
        ref_1: ["1", 0],
    });
    assert.ok(prepared["17"]);
    assert.doesNotThrow(() => validatePromptGraph(prepared));
});

test("必选参考图缺失时仍然报错，不会静默跑空槽", () => {
    const graph = {
        "51": { class_type: "LoadImage", inputs: { image: null } },
        "265": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { "ref_images.ref_image_0": ["51", 0] } },
        "364": { class_type: "VHS_VideoCombine", inputs: { images: ["265", 0] } },
    };
    const fields = [{ id: "reference_image_1", node: "51", input: "image", type: "image" as const, name: "参考图 1", required: true }];
    assert.throws(() => removeEmptyMediaNodes(graph, fields, {}), /必选媒体/);
});

test("空音频接到非可选输入时保留加载器，交回 ComfyUI 报缺失输入", () => {
    const graph = {
        "1": { class_type: "LoadImage", inputs: { image: "first.png" } },
        "48": { class_type: "LoadAudio", inputs: { audio: null } },
        "364": { class_type: "VHS_VideoCombine", inputs: { images: ["1", 0], audio: ["48", 0] } },
    };
    const fields = [{ id: "reference_audio_1", node: "48", input: "audio", type: "audio" as const, name: "参考音频 1" }];
    const prepared = removeEmptyMediaNodes(graph, fields, {});
    assert.ok(prepared["48"]);
    assert.ok(prepared["364"]);
});

test("展开流 Sigma：空白回退、非法序列报错、科学计数归一化、多消费者改接、无 fallback 不误伤", () => {
    const graph = () => ({
        nf_scheduler: { class_type: "BasicScheduler", inputs: { steps: 8 } },
        nf_sigma_custom: { class_type: "ManualSigmas", inputs: { sigmas: "" }, _meta: { fallbackSigmaLink: ["nf_scheduler", 0] } },
        nf_sample: { class_type: "SamplerCustomAdvanced", inputs: { sigmas: ["nf_sigma_custom", 0] } },
        nf_sample_2: { class_type: "SamplerCustomAdvanced", inputs: { sigmas: ["nf_sigma_custom", 0] } },
    });
    const whitespace = injectParams(graph(), { nf_sigma_custom: { sigmas: "   \n " } });
    resolveOptionalManualSigmas(whitespace);
    assert.equal(Object.hasOwn(whitespace, "nf_sigma_custom"), false);
    assert.deepEqual(whitespace.nf_sample.inputs.sigmas, ["nf_scheduler", 0]);
    assert.deepEqual(whitespace.nf_sample_2.inputs.sigmas, ["nf_scheduler", 0], "所有消费者都要改接");

    for (const bad of ["0", "abc", "1, 0.5"]) {
        const value = injectParams(graph(), { nf_sigma_custom: { sigmas: bad } });
        assert.throws(() => resolveOptionalManualSigmas(value), bad === "1, 0.5" ? /必须以 0 结尾/ : /至少要两个数值/);
    }

    const scientific = injectParams(graph(), { nf_sigma_custom: { sigmas: "1e0, 5e-1, 0" } });
    resolveOptionalManualSigmas(scientific);
    assert.equal((scientific.nf_sigma_custom as any).inputs.sigmas, "1, 0.5, 0");
    assert.deepEqual((scientific.nf_sample.inputs.sigmas), ["nf_sigma_custom", 0], "填写时消费者保持指向手动节点");

    const noFallback = { nf_sigma_custom: { class_type: "ManualSigmas", inputs: { sigmas: "" } } } as any;
    resolveOptionalManualSigmas(noFallback);
    assert.equal(Object.hasOwn(noFallback, "nf_sigma_custom"), true, "没有 fallback 元数据的节点不应被剪掉");
});

test("放大/图生图缺参考图：SaveImage 的 images 被清掉时提前报错，不再让 ComfyUI 回原始 400", () => {
    // 复现 seevr图像放大 / 图生四视图：没有提供图片 → LoadImage 被剪 →
    // removeEmptyMediaNodes 第 3 步删掉 SaveImage.inputs.images。
    const full = {
        "6": { class_type: "LoadImage", inputs: { image: null } },
        "2": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x" } },
        "3": { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["2", 0], image: ["6", 0] } },
        "1": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "out" } },
    };
    const fields = [{ id: "img", node: "6", input: "image", type: "image" as const, name: "Image" }];
    const prepared = removeEmptyMediaNodes(full, fields, { img: null });

    assert.equal(prepared["6"], undefined, "空 LoadImage 应被剪掉");
    assert.equal(Object.hasOwn((prepared["1"] as any).inputs, "images"), false, "SaveImage.images 被清理");
    // 旧校验只看悬空引用/有无输出节点，会放行 → ComfyUI 400 Required input is missing: images
    assert.doesNotThrow(() => validatePromptGraph(prepared));
    // 传入裁剪前的图后，新增的第 3 步能识别「输出节点丢了必填输入键」
    assert.throws(
        () => validatePromptGraph(prepared, full),
        /输出节点缺少输入.*节点 1 \(SaveImage\) 的输入 images/,
    );
});

test("空视频参考：悬空的 GetVideoComponents 及其 ref_videos 连线被清理，正常组件不受影响", () => {
    const graph: Record<string, any> = {
        nf_video_parts_0: { class_type: "GetVideoComponents", inputs: { video: ["nf_video_0", 0] } },
        nf_video_parts_1: { class_type: "GetVideoComponents", inputs: { video: ["nf_video_1", 0] } },
        nf_video_2: { class_type: "LoadVideo", inputs: { file: "ok.mp4" } },
        nf_video_parts_2: { class_type: "GetVideoComponents", inputs: { video: ["nf_video_2", 0] } },
        nf_ref: { class_type: "MiniMaxH3ReferenceToVideo", inputs: {
            "ref_videos.ref_video_0": ["nf_video_parts_0", 0],
            "ref_video_audios.ref_video_audio_0": ["nf_video_parts_0", 1],
            "ref_videos.ref_video_2": ["nf_video_parts_2", 0],
        } },
    };
    detachDanglingVideoComponents(graph);
    // 悬空的两个组件被删；有真实 LoadVideo 的组件保留。
    assert.equal(Object.hasOwn(graph, "nf_video_parts_0"), false);
    assert.equal(Object.hasOwn(graph, "nf_video_parts_1"), false);
    assert.equal(Object.hasOwn(graph, "nf_video_parts_2"), true);
    // 指向悬空组件的连线被摘掉，有效组件的连线保留。
    assert.equal(Object.hasOwn(graph.nf_ref.inputs, "ref_videos.ref_video_0"), false);
    assert.equal(Object.hasOwn(graph.nf_ref.inputs, "ref_video_audios.ref_video_audio_0"), false);
    assert.deepEqual(graph.nf_ref.inputs["ref_videos.ref_video_2"], ["nf_video_parts_2", 0]);
});

const h3SingleRefGraph = () => ({
    "60": { class_type: "LoadImage", inputs: { image: "first.png" } },
    "72": { class_type: "LoadImage", inputs: { image: "" } },
    "189": { class_type: "easy int", inputs: { value: 2 } },
    "12": { class_type: "MiniMaxH3ImageToVideo", inputs: { prompt: "t2v" } },
    "120": { class_type: "MiniMaxH3ImageToVideo", inputs: { first_frame: ["60", 0], last_frame: ["72", 0] } },
    "121": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { "ref_images.ref_image_0": ["60", 0], "ref_images.ref_image_1": ["72", 0] } },
    "176": { class_type: "easy anythingIndexSwitch", inputs: { index: ["189", 0], value0: ["12", 0], value1: ["120", 1], value2: ["121", 1], value3: ["121", 1] } },
    "177": { class_type: "easy anythingIndexSwitch", inputs: { index: ["189", 0], value0: ["12", 0], value1: ["120", 0], value2: ["121", 0], value3: ["121", 0] } },
    "200": { class_type: "KSampler", inputs: { latent: ["177", 0], positive: ["176", 0] } },
    "201": { class_type: "VAEDecode", inputs: { samples: ["200", 0] } },
    "268": { class_type: "VHS_VideoCombine", inputs: { images: ["201", 0] } },
});
const h3SingleRefFields = [
    { id: "image_1", node: "60", input: "image", type: "image" as const, name: "首帧图" },
    { id: "image_2", node: "72", input: "image", type: "image" as const, name: "尾帧图" },
];

test("单参考：尾帧缺失不级联删首尾帧节点与 anythingIndexSwitch，VideoCombine 仍在", () => {
    const prepared = removeEmptyMediaNodes(h3SingleRefGraph(), h3SingleRefFields, {});
    assert.equal(prepared["72"], undefined, "空尾帧 LoadImage 应被剪掉");
    assert.deepEqual((prepared["120"] as any).inputs, { first_frame: ["60", 0] }, "仅断开 last_frame，不删 120");
    assert.ok(prepared["176"], "未选分支被删/断连不能拖死开关 176");
    assert.ok(prepared["177"], "未选分支被删/断连不能拖死开关 177");
    assert.deepEqual((prepared["176"] as any).inputs.value1, ["120", 1], "120 存活时未选分支连线保留");
    assert.ok(prepared["268"], "VHS_VideoCombine 必须保留");
    assert.doesNotThrow(() => validatePromptGraph(prepared));
});

test("anythingIndexSwitch 仅未选分支缺失（120 被其必填输入拖删）时开关仍存活", () => {
    // 120 的 clip 必填输入指向被剪的空 LoadImage -> 120 应被级联删；index=2 选 value2(121)，开关须存活。
    const graph: Record<string, any> = h3SingleRefGraph();
    graph["72"].inputs.image = "tail.png";
    graph["55"] = { class_type: "LoadImage", inputs: { image: "" } };
    graph["120"].inputs.clip = ["55", 0];
    const fields = [...h3SingleRefFields, { id: "clip_ref", node: "55", input: "image", type: "image" as const, name: "clip 图" }];
    const prepared = removeEmptyMediaNodes(graph, fields, {});
    assert.equal(prepared["120"], undefined, "必填 clip 悬空应把 120 级联删掉（不得放水）");
    assert.ok(prepared["176"] && prepared["177"], "index=2 未选 value1，被删不拖死开关");
    assert.ok(prepared["268"]);
    assert.doesNotThrow(() => validatePromptGraph(prepared));
});

test("真必需输入悬空仍被判失败：index 选中分支被删时开关与输出链被删，validate 报错", () => {
    const graph: Record<string, any> = h3SingleRefGraph();
    graph["189"].inputs.value = 1; // 选中 value1 = 120
    graph["55"] = { class_type: "LoadImage", inputs: { image: "" } };
    graph["120"].inputs.clip = ["55", 0];
    const fields = [...h3SingleRefFields, { id: "clip_ref", node: "55", input: "image", type: "image" as const, name: "clip 图" }];
    const prepared = removeEmptyMediaNodes(graph, fields, {});
    assert.equal(prepared["120"], undefined);
    assert.equal(prepared["176"], undefined, "选中分支被删，开关应被级联删");
    assert.throws(() => validatePromptGraph(prepared), /没有任何媒体输出节点/);
});

test("真必需输入悬空仍被判失败：采样器 latent 指向不存在节点", () => {
    const prepared = removeEmptyMediaNodes(h3SingleRefGraph(), h3SingleRefFields, {});
    const broken = JSON.parse(JSON.stringify(prepared));
    broken["200"].inputs.latent = ["999", 0];
    assert.throws(() => validatePromptGraph(broken), /未满足的依赖.*999|节点 200/);
    // 输出节点 images 必填键被真正删掉（非可选豁免范围）也须失败
    const noImages = JSON.parse(JSON.stringify(prepared));
    delete noImages["268"].inputs.images;
    assert.throws(() => validatePromptGraph(noImages, h3SingleRefGraph()), /输出节点缺少输入.*images/);
});

test("干跑校验：缺失节点、缺必填输入、非法下拉值都会报出来，媒体槽和连线不误报", () => {
    const graph: Record<string, unknown> = {
        a: { class_type: "Loader", inputs: { model: "missing.safetensors", media: "fresh-upload.png", link: ["b", 0] } },
        b: { class_type: "UnknownNode", inputs: {} },
        c: { class_type: "Sink", inputs: {} },
    };
    const objectInfo = new Map<string, any>([
        ["Loader", { input: { required: { model: [["ok.safetensors"]], media: [["old.png"]] }, optional: { link: ["IMAGE"] } } }],
        ["UnknownNode", null],
        ["Sink", { input: { required: { images: ["IMAGE"] } } }],
    ]);
    const issues = comfyGraphIssues(graph, objectInfo, new Set(["a.media"]));
    assert.deepEqual(issues, [
        "节点 a（Loader）的「model」值不在 ComfyUI 可选范围内：missing.safetensors",
        "ComfyUI 没有注册节点 UnknownNode（节点 b）",
        "节点 c（Sink）缺少必填输入「images」",
    ]);
    assert.deepEqual(comboChoicesOf(["COMBO", { options: ["x", "y"] }]), ["x", "y"]);
    assert.deepEqual(comboChoicesOf([["x"]]), ["x"]);
    assert.equal(comboChoicesOf("INT"), null);
});
