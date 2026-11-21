# 加速 / 热加载能力调研笔记（comfyui2api）

调研范围：`E:/无限画布/Infinite-Canvas-MCP/comfyui2api`（git submodule，61 个未提交修改）。
本次**只读**：未改 `src/`、未改任何已有文件、未执行 git 写操作；仅新增本文档。
所有结论均来自实际读取的代码/文件并给出 `path:行号`；查不到明确写「未发现」。

---

## 1. 现有「2.1文生图-加速开关」的加速开关

### 1.1 开关在哪：真实 node / input / 选项值

| 项 | 值 | 证据 |
|---|---|---|
| 字段 id | `f_1792051243703_p1oc` | `workflows/custom/2.1文生图-加速开关 (1).json.config.json:8` |
| 节点 | `27` | 同上 `:9` |
| 输入 | `value` | 同上 `:10` |
| 显示名 | `加速` | 同上 `:11` |
| 类型 | `boolean` | 同上 `:12` |
| 默认值 | `true` | 同上 `:13` |
| 角色 | `null`（未绑定任何标准角色） | 同上 `:14` |
| 图里节点类型 | `PrimitiveBoolean`，`inputs.value = false`，标题「加速模式开关（开=加速）」 | `workflows/custom/2.1文生图-加速开关 (1).json:258-266` |

注意：图文件里 `value` 默认 `false`，旁挂 config 里字段默认 `true`；运行时以字段默认值为准（执行器注入），两处不一致属现状，不是本次调研要改的内容。

**选项值**：当前只有布尔二态 `true / false`（开=加速、关=不加速）。`config` 中该字段没有 `options` 数组（`...json.config.json:107-114`），图里是 `PrimitiveBoolean`（只能 TRUE/FALSE）。
**未发现**「低 / 中 / 高」「低档 / 中档 / 高档」「损失质量 / 二倍加速」等三档或定量选项：在加速开关自己的 `.json`/`.json.config.json` 里没有；全仓 `低档|中档|高档|二倍加速` 也无命中（`无损` 的命中全部在无关 H3 长视频工作流里，与文生图加速开关无关）。任务背景描述的「低/中/高档、低档质量无损、二倍加速约 30 秒」在仓库中**尚未存在**，属于新需求。

### 1.2 这个布尔开关实际控制什么

节点 `27` 同时驱动 3 个 `ComfySwitchNode`（二选一开关）：

- `32`「切换」：`switch ← 27`；`on_false = 19`、`on_true = 26`（`...json:303-321`）
- `33`「切换」：`switch ← 27`；`on_false = 28`、`on_true = 29`（`...json:323-341`）
- `34`「切换」：`switch ← 27`；`on_false = 30`、`on_true = 31`（`...json:343-...`）

两条分支的实际内容：

| 通道 | `on_false`（不加速） | `on_true`（加速） | 证据 |
|---|---|---|---|
| 模型 | 节点 `19` `UNETLoader`：`qwen_image_2.1_int8_convrot.safetensors` | 节点 `26` `LoraLoaderModelOnly`：`Qwen-Image-2.1-viggle-turbo-4step-lora-r64.safetensors`、`strength_model=1`、底模来自 `19`（即在原 UNET 上叠加 4 步 turbo LoRA） | `...json:192-199`、`:244-253` |
| 步数 | 节点 `28` `PrimitiveInt value=30` | 节点 `29` `PrimitiveInt value=6` | `...json:267-274`、`:276-283` |
| CFG | 节点 `30` `PrimitiveFloat value=3` | 节点 `31` `PrimitiveFloat value=1` | `...json:285-292`、`:294-301` |

开关输出去向：节点 `24`（LoRA）`model ← 32`（`...json:216-224`）；`KSampler` 节点 `6` 的 `steps ← 33`、`cfg ← 34`（`...json:53-64`）。

结论：加速 = 单个布尔位，打开后切到「4 步 turbo LoRA + 6 步 + CFG 1」，关闭为「原 UNET + 30 步 + CFG 3」。要做成低/中/高三档，**不是只改字段能完成**：图里需要把 `PrimitiveBoolean` 换成多选控件，`ComfySwitchNode` 换成三路选择（或级联），并为每档补齐各自的加速 LoRA / 步数 / CFG 常量节点。

### 1.3 已经存在的「自定义参数」旁路（非标准参数）

