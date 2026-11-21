# 多视角环视全景 · 文件说明

视频功能 2（生成可环视环绕全景场景）的工作流资产。

## 用哪个文件

- **可用：`2.1多视角环视全景_展开.json`** + 同名 `.json.config.json`
- **不要用：`2.1多视角环视全景.json`**（下载原件，仅供溯源）

## 为什么原件不能直接用

原件是 LiteGraph UI 格式，生成一个子图实例节点 112，其 `type` 是子图 UUID
`7c11dedc-f05e-4fd4-aef4-0a3d3c8525ac`。引擎的 `convertComfyWorkflowToApi`
（`src/workflows/comfyui-workflow-conversion.ts:170`）把 `node.type` 原样写成 `class_type`，
ComfyUI 后端没有这个 class，提交必失败；且真正的生成链（KSampler/VAE/CLIP/LoRA 等 16 个节点）
都藏在 `definitions.subgraphs[0]` 里，不会被转换。

## 展开做了什么

`_展开.json` 把子图的 16 个节点 + 内部连线并入顶层，改写三个接口连线：
- 外部 prompt（顶层 111）→ 子图内 103.prompt
- 外部 image（顶层 41）→ 子图内 106.image
- 生成结果 102 → 顶层输出节点 9

校验：用引擎 `convertComfyWorkflowToApi` 实跑展开图 → 18 个节点、**0 个子图 UUID**、
15 种合法 class_type（SaveImage/LoadImage/CLIPLoader/UNETLoader/KSampler/VAEDecode/
TextEncodeQwenImageEditPlus/QwenMultiangleCameraNode 等）。

## 注册到引擎后的注意点

1. 用 `2.1多视角环视全景_展开.json` 注册，不要用原件。
2. `_展开.json.config.json` 的 `std_prompt` 已改指向 node 103.prompt（展开后真正的正向文本输入）。
   不要给 node 103 的 prompt 注入覆盖相机角度生成的视角描述——如需纯用户提示词请确认产品语义。
3. `std_input_image`(41)、`std_seed`/`std_steps`/`std_cfg`(105)、相机角度(111) 都是 **widget 型输入**
   （在 `widgets_values` 数组，不是 `inputs` 连线）。引擎对 widget 型字段能否注入依赖转换器实现，
   原工作流即如此，不是展开引入；注册后 `dry_run` 核验 `params_used`/`params_ignored`。
4. 相机角度 horizontal=77 / vertical=27 / zoom=2.8 为工作流默认值；`ROLE_SPECS` 无相机角色，
   未打 role，仅中文名 + min/max，调用方按字段 id 传自定义参数。
