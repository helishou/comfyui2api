# 生图质量三档（快速 / 质量 / 极致）配置提案

> 状态：**调研 + 提案，非最终产品参数**。模型 id / name、步数、PE 档位都需用户确认后再写入 registry。
> 本次只新增本说明文档；未修改 `src/*.ts`、`registry.ts`、任何现有工作流或 config，未提交。

## 1. 调研依据（事实，均可在本仓库内核对）

### 1.1 registry 的多对多与 params 语义

- `src/models/registry.ts` 的 `EngineModelEntry`（约 59–83 行）：
  `workflows: string[]`（一个工作流可被多个模型共用）、
  `routing: Partial<Record<InputScenario,string>>`（text/single/multi）、
  `params?: Partial<Record<InputScenario,Record<string,unknown>>>`（按场景的字段覆盖）。
- `README.md`「模型目录（多对多）」（约 384–394 行）：明确「多个模型 → 同一工作流：同一张图做不同预设（换 seed / 尺寸 / 提示词模板），各自是独立模型 id」。因此三档 = 三个模型条目 + 参数覆盖，不需要新增工作流图。
- **registry 级 `params` 的键必须是字段 id**（config `fields[].id`）。依据调用链：`resolveModel()` 取 `model.params[scenario]` → `mergeModelParams()` 直接把它并入 `values`（`http.ts` 约 306、692 行）→ 执行器 `buildParams()` 按 `field.id in values` 取值（`executor.ts` 约 182 行）。显示名 / input 键是**请求级** `params`/`overrides` 的寻址写法（`resolveFieldSelector`，`openai-mapping.ts` 约 55–70 行），registry 级用显示名不会生效。
- 同理，请求级 `overrides: {"27.value": ...}` 也只会在 `config.fields` 里找 `node=27,input=value` 的字段，找不到就进 `params_ignored`，**不能直接写任意节点的输入**。

### 1.2 工作流 A：`2.1文生图-加速开关 (1)`（当前主流 Qwen2.1 文生图）

config：`workflows/custom/2.1文生图-加速开关 (1).json.config.json`（title：2.1文生图带加速）
工作流：`workflows/custom/2.1文生图-加速开关 (1).json`（ComfyUI API 格式）

暴露字段（9 个，含真实 id）：

| 名称 | 字段 id | 节点.输入 | 类型 | 默认 / 选项 |
|---|---|---|---|---|
| 加速 | `f_1792051243703_p1oc` | `27.value` | boolean | 默认 `true` |
| 增强方式（PE） | `f_1792051092856_g7i4` | `5.增强方式` | dropdown | `不增强 / 本地 / 本地官方PE / API`，默认 `本地官方PE` |
| 输出语言 | `f_1792051090412_i2d3` | `5.输出语言` | dropdown | `中文 / 英文` |
| 输入提示词 | `f_1792051098530_tj4x` | `5.输入提示词` | text | role=prompt |
| Aspect ratio | `f_1792051101236_ehmt` | `11.aspect_ratio` | dropdown | 8 个比例选项 |
| Template | `f_1792051139595_7we9` | `25.template` | dropdown | `柔光` 等，role=style |
| 光线 ×2 | `f_1792051109828_omqw` / `f_1792051120224_zpzf` | `24/23.strength_model` | slider | 0.65 / 0.55 |
| Megapixels | `f_1792158785162_1f4k` | `11.megapixels` | number | 1.5，范围 0–10，step 0.1 |

图内真实数值与分支（来自 API 图，非推测）：

- `加速 = true`（on_true 分支）：
  - steps = 节点 `29`（PrimitiveInt）= **6**；cfg = 节点 `31`（PrimitiveFloat）= **1.0**；
  - 模型走节点 `26`（`Qwen-Image-2.1-viggle-turbo-4step-lora-r64.safetensors`，strength 1，4 步 turbo LoRA）；
  - KSampler（节点 6）采样器 `res_2s` / `simple`。
- `加速 = false`（on_false 分支）：
  - steps = 节点 `28`（PrimitiveInt）= **30**；cfg = 节点 `30`（PrimitiveFloat）= **3.0**；
  - 模型走节点 `19`（`qwen_image_2.1_int8_convrot.safetensors` 全量 UNET）。
- 三路 `ComfySwitchNode`（节点 32/33/34）由节点 27 的布尔同时切换「模型 / 步数 / CFG」。
- **该工作流没有暴露 steps / seed / cfg 字段**：config `fields` 里不存在这三项。所以 registry params 只能拨「加速」开关在 6 步 / 30 步之间切换，不能直接写步数或固定 seed。