`src/server/openai-mapping.ts:72-85` 的 `coerce()` 已支持 `field.type === "boolean"`，把 `true/false`、`"true"/"1"/1`、`"false"/"0"/0` 归一。
`src/server/openai-mapping.ts:87-103` 的 `customParamValues()` 提供三通道：`overrides`（`9.seed:42` 节点级）、`params`（按字段 id/显示名/input 键）、未知顶层键（SDK `extra_body` 摊平），只写已存在字段，命中不了进 `ignored`。
`src/server/openai-params.test.ts:20,44-55` 用虚构字段 `f_accel`（node 27 / input value / name 加速 / type boolean）实测：顶层 `加速:true` 与 `params:{加速:0}` 都能落到 `f_accel`（后者被 coerce 成 `false`）。
即：**当前不绑定任何 role，也能用 `params:{"加速":true}` 或顶层 `加速:true` 驱动开关**；但这是「自定义参数」通道，不是 OpenAI 标准参数。

---

## 2. 模型释放 / 加载：是否已有「热加载 / 常驻」能力

检索范围：`src/comfyui/` 全目录（另补 `src/workflows/executor.ts`、`src/server/settings-api.ts`、`src/vendor/h3/node-factory.ts`），关键词 `/free`、`/unload`、`release`、`model`、`cache`、`instances`、`bridge`、`preload`、`warm`、`resident`、`常驻`、`hotload`。

### 2.1 所有真正会释放模型的入口

都落到同一个 ComfyUI HTTP 调用：`POST {comfyUrl}/free`，body `{unload_models:true, free_memory:true}`：

1. `src/comfyui/workflow-switch.ts:5-29` `submit(url, key, ...)` —— 提交前**仅当工作流 key 变化**才 `/free`（`:10-21`）；首次提交、以及同一 key 重复提交都**不** `/free`。调用方：
   - 自定义工作流：`src/workflows/executor.ts:1487` 用 key `workflow:${workflowName}`；
   - 内置预设：`src/comfyui/bridge.ts:766` 用 key `preset:${preset}`。
2. `src/comfyui/workflow-switch.ts:40-63` `releaseIfIdle()` —— 显式释放；先查 `/queue`，`queue_running` / `queue_pending` 都空才 `/free`（`:45-56`）。
3. `src/comfyui/bridge.ts:595-609` `releaseComfyModels()` —— 内置 H3 预设任务结束后的 `/free`（调用点 `bridge.ts:575-587`）。
4. `src/workflows/executor.ts:1226-1241` `releaseAfterRun()` —— 自定义工作流任务结束后的释放，**有开关**：`if (!this.bridge.releaseBeforeRepeat()) return;`（`:1234`）；成功路径 `:1142`、失败路径 `:1184` 都调它。

### 2.2 控制释放的旋钮（默认值）

- `comfyui.releaseBeforeRepeat`：读 `src/comfyui/bridge.ts:214-225`（`settings.get(...) === true`，注释明确「默认关闭」）；写与设置页白名单 `src/server/settings-api.ts:20,34,104-107`。`runtime_settings` 里没有该 key 时即 `false`。
- `keepModelCache`（仅内置 H3 预设）：`src/comfyui/bridge.ts:564,575-587`；默认 `false`，见 `src/vendor/h3/node-factory.ts:34-36`（注释：「默认不保留跨任务模型缓存」「连续多段作业由用户在面板显式开启」）。打开后不调 `releaseComfyModels`，并通过南风「释放」节点只脱钩条件链、保留条件缓存（`bridge.ts:1736-1818`、`:1900-1902`、`:1939-1945`）。

### 2.3 确切结论

**部分具备（不是一等公民「热加载」能力）。**

- 有：自定义工作流**同一工作流重复提交默认不会被引擎 `/free`**（`workflow-switch.ts:10-21`），模型靠 ComfyUI 自身缓存驻留；`releaseBeforeRepeat` 默认关闭（`bridge.ts:214-219`），所以默认情况下**不是每次提交都释放模型**。内置 H3 另有显式 `keepModelCache`（默认关）实现连续生成模式常驻。
- 没有：**未发现**专门的预加载 / 预热 / 常驻池模块，也没有按工作流指定「保持已加载」的白名单或 API；`src/comfyui/` 下 `instances.ts` 只做实例相关，未出现 model/free/unload/cache 逻辑（grep 无命中）。`preload/warm/热点预热` 等关键词仅命中无关注释（如 `bridge.ts:394` 回捞「不重新加载模型」、`node-factory.ts:34` 显存注释）。
- 失效条件：切到**不同**工作流会 `/free`（`workflow-switch.ts:10-21`）；把 `comfyui.releaseBeforeRepeat` 打开后每次任务结束都 `/free`（`executor.ts:1142,1184,1233-1240`）；显存压力下 ComfyUI 自身仍可能驱逐缓存——仓库里没有「保证不被驱逐」的机制。

---

## 3. 把加速做成 OpenAI 标准参数：ROLE_SPECS 够不够

### 3.1 现状

- `src/workflows/standard-fields.ts:10-17` `STANDARD_ROLES` 共 21 个角色；**没有** `accel` / `acceleration` / `speed_level` / `加速` 之类角色。
- `src/workflows/standard-fields.ts:34-64` `ROLE_SPECS: Record<StandardRole, RoleSpec>`：新增角色必须同时改 `STANDARD_ROLES` 与 `ROLE_SPECS`（类型约束），建议同步 `TOKEN_HINTS`（`:67-89`）。
- 相关但都不合适的现成角色：
  - `steps`（`:42`，openai:`steps`）、`cfg`（`:43`，openai:`cfg`）—— 是被加速开关间接改写的底层值，不是档位本身。
  - `speed`（`:49`，openai:`speed`，提示「speed|语速」）—— 语义是语音语速；`src/server/standard-params.ts:227` 把它按数值走 `request.speed`，与「低/中/高」档位不符。
  - `quality`（`:51-59`，dropdown，openai:`quality`，hints `/quality|质量|超分模式|upscale.?mode/`，options 只认英文等级 `low|medium|high|ultra|standard|hd|draft`）—— 形态最接近「低/中/高」，但语义是画质而非加速，且识别规则无法命中中文「加速」字段；`src/server/standard-params.ts:69-77,252-257` 的 `QUALITY_ALIASES` 虽含 `高/中/低`，但只在 `role=quality` 存在时生效，不能替代加速角色。
- 当前加速字段 `type:"boolean"`（`...json.config.json:12`）；`ROLE_SPECS` 里**没有任何角色的 `types` 包含 `boolean`**（`:35-63` 全为 text/number/slider/dropdown/image/video/audio），所以即使启用启发式识别也绑不上；只有显式写 `role` 才可能被 `resolveRoleBindings` 认（`:181-194`，显式 role 优先，`STANDARD_ROLES.includes` 校验）。

### 3.2 缺什么

1. **新角色**：`STANDARD_ROLES` + `ROLE_SPECS`（建议 dropdown 类型，hints 含「加速|档位|accel」，options 正则覆盖「低/中/高」或「不开/低/中/高」）+ `TOKEN_HINTS`。
2. **翻译层**：`src/server/standard-params.ts:218-244`（numericParams）与 `:252-257`（enumParams）里没有加速分支；需要新增别名表（OpenAI 值 → 下拉项，仿 `QUALITY_ALIASES:69-77`）和 `put()` 分支，并决定 OpenAI 侧参数名（复用 `quality` 会语义混淆；复用 `speed` 会和语速撞；可能需要新参数名）。
3. **字段形态**：把 `f_1792051243703_p1oc` 由 boolean 改成 dropdown（带 3~4 个选项）并写 `role`；这是工作流配置改动，不是源码改动。
4. **图**：见 §1.2，`ComfySwitchNode` 二路开关不足以表达三档，需改图。
5. 自动获益处：`roleCoverage()`（`standard-fields.ts:199-223`）遍历 `STANDARD_ROLES` 生成 `standard_params.roles/supported/missing`，新增角色会自动出现在 `GET /v1/models/{id}` 和「试用」页的参数面板（面板由 `standard_params.roles` 驱动，见技能文档对 `PlaygroundPage.tsx` 的说明）；但仍需检查所有显式枚举角色的前端/统计代码（如 `web/src/api.ts` 类型、`web/src/pages/StatsPage.tsx` 参数筛选）是否需要同步。

---

## 4. 给主代理的落地建议步骤清单（本次均未改动）

### A. 加速三档本身（工作流侧）
1. `workflows/custom/2.1文生图-加速开关 (1).json`：把节点 `27` 从 `PrimitiveBoolean` 改为多选/整数选择器；把 `ComfySwitchNode 32/33/34` 改为三路选择（或级联二路）；为每档补齐加速 LoRA / steps / CFG 常量节点（现成基准：`26` 的 `Qwen-Image-2.1-viggle-turbo-4step-lora-r64.safetensors`、`29` 的 6 步、`31` 的 CFG 1，以及 `19/28/30` 的不加速分支）。
2. 同一工作流旁挂 config：字段 `f_1792051243703_p1oc` 由 `boolean` 改 `dropdown` + `options`（如 `["不开","低","中","高"]`）+ 写 `role`。注意运行时主存储是 DB：**用 `PUT /api/workflows/{name}/config` 写（整体覆盖 fields，先备份），不要直接改盘上 sidecar**，写完旁挂会同步。改图走 `PUT /api/workflows/{name}/workflow`。改完先等引擎稳定再入队长任务。