### 1.3 工作流 B：`Qwen Image 2.1 文生·图像编辑一体化（本机可用） (2)`

config：同名 `.json.config.json`（title 同上）；工作流为 ComfyUI UI 格式。

- 暴露字段（13 个）：`主图`（node 193，role=input_image）、`Image2`–`Image6`、
  `百万像素`（node 39，默认 2，范围 0–10）、`negative_prompt`（node 118）、`prompt`（node 22）、
  `比例`（node 39，含 `原始比例 / 1:1 / …`）、以及补齐标准字段加上的
  **`std_seed` / `std_steps` / `std_cfg`（均为 node 12，role=seed/steps/cfg）**。
- KSampler（节点 12）widget 现值：`seed=746237649349839`（randomize）、**`steps=30`**、**`cfg=1`**、`euler / simple`。
- `std_steps` / `std_seed` / `std_cfg` 在 config 里**没有 min/max/default**，因此「字段真实范围」只能以图内现值 30（steps）、1（cfg）为参考，不能从 config 读出可覆盖区间。
- PE 由节点 179 `QwenImagePromptOptimizer` 固化：
  `Qwen-Image-2.1-PE-T2I.Q5_K_M.gguf` / `Qwen-Image-2.1-PE-I2I.Q5_K_M.gguf`，模式 `自动`；
  **没有暴露「PE 强度 / 增强方式」选择字段**，无法用 params 调「更强 PE」。
- 该流是文生图 + 图像编辑一体化，带 `主图` 输入槽，更适合 single/multi 场景，不是纯文本快速档的理想底座。

## 2. 可行性结论

**三档共用一张工作流图 + 三个模型条目，可行；但「更高步数」和「更强 PE 的细粒度分档」受现有 config 暴露面限制。**

| 诉求 | 结论 | 依据 |
|---|---|---|
| 快速档 vs 质量档分开（6 步 turbo ↔ 30 步全模型） | ✅ 可行：拨 `加速` 布尔 | 两个值都是图内真实分支（节点 28/29/30/31/26/19） |
| PE 档位切换 | ✅ 可行（工作流 A 有 `增强方式` 字段）：`不增强 / 本地 / 本地官方PE / API` | 选项来自 config，真实存在 |
| 步数高于 30（极致档「更高步数」） | ⚠️ 受阻：工作流 A 的 30 步是节点 28 的 PrimitiveInt，无对应 field，registry params 和请求级 overrides 都覆盖不到；工作流 B 虽暴露 `std_steps`，但没有 PE 字段且需输入图 | 见 1.1 / 1.2 / 1.3 |
| 固定 seed | ⚠️ 工作流 A 无 seed 字段；工作流 B 有 `std_seed` 但 seed 在图中是 randomize | 见 1.2 / 1.3 |

若要真正实现「极致档 = 40/50 步 + 最强 PE」，需要额外授权动作之一（本次均不做）：
1. 给工作流 A 的 config 补一个 `steps` 字段（`补齐标准字段` 或手工），之后才能用 params 覆盖；
2. 复制一张工作流图并改步数（与「不必新增工作流图」的前提冲突）。

## 3. 三档建议配置（提案，非最终值）

统一绑定工作流：`2.1文生图-加速开关 (1).json`（即当前主流 Qwen2.1 文生图）。

| 档位 | 建议 model id | 建议 name | 绑定工作流 | params（键 = 字段 id，写在 text/single/multi 各场景） | 图谱实际效果 | 待确认 |
|---|---|---|---|---|---|---|
| 快速 | `qwen-image-2.1-fast` | Qwen生图-快速 | `2.1文生图-加速开关 (1).json` | `f_1792051243703_p1oc: true`；`f_1792051092856_g7i4: 不增强`（或 `本地`，**待定**） | 4 步 turbo LoRA，6 步 / cfg 1.0，PE 降至最低或本地 | 快速档 PE 是否修改（当前默认是 `本地官方PE`）；single/multi 场景是否开放 |
| 质量 | `qwen-image-2.1-quality` | Qwen生图-质量 | 同上 | `f_1792051243703_p1oc: false`；`f_1792051092856_g7i4: 本地官方PE` | 全量 UNET，30 步 / cfg 3.0，本地官方 PE | 30 步是否满足「质量档」，是否要达到更高步数（见第 2 节受阻项） |
| 极致 | `qwen-image-2.1-ultra` | Qwen生图-极致 | 同上 | `f_1792051243703_p1oc: false`；`f_1792051092856_g7i4: API`（或 `本地官方PE`，**待定**） | 全量 UNET，30 步 / cfg 3.0，PE 取最强档（API 需外部 key 与成本确认） | **更高步数值（40/50…）待定且当前无法用 params 落地**；PE 选 `API` 还是 `本地官方PE` |