### B. 标准参数链路（src 侧，需主代理改）
3. `src/workflows/standard-fields.ts:10-17,34-64,67-89`：新增加速角色（三处：STANDARD_ROLES、ROLE_SPECS、TOKEN_HINTS）。
4. `src/server/standard-params.ts:69-77,218-244,252-257`：新增别名表与翻译分支；确定 OpenAI 参数名与 `openai_param` 映射。
5. `src/contracts.ts` 的 `WorkflowFieldType`：若新增字段类型才需要改；现成 `dropdown` 可用，预计无需改。
6. 前端枚举同步：检查 `web/src/api.ts`（标准参数/角色字符串类型）、`web/src/pages/StatsPage.tsx`（标准参数筛选）、`web/src/pages/PlaygroundPage.tsx`（参数面板，数据驱动但需复验新角色渲染）；`web/src/pages/home` 或画布侧若有能力表也要同步。

### C. 热加载（按需求强度选）
7. 仅要求「同一模型连续提交不重载」：现状已默认满足——保持 `comfyui.releaseBeforeRepeat = false`（`src/comfyui/bridge.ts:214-219`）、避免切换工作流（`src/comfyui/workflow-switch.ts:10-21`）、不要打开 H3 `keepModelCache` 之外的额外清理。无需改码，配置/操作约束即可。
8. 要求「显式保证常驻 / 预热」：目前**无此能力**，需新增机制。最小改法是给 `src/comfyui/workflow-switch.ts:5-29` 的 `submit()` 增加「粘性 key / 可配置跳过 `/free`」的分支，并在 `src/server/settings-api.ts:20` 的 `MISC_KEYS` 加对应 `runtime_settings` key（设置页、bridge 的 `releaseBeforeRepeat()` 同款形状）；若还要预热，需要在提交前增加主动加载权重的调用（仓库内未发现可复用实现，需新设计）。

### D. 验证（主代理执行）
9. 改 src 后 `npx tsc -p tsconfig.json` 重建 dist（serve 读 dist）；前端有改动再 `vite build`；整栈重启后 `curl :8300/health` 看 `stale:false`。
10. `POST /v1/images/generations {dry_run:true}`，用 `params:{"加速":"中"}`（或定下的标准参数名）看 `values[f_1792051243703_p1oc]` 落点是否为预期档位；`GET /v1/models/{id}` 看 `standard_params.supported` 是否出现新参数。
11. `npm test`（现有 `src/server/openai-params.test.ts`、`src/workflows/standard-fields` 相关用例回归）；热加载若要实测，连真 ComfyUI 看连续两次提交之间是否出现 `POST /free`（可查 ComfyUI 日志 / 抓包）。

---

## 5. 未发现清单（避免被推测误导）

- 未发现独立的 hot-load / 预加载 / 模型常驻池模块：未发现 `preload` / `warmup` / `hotload` 的实现，`src/comfyui/` 下无相关文件。
- 未发现按工作流配置「保持加载」或白名单的接口；`workflow-switch.ts` 只按 key 变化决定 `/free`。
- 未发现加速档位（低/中/高）在加速开关工作流或源码中的定义；加速字段绑定 role 为 `null`。
- 未发现 `ROLE_SPECS` 中有接受 `boolean` 类型的角色，故当前 boolean 加速字段无法被标准角色识别。

---

## 落地结论（主代理实测）

- **热加载：已具备，无需新增。** `releaseBeforeRepeat` 仅当 `settings.get("comfyui.releaseBeforeRepeat") === true` 才释放（bridge.ts:219），默认未设置即 false → 同一工作流重复提交不释放模型，等同热加载。引擎当前未设置该键，故默认热加载生效。
- **加速：已通过质量三档落地。** 快速档 `Qwen生图-快速` = 加速开关 true（turbo 6 步），质量档 `Qwen生图-质量` = 加速 false（全量 30 步）；两档已注册到引擎并接入画布 `engine-local` 渠道，dry_run 确认 `加速` 字段被 params 覆盖生效。
- **视频里的「低/中/高加速三档」做不出**：底座工作流 `2.1文生图-加速开关` 的加速字段是 boolean 二态（节点 27 PrimitiveBoolean），图内没有低/中/高定义；要做真正的三档需改工作流图增加三路分支 + 新标准角色，属于产品边界，未实现。