> 模型 id / name 仅为建议，需用户拍板；`id` 若走 `POST /api/models` 由服务端生成（形如 `m-...`），无需手工指定。

### 已核实的真实数值（非编造）

- 6 步 / cfg 1.0：节点 29 / 31 的 PrimitiveInt/Float 现值（加速开）。
- 30 步 / cfg 3.0：节点 28 / 30 的 PrimitiveInt/Float 现值（加速关）。
- PE 选项：`不增强 / 本地 / 本地官方PE / API`（config 原样）。
- **待定数值**：快速档 PE 具体档位、极致档 PE 具体档位、极致档更高的步数（图内无此字段，不能给出）、三档固定 seed 值、三档 model id/name。

## 4. 供主代理写入 registry 的建议配置片段（JSON 示例）

`POST /api/models`（`createModel` 的 payload；不含自动生成的 `id`/`createdAt`/`updatedAt`）：

```json
[
  {
    "name": "Qwen生图-快速",
    "alias": "qwen-image-2.1-fast",
    "capability": "image",
    "workflows": ["2.1文生图-加速开关 (1).json"],
    "routing": {
      "text": "2.1文生图-加速开关 (1).json",
      "single": "__unsupported__",
      "multi": "__unsupported__"
    },
    "params": {
      "text": { "f_1792051243703_p1oc": true, "f_1792051092856_g7i4": "不增强" },
      "single": { "f_1792051243703_p1oc": true, "f_1792051092856_g7i4": "不增强" },
      "multi": { "f_1792051243703_p1oc": true, "f_1792051092856_g7i4": "不增强" }
    },
    "tags": ["qwen2.1", "image", "tier:fast"],
    "description": "提案：6 步 turbo LoRA + 低 PE。PE 档位待用户确认；当前默认值是 本地官方PE。"
  },
  {
    "name": "Qwen生图-质量",
    "alias": "qwen-image-2.1-quality",
    "capability": "image",
    "workflows": ["2.1文生图-加速开关 (1).json"],
    "routing": {
      "text": "2.1文生图-加速开关 (1).json",
      "single": "__unsupported__",
      "multi": "__unsupported__"
    },
    "params": {
      "text": { "f_1792051243703_p1oc": false, "f_1792051092856_g7i4": "本地官方PE" },
      "single": { "f_1792051243703_p1oc": false, "f_1792051092856_g7i4": "本地官方PE" },
      "multi": { "f_1792051243703_p1oc": false, "f_1792051092856_g7i4": "本地官方PE" }
    },
    "tags": ["qwen2.1", "image", "tier:quality"],
    "description": "提案：全量 UNET 30 步 / cfg 3.0 + 本地官方 PE。"
  },
  {
    "name": "Qwen生图-极致",
    "alias": "qwen-image-2.1-ultra",
    "capability": "image",
    "workflows": ["2.1文生图-加速开关 (1).json"],
    "routing": {
      "text": "2.1文生图-加速开关 (1).json",
      "single": "__unsupported__",
      "multi": "__unsupported__"
    },
    "params": {
      "text": { "f_1792051243703_p1oc": false, "f_1792051092856_g7i4": "API" },
      "single": { "f_1792051243703_p1oc": false, "f_1792051092856_g7i4": "API" },
      "multi": { "f_1792051243703_p1oc": false, "f_1792051092856_g7i4": "API" }
    },
    "tags": ["qwen2.1", "image", "tier:ultra"],
    "description": "提案：全量 UNET 30 步 / cfg 3.0 + API PE。更高步数待定且当前字段暴露面无法覆盖；API PE 需外部 key 与成本确认。"
  }
]
```

说明：

- `single`/`multi` 暂填 `__unsupported__`：工作流 A 没有图像输入字段（只有文本 PE 节点），是否接受参考图需用户确认；如确认接受，改为同一工作流名即可。
- 若直接写 registry（而非走 `/api/models`），每条还须补 `id`（唯一字符串）、`origin: "manual"`、`driver: "comfyui"`、`createdAt`/`updatedAt`（ISO 时间），且**不要改动任何已有条目**。
- 落地前建议用 `dry_run: true` 调 `/v1/images/generations` 核验 `params_used` / `params_ignored`，确认两个字段确实命中。
- 再次强调：`f_1792051092856_g7i4` 的具体档位、`f_1792051243703_p1oc` 之外的新增步数字段，以及三个 model id / name，均属待用户确认的产品参数。
