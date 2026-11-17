# comfyui2api

画布（Infinite Canvas）的执行引擎，从 `infinite-canvas-mcp` 单体里抽出来的独立包：ComfyUI 工作流执行、H3 潜空间/像素续写的身份与种子对齐、RunningHub 云执行、媒体归档。

**它与画布双向解耦**：画布不 import 本包，本包也不 import 画布的任何代码（含 `@basketikun/canvas-agent`）。两边只通过对外的 OpenAI 协议面通信——引擎是服务提供方，画布只是其中一个客户端。`npm install` + `npm test` 不需要画布仓库在场。

## 现在有什么

| 目录 | 内容 |
|---|---|
| `src/comfyui/` | ComfyUI HTTP/WS 客户端、H3 原生/展开工作流构建、任务生命周期、输出归档、多实例注册表、LoRA 目录、motion context、mt19937 |
| `src/runtime/` | RunningHub 云端客户端与 7 个图变换 helper、H3 执行队列、提交三态、媒体工具、视频拼接、三个 direct 客户端（图/视频/音频） |
| `src/workflows/` | WorkflowExecutor（UI→API 转换、字段默认与迁移、媒体上传、参数注入、图裁剪校验、执行与产物抢救）、工作流库、8 个纯图变换 |
| `src/canvas/` | 两个无状态契约（H3 执行合同、生成设置快照） |
| `src/vendor/` | 从画布侧复制过来的契约：RunningHub zod 契约、H3 参数归一化/画幅档位/节点默认值、`<channel>::<model>` 解析。逐字复制、不共享代码；H3 参数归一是**引擎侧唯一权威** |
| `workflows/` | 工作流 JSON 主目录（随仓库版本化）；每个工作流旁边的 `*.config.json` 是字段/角色/输出节点等配置旁挂 |

导出面见 `package.json` 的 `exports`，全部是子路径（`./comfyui/bridge`、`./runtime/runninghub`、`./workflows/executor` …）。

## 依赖注入（引擎不认识宿主）

引擎只依赖四个接口 + 目录注入，实现由宿主提供：

- `TaskStore` / `MediaStore` / `SettingStore` / `EnginePersistence`（`src/contracts.ts`）
- `setEngineDirs({ dataDir, mediaDir, mediaToolsDir })`（`src/dirs.ts`），或走 `COMFYUI2API_*` 环境变量（兼容 `INFINITE_CANVAS_*`），默认 `~/.comfyui2api`
- 工作流目录优先级：`COMFYUI2API_WORKFLOWS_DIR` > 仓库自带 `workflows/`（引擎 `serve` 进程或 `COMFYUI2API_REPO_WORKFLOWS=1` 时）> `<dataDir>/workflows`。测试与嵌入式宿主显式注入 `dataDir` 时永远用后者，避免写进版本库
- 配置持久化：SQLite 是运行时主存储，同时把配置写一份 `<workflow>.json.config.json` 旁挂文件；DB 里没有记录时（新机器/新克隆）从旁挂读回来
- 可选 `onTaskTerminal` 回写钩子；不传即无宿主回写

## 模型目录（多对多）

模型不是"工作流名的派生"，而是独立记录：`workflows[]` 可以绑多个工作流，`routing` 按输入场景
（`text` 纯文本 / `single` 单图 / `multi` 多图）分派，`params` 按场景给字段覆盖。

- **多个模型 → 同一工作流**：同一张图做不同预设（换 seed / 尺寸 / 提示词模板），各自是独立模型 id。
- **一个模型 → 多个工作流**：纯文本走 T2I，带图走 I2V，调用方只用一个模型名。
- 首次启动会按工作流补默认模型（`name` = 工作流名、全场景指向它），所以迁移前"拿工作流名当模型名"的
  调用方行为不变。
- 能力（image/video/audio）与输入槽从主工作流（`text` 路由）的输出节点和字段派生，只做展示。
- 管理面：`GET/POST /api/models`、`GET/PUT/DELETE /api/models/{id}`、`POST /api/models/{id}/duplicate`。

## 标准字段（OpenAI 标准参数）怎么落到节点上

OpenAI 的标准参数（`size` / `seed` / `steps` / `quality` / `voice` / `language` / `seconds` …）不是靠猜字段名，
而是靠**字段自带的标准角色**（`fields_json` 里每个字段的 `role`）：

| OpenAI 参数 | 可落的角色 | 值怎么翻译 |
| --- | --- | --- |
| `prompt` / `input` | `prompt` | 原文写入 |
| `negative_prompt` | `negative_prompt` | 原文写入 |
| `size: "1024x768"` | `width`+`height`（数值）→ `size_option`（分辨率下拉）→ `aspect_ratio`（比例下拉） | 精确命中 → 面积+比例最近 → `W:H` 折算比例如 `4:3 (Standard)` |
| `seed` / `steps` / `cfg_scale` / `guidance` / `fps` / `frames` | 同名角色 | 按字段 `min/max` 夹紧 |
| `seconds` | `duration` | 同时写引擎契约 `values.seconds`（执行器换帧数用） |
| `quality: "hd"` | `quality` | `hd→HIGH / standard→MEDIUM / low→LOW`（只认整项是等级词的选项） |
| `language: "zh"` | `language` | `zh→中文/ZH`、`en→英文/EN`… |
| `style: "vivid"` | `style` | `vivid→鲜艳`、`natural→自然` |
| `voice: "达妮娅"` | `voice` | 音色档案按包含匹配（`达妮娅 → 达妮娅.safetensors`） |
| `image` / `video` / `audio` | `input_image` / `input_video` / `input_audio` | 媒体槽按顺序填 |
| `output_format` / `background` / `moderation` / `user` | — | **明确不做**：引擎回传 ComfyUI 原始字节，不转码/不抠透明/不审图；`user` 只记日志 |

### 补齐缺失字段（从图里找）

很多工作流只暴露了 `Image` 一个字段，但图里其实有提示词/宽高/seed 这些输入，只是没露出来。
「补齐标准字段」（`POST /api/workflows/{name}/standard-fields/fill`）会从 API 格式图里补：

| 角色 | 怎么找 | 说明 |
| --- | --- | --- |
| `prompt` | 采样器 `positive` 连线指向的文本节点 | 靠连线判断正负，不靠节点名猜 |
| `negative_prompt` | 采样器 `negative` 连线指向的文本节点 | 没有就不补 |
| `width` / `height` | `Empty*LatentImage` 优先，其次 `ImageResize/Scale` | 出图尺寸优先于后处理缩放 |
| `seed` / `steps` / `cfg` | `KSampler*` 的 `seed/noise_seed`、`steps`、`cfg` | 字面量才补（连线输入填了也注入不进去） |
| `fps` | `VideoCombine/SaveVideo` 的 `frame_rate` | 只在这些节点上找，避免误当出图参数 |

纪律：已有的 `(node,input)` 不重复加、一个角色只补一个字段、拿不准就不补。

实测在本机 37 个工作流上补了 **19 个工作流 / 45 个字段**（「图生四视图」从 1 个字段变成 8 个：
输入图片·提示词·负面提示词·宽度·高度·随机种子·步数·CFG）。剩下的 6 个（姿态图生成、DLSS、FlashVSR、
moyou 自动色阶、seevr 放大、Topaz）图里压根没有文本输入，属于结构性缺失，不硬凑。

### 绑定与识别

- 字段页签新增「标准角色」列：人可以直接给字段挂角色，改完保存即生效；
- 「自动识别标准字段」按钮：token + 选项形态双重识别（`Text1→prompt`、「画面比例」带 `1:1` 选项→`aspect_ratio`、
  `Resolution` 带 `1024x768` 选项→`size_option`、`音色…`下拉→`voice`），一键落库；
- 绑定**存在字段上**，同步/导入带回来的新字段按 `node+input` 认领旧角色，一次同步不会把映射抹掉；
- 页签右侧实时显示覆盖率：`标准参数：prompt / size / language / style；缺 seed / steps / …`。

### 发现与回执

`GET /v1/models/{id}` → `standard_params.{supported, missing, roles}`：这个模型到底能吃哪些标准参数。
任何一次生成响应都带 `standard_mapped`（参数→字段）与 `standard_unsupported`（吃不下 + 原因）。
`dry_run: true` 在图片/视频/音频三个端点都支持，先验映射再烧显卡。

## 自定义参数怎么走 OpenAI 协议

OpenAI 协议本身不拦额外字段：`/v1/images/generations` 收的是自由 JSON，SDK 的 `extra_body` 就是把键摊到 body 顶层。
所以「自定义参数暴露不出来」是个误判——**缺的是寻址规则，不是协议通道**。引擎给了三条（参考 Comfyui2api 的 overrides/params 设计）：

```jsonc
POST /v1/images/generations
{
  "model": "2.1",
  "prompt": "一只猫",

  // ① 未知顶层键：写字段 id / 显示名 / 图里的 input 键都行（extra_body 就是这一层）
  "加速": true,

  // ② params：显式点名，键同上；同名 input 命中多个节点时全改
  "params": { "Template": "测试模板", "strength_model": 0.8 },

  // ③ overrides：节点级，`节点id.输入名`，跨工作流通用、语义最准
  "overrides": { "11.megapixels": 2 }
}
```

优先级：`overrides` > `params` > `fields` > 未知顶层键 > 标准别名（`size`/`seed`/`steps`/`seconds`）。
落不到任何字段的键**不报错、也不瞎塞**，进 `params_ignored` 明确告诉你。

响应里带回执，别靠猜：

```jsonc
{
  "data": [...],
  "params_used":    [{ "key": "overrides.11.megapixels", "field": "f_1792158785162_1f4k", "via": "overrides" }],
  "params_ignored": ["Seed"]            // 这个工作流没有 seed 字段，直说
}
```

**调参前先预演**（不跑图、不吃显存）：

```jsonc
POST /v1/images/generations  { "model": "2.1", "prompt": "猫", "dry_run": true, "params": { "加速": true } }
→ { "object": "params_preview", "values": { "f_1792051098530_tj4x": "猫", "f_1792051243703_p1oc": true }, ... }
```

**让客户端知道能传什么**：`GET /v1/models/{id}` 现在返回

- `parameter_spec[]`：每个字段的 `id / name / type / default / node / input`，外加 `address{field,name,input,node_input}` 四种寻址写法；
- `standard_aliases`：`prompt / width / height / seed / steps / duration` 各自落到哪个字段（`null` = 这个工作流没有该能力）。

自建前端照着 `parameter_spec` 渲染表单即可；成品客户端（LobeChat / Cherry Studio 等）只认标准字段，
这时候要么用 `params` 手填，要么直接用引擎自带的工作流页——那一页本来就是全参数表单。

## OpenAI 协议符合度

用官方 `openai` Python SDK（2.24.0）对着引擎逐项跑过（脚本：`scripts/openai-compliance.py`，起假 ComfyUI，全程只走 HTTP）：

| 调用 | 结果 | 说明 |
| --- | --- | --- |
| `models.list()` | ✅ | `object=model`、`owned_by=comfyui2api` |
| `models.retrieve(id)` | ✅ | Model 必备三字段齐全，同时保留 `fields` 等业务扩展 |
| `images.generate(...)` | ✅ | 返回 `created` + `data[].url`，另带 `task_id` |
| `images.generate(response_format="b64_json")` | ✅ | 直接从媒体库读字节转 base64，不再只给 URL |
| `images.generate(n=2)` | ✅ | 真的再跑一次图（不是静默少给）；`n>4` → `400 n_too_large` |
| `images.edit(...)` | ✅ | multipart `image` / `mask` 全收 |
| `audio.speech.create(...)` | ✅ | 返回二进制音频 |
| `videos.create / retrieve` | ✅ | 状态按 OpenAI 词表映射：`queued / in_progress / completed / failed` |
| `videos.download_content(id)` | ✅ | `GET /v1/videos/{id}/content` 返回字节 + `content-disposition` |
| `chat.completions.create(...)` | ✅ | `driver=openai` 的模型原样转发（含 `stream:true` SSE） |
| 错误体 | ✅ | `{error:{message,type:"invalid_request_error",code}}` |

刻意不做的部分（不是漏）：

- **不用 `n` 复跑工作流之外的东西**：引擎按「一次执行 = 一次出图」，所以 `n` 是串行多跑几次；ComfyUI 的 batch 语义不另外翻译。
- **`/v1/embeddings`、`/v1/audio/transcriptions`、`/v1/files`、`/v1/responses` 不实现**：引擎是生成侧，不是通用网关；需要这些能力请直接接上游。
- **`user`、`style`、`quality` 等不影响图图的字段**：能透传给上游渠道就透传；走本地工作流时忽略（工作流没有对应入口）。

## 运行页签：分组 + 参考图排序

- 字段按用途分成 **内容 / 媒体 / 参数** 三段，媒体行可拖动排序（本地链按媒体字段的相对顺序注入参考图）。
- 排序只重排媒体字段，文本/参数保持原位；改完是「未保存」，点「保存配置」落库。
- 字段为空时给「自动识别媒体字段」，扫 `LoadImage / LoadAudio / *LoadVideo` 一次补齐。

## 最近产物

- 模型表新增「最近产物」列：按 模型名/别名/绑定工作流 匹配 `generation_logs`，视频模型优先取视频，
  其它优先取图；没有产物显示 `—`。
- 历史页签的「产物」列也改成了缩略图（最多 4 个，多了显示 `+N`），可直接点开原文件。
- 数据来源：成功/失败任务都会写 `outputs[{url, storageKey, mimeType, name}]` 进 `generation_logs`。

## 与画布工作流页的能力对照

引擎工作流页是把画布那份拆出来的，判定规则要与画布一致（不同会导致"跑一次"的产物不一样）：

| 能力 | 端点 / 位置 | 说明 |
|---|---|---|
| 库增删改查 / 导出 / 导入 / 跑一次 / 任务 | `/api/workflows*`、`/api/tasks/:id` | 一致 |
| 调试模式开关 / 命中日志 | `GET|PUT /api/debug`、`GET|DELETE /api/debug/logs`、`POST /api/debug/preview` | 引擎独有 |
| 文字模型渠道 | `GET|POST /api/text-channels`、`PUT|DELETE /api/text-channels/{id}`、`POST /api/text-channels/{id}/models|test` | 引擎独有 |
| 文字模型转发 | `POST /v1/chat/completions`（支持 `stream`） | OpenAI 兼容 |
| LLM 前置解析 | `GET|PUT /api/llm`、`PUT /api/workflows/{name}/llm`、`POST /api/workflows/{name}/llm/preview` | 引擎独有 |
| LLM 分析字段 | `POST /api/workflows/{name}/llm/fields`（`apply:true` 才写回） | 引擎独有 |
| 从 ComfyUI 导入 | `POST /api/workflows/import-comfyui` | 会记 `source{instance, relativePath, syncedSha256}`，同一来源重复导入复用条目 |
| 来源状态 | `GET /api/workflows/{name}` 的 `source.syncState` | `current / changed / missing`，现场比 sha256 |
| 从 ComfyUI 同步 | `POST /api/workflows/{name}/sync-comfyui` | 重新读原图，保留字段配置与模型绑定 |
| UI ↔ API 转换 | `POST /api/workflows/convert-graph` | 外部工具可直接用，回带 `uiWorkflow` |
| 在 ComfyUI 打开 | `POST /api/workflows/{name}/open-in-comfyui` | 先推送（伴生扩展），再按需写盘 |
| 字段参数 | 字段表「更多」展开 | `min/max/step/options/randomEnabled`，与画布字段编辑器对齐 |
| 自动识别媒体字段 | 字段页签按钮 | 扫 `LoadImage / LoadAudio / *LoadVideo`，UI 图先转 API 再扫 |
| 输出节点 | 基本配置 | 从未配置 → 默认勾**链路末端**；用户清空后保持空；「全选/清空」按钮 |
| 预览节点 | 基本配置 | 图里**恰好一个**逐帧预览桥时自动采用，并落库（后端运行时读持久化配置） |

仍未对齐（有意留白或待排期）：

- 画布 RunningHub 是工作流页内的页签，引擎是独立页面（功能等价，入口不同）。
- 画布字段里的 `rhSource / rhIndex`（RunningHub 字段来源与素材序号）由引擎的「RunningHub」页做字段映射，不在字段表里。
- 画布「最近产物」面板、运行页签的多图拖拽排序，引擎只做了简化版。

## 在 ComfyUI 里打开工作流

详情页右上角「在 ComfyUI 打开」→ `POST /api/workflows/{name}/open-in-comfyui`。和画布同一套做法：

1. **主路径：推送**。把 **API 格式**图 POST 给伴生扩展 `POST /infinite-canvas/open-workflow`
   （`custom_nodes/infinite-canvas-open-workflow`），浏览器端把它转成 LiteGraph 直接载入。
   这一步**不依赖磁盘、也不需要登记根目录**，远程实例同样能用；API 格式的流程也照样能打开。
2. **兜底：写盘**。仅当库里是 UI 原图（有 `nodes`/`links`）、实例在本机、且登记过根目录时，
   额外写 `<comfy_root>/user/default/workflows/<file>`，重启 ComfyUI 后 `File → Load` 里还在。

返回值：`{ok, url, file, written, pushed, pushError?}`；推送成功时前端只提示不开新标签页
（与画布一致），没推送成功才新开标签并提示 File → Load。

边界：API 格式的图**不会**写进工作流目录（ComfyUI 的 File→Load 只认 UI 格式，写进去是打不开的
死文件）；推送也失败时返回 `reason:"api-only"` 说明原因。

## 接入 OpenAI 兼容的上游模型

模型有两种驱动，同在一张模型表里（`driver` 字段）：

| driver | 含义 | 谁执行 |
|---|---|---|
| `comfyui`（默认） | 绑定工作流 | 引擎在本机 ComfyUI 上跑图 |
| `openai` | 上游是任意 OpenAI 兼容服务 | 引擎原样转发，不二次翻译 |

上游模型记录 `endpoint = { baseUrl, apiKey, apiFormat, upstreamModel }`；`baseUrl` 带不带 `/v1` 都行，引擎会补。
**apiKey 只存服务端**：`/api/models`、`/v1/models` 一律掩码，只回 `hasApiKey: true`。

支持转发的端点：

| 引擎端点 | 转发到上游 | 说明 |
|---|---|---|
| `POST /v1/chat/completions` | `/chat/completions` | 支持 `stream:true`，SSE 原样透传 |
| `POST /v1/images/generations` | `/images/generations` | JSON 透传 |
| `POST /v1/images/edits` | `/images/edits` | 重组 multipart（mask 也按 image 字段带过去） |
| `POST /v1/audio/speech` | `/audio/speech` | 二进制透传，回 `content-type` |
| `POST /v1/videos` | —— | 上游各家异步格式不一致，暂返回 501 |

同步画布那批上游模型（`kind=api/local`，`hermes` 渠道跳过——那是画布 agent 通道）：

```bash
python scripts/sync-canvas-models.py            # 工作流 16 + 上游 40 = 56 条
python scripts/sync-canvas-models.py --dry-run
```

上游不可达时返回 `502 {"code":"upstream_unreachable"}` 并带出 baseUrl；把工作流模型拿去调 chat 会返回
`400 {"code":"not_a_chat_model"}` 并提示该走哪个端点。

## 与画布的模型表对等

引擎的模型表以画布的 `ai.config`（`kind=comfyui` 渠道）为准，同步是一条命令：

```bash
python scripts/sync-canvas-models.py            # 同步 + 逐条对账（名称/能力/场景路由）
python scripts/sync-canvas-models.py --dry-run  # 只看会做什么
```

- 端点：`POST /api/models/sync`，体 `{channel, models[], prune}`；`prune` 只删同步/播种来的模型，
  手建的保留。返回 `created/updated/removed/unchanged/missingWorkflows`。
- 画布的 `__unsupported__` 哨兵原样搬过来：调用不支持的场景返回 `400 route_unsupported`。
- **播种只做一次**（`models.seededAt`）：否则同步成 16 条后，没被引用的工作流会被重新播种，
  一刷新又变成 34 条（踩过）。没被任何模型引用的工作流仍可按文件名直调。

## 回归测试：迁移前后 ComfyUI 入参必须一致

`src/models/param-harness.ts` 会起一个**假 ComfyUI**，把每次 `/prompt` 收到的图录下来；只走对外
HTTP 协议（`/v1/images/generations`、`/v1/images/edits`、`/v1/videos`、`/v1/audio/speech`），
所以拍到的就是"真正送进 ComfyUI 的东西"。

```bash
npm test                                        # 含回归门
node --import tsx scripts/param-snapshot.mts out.json   # 手动拍一份快照
```

- 金标文件 `src/models/testdata/model-param-snapshot.json` 是**迁移前**（模型 id == 工作流名）跑出来的，
  测试断言当前代码逐字复现它。**不要为了让它变绿去重生成金标** —— 那等于把回归门拆了。
- 另外两个用例覆盖新语义：多对一（两个模型共用一张图，参数覆盖只改自己被覆盖的字段）、
  场景路由（纯文本走 T2I、带图走 I2V，模型名不变）。

## 开发

```bash
npm install
npm run build     # tsc → dist
npm run check     # 只做类型检查（增量）
npm test          # node:test（163 个用例，含一个对着假 ComfyUI 的服务端集成测试）
```

## 独立服务（`comfyui2api serve`）

引擎自带存储与对外协议面，可以直接当一个服务跑，不需要画布在场：

```bash
COMFYUI2API_TOKEN=secret node dist/cli/serve.js serve --port 8189 --comfy http://127.0.0.1:8188
```

- **存储**：`<data-dir>/comfyui2api.sqlite`（WAL）里六张表——`tasks` / `task_events` / `task_tombstones` / `media_files` / `runtime_settings` / `workflow_configs` / `generation_logs`；媒体落在 `<media-dir>/<category>/`。不迁移任何画布数据，两边库互不相干。
- **工作流库**：`<data-dir>/workflows/` 扫描，首启把包内 `workflows/` 的内置流复制进去；`GET /v1/models` 直接以工作流名当模型 id。
- **鉴权**：设置 `COMFYUI2API_TOKEN` 后除 `/health` 外都要求 `Authorization: Bearer <token>`。

| 接口 | 语义 |
|---|---|
控制台（`GET /` 托管 `dist/web`，没构建时回退单文件控制台）：

| 端点 | 作用 |
|---|---|
| `GET/POST/DELETE /api/instances` | ComfyUI 实例地址列表（`?probe=1` 顺带探活） |
| `PUT /api/instances/root` | 给实例设本机根目录（填了走直连落盘，否则 HTTP 上传） |
| `GET/DELETE /api/logs` | 生成日志查询（status/platform/model/from/to）与批量删除 |
| `GET/PUT /api/runninghub*` | RunningHub 配置（密钥掩码回显）、会话、档案、发布、字段对齐 |

| `GET /health` | 存活/版本/ComfyUI 地址 |
| `GET /v1/models` | 工作流库 = 模型列表（含 title / field_count / builtin） |
| `POST /v1/images/generations` | 同步：提交并等到终态，回 `data[].url`（绝对地址）+ `task_id` |
| `POST /v1/images/edits` | 同上，支持 `multipart/form-data` 上传参考图 |
| `POST /v1/videos` | 异步：202 + `{id, status:"queued"}` |
| `GET /v1/videos/{id}` | 任务态 + `urls[]`（进度、错误一并返回） |
| `POST /v1/audio/speech` | 同步：直接回音频字节（`content-type` 取自产物） |
| `GET /v1/tasks/{id}` · `POST /v1/tasks/{id}/cancel` | 通用任务查询与取消 |
| `GET /v1/events` | SSE：任务事件流（`after=` 续传） |
| `GET /media/{storageKey}` | 产物取回 |

- 请求字段映射：`prompt` → `isPrompt` 字段、`size` → 宽/高字段、`seed` / `steps` / `seconds` 按字段名匹配；**权威入口是 `fields`**（`field.id → value`），映射不到就忽略，不猜节点输入名。
- 同步接口超时（默认 600s，`--sync-timeout` / `COMFYUI2API_SYNC_TIMEOUT_MS`）返回 504 并带 `task_id`，任务继续跑、可继续轮询。
- 环境变量：`COMFYUI2API_PORT` / `COMFYUI2API_HOST` / `COMFYUI2API_TOKEN` / `COMFYUI2API_DATA_DIR` / `COMFYUI2API_MEDIA_DIR` / `COMFYUI2API_COMFY_URL`。

## 还没做

- 画布侧迁移：`infinite-canvas-mcp` 目前仍以 `workspace:^` 内嵌一份同名副本（32 个测试文件 + 运行时装配直接 import）。按解耦目标，那批 import 要换成协议客户端，届时本仓库是唯一源码
- 多 Clip 状态机（H3 分段编排、确认占位、画布回写）按解耦边界留在客户端侧；引擎只接受一次 `/v1/videos` 请求
- RunningHub 云端档案的 HTTP 面（现在是设置表注入，还没有 `/v1/...` 入口）
- HTTP 层尚未实现限流、并发上限与任务清理策略（画布侧的那套配额逻辑没有搬进来）

## 平时怎么跑

### 1) 跟随 ComfyUI 启停（推荐）

`integrations/comfyui-node/` 是一个**服务型自定义节点**（不提供节点类，只在 import 时
拉起引擎、ComfyUI 退出时停掉它）。装一次即可：

```bash
# 把整个目录复制进 ComfyUI 的 custom_nodes
xcopy /E /I integrations\comfyui-node "D:\ComfyUIV16\ComfyUI\custom_nodes\comfyui2api"
```

然后重启 ComfyUI。行为：
- 引擎已在监听（比如手动起过）→ 只做健康检查，不重复拉起；
- 只有它自己拉起的进程才会被停掉，不误杀别人的；
- 引擎崩溃会自动重启（10 秒内发现，最多 5 次）；
- 日志：`<ComfyUI user dir>/comfyui2api.log` 与 `comfyui2api-stdout.log`。

环境变量（可不设）：
| 变量 | 默认 | 作用 |
|---|---|---|
| `COMFYUI2API_HOME` | `E:\无限画布\comfyui2api` | 引擎目录 |
| `COMFYUI2API_PORT` | `8300` | 引擎端口 |
| `COMFYUI2API_TOKEN` | 空 | 令牌（留空只建议本机用） |
| `COMFY_OFFLINE_GRACE_MS` | `90000` | ComfyUI 掉线（重启/瞬断）时的观察窗口，最低 10000、最高 600000；窗口内能按 clientId 接回就继续等结果，超时才判失败 |
| `COMFY_OFFLINE_POLL_MS` | `5000` | 掉线观察的复查间隔，最低 1000、最高 30000 |

### 2) 手动起停

```bash
start-engine.bat      # 隐藏窗口起服务，默认 8300
stop-engine.bat       # 按端口停，不碰其他 node 进程
```

### 3) 开机自启（不用 ComfyUI 时）

```powershell
schtasks /create /tn "comfyui2api" /tr "\"E:\无限画布\comfyui2api\start-engine.bat\"" /sc onlogon /rl highest
```

删除：`schtasks /delete /tn "comfyui2api" /f`

### 模型目录（多对多）

模型不是"工作流名的派生"，而是独立记录：`workflows[]` 可以绑多个工作流，`routing` 按输入场景
（`text` 纯文本 / `single` 单图 / `multi` 多图）分派，`params` 按场景给字段覆盖。

- **多个模型 → 同一工作流**：同一张图做不同预设（换 seed / 尺寸 / 提示词模板），各自是独立模型 id。
- **一个模型 → 多个工作流**：纯文本走 T2I，带图走 I2V，调用方只用一个模型名。
- 首次启动会按工作流补默认模型（`name` = 工作流名、全场景指向它），所以迁移前"拿工作流名当模型名"的
  调用方行为不变。
- 能力（image/video/audio）与输入槽从主工作流（`text` 路由）的输出节点和字段派生，只做展示。
- 管理面：`GET/POST /api/models`、`GET/PUT/DELETE /api/models/{id}`、`POST /api/models/{id}/duplicate`。

## 标准字段（OpenAI 标准参数）怎么落到节点上

OpenAI 的标准参数（`size` / `seed` / `steps` / `quality` / `voice` / `language` / `seconds` …）不是靠猜字段名，
而是靠**字段自带的标准角色**（`fields_json` 里每个字段的 `role`）：

| OpenAI 参数 | 可落的角色 | 值怎么翻译 |
| --- | --- | --- |
| `prompt` / `input` | `prompt` | 原文写入 |
| `negative_prompt` | `negative_prompt` | 原文写入 |
| `size: "1024x768"` | `width`+`height`（数值）→ `size_option`（分辨率下拉）→ `aspect_ratio`（比例下拉） | 精确命中 → 面积+比例最近 → `W:H` 折算比例如 `4:3 (Standard)` |
| `seed` / `steps` / `cfg_scale` / `guidance` / `fps` / `frames` | 同名角色 | 按字段 `min/max` 夹紧 |
| `seconds` | `duration` | 同时写引擎契约 `values.seconds`（执行器换帧数用） |
| `quality: "hd"` | `quality` | `hd→HIGH / standard→MEDIUM / low→LOW`（只认整项是等级词的选项） |
| `language: "zh"` | `language` | `zh→中文/ZH`、`en→英文/EN`… |
| `style: "vivid"` | `style` | `vivid→鲜艳`、`natural→自然` |
| `voice: "达妮娅"` | `voice` | 音色档案按包含匹配（`达妮娅 → 达妮娅.safetensors`） |
| `image` / `video` / `audio` | `input_image` / `input_video` / `input_audio` | 媒体槽按顺序填 |
| `output_format` / `background` / `moderation` / `user` | — | **明确不做**：引擎回传 ComfyUI 原始字节，不转码/不抠透明/不审图；`user` 只记日志 |

### 补齐缺失字段（从图里找）

很多工作流只暴露了 `Image` 一个字段，但图里其实有提示词/宽高/seed 这些输入，只是没露出来。
「补齐标准字段」（`POST /api/workflows/{name}/standard-fields/fill`）会从 API 格式图里补：

| 角色 | 怎么找 | 说明 |
| --- | --- | --- |
| `prompt` | 采样器 `positive` 连线指向的文本节点 | 靠连线判断正负，不靠节点名猜 |
| `negative_prompt` | 采样器 `negative` 连线指向的文本节点 | 没有就不补 |
| `width` / `height` | `Empty*LatentImage` 优先，其次 `ImageResize/Scale` | 出图尺寸优先于后处理缩放 |
| `seed` / `steps` / `cfg` | `KSampler*` 的 `seed/noise_seed`、`steps`、`cfg` | 字面量才补（连线输入填了也注入不进去） |
| `fps` | `VideoCombine/SaveVideo` 的 `frame_rate` | 只在这些节点上找，避免误当出图参数 |

纪律：已有的 `(node,input)` 不重复加、一个角色只补一个字段、拿不准就不补。

实测在本机 37 个工作流上补了 **19 个工作流 / 45 个字段**（「图生四视图」从 1 个字段变成 8 个：
输入图片·提示词·负面提示词·宽度·高度·随机种子·步数·CFG）。剩下的 6 个（姿态图生成、DLSS、FlashVSR、
moyou 自动色阶、seevr 放大、Topaz）图里压根没有文本输入，属于结构性缺失，不硬凑。

### 绑定与识别

- 字段页签新增「标准角色」列：人可以直接给字段挂角色，改完保存即生效；
- 「自动识别标准字段」按钮：token + 选项形态双重识别（`Text1→prompt`、「画面比例」带 `1:1` 选项→`aspect_ratio`、
  `Resolution` 带 `1024x768` 选项→`size_option`、`音色…`下拉→`voice`），一键落库；
- 绑定**存在字段上**，同步/导入带回来的新字段按 `node+input` 认领旧角色，一次同步不会把映射抹掉；
- 页签右侧实时显示覆盖率：`标准参数：prompt / size / language / style；缺 seed / steps / …`。

### 发现与回执

`GET /v1/models/{id}` → `standard_params.{supported, missing, roles}`：这个模型到底能吃哪些标准参数。
任何一次生成响应都带 `standard_mapped`（参数→字段）与 `standard_unsupported`（吃不下 + 原因）。
`dry_run: true` 在图片/视频/音频三个端点都支持，先验映射再烧显卡。

## 自定义参数怎么走 OpenAI 协议

OpenAI 协议本身不拦额外字段：`/v1/images/generations` 收的是自由 JSON，SDK 的 `extra_body` 就是把键摊到 body 顶层。
所以「自定义参数暴露不出来」是个误判——**缺的是寻址规则，不是协议通道**。引擎给了三条（参考 Comfyui2api 的 overrides/params 设计）：

```jsonc
POST /v1/images/generations
{
  "model": "2.1",
  "prompt": "一只猫",

  // ① 未知顶层键：写字段 id / 显示名 / 图里的 input 键都行（extra_body 就是这一层）
  "加速": true,

  // ② params：显式点名，键同上；同名 input 命中多个节点时全改
  "params": { "Template": "测试模板", "strength_model": 0.8 },

  // ③ overrides：节点级，`节点id.输入名`，跨工作流通用、语义最准
  "overrides": { "11.megapixels": 2 }
}
```

优先级：`overrides` > `params` > `fields` > 未知顶层键 > 标准别名（`size`/`seed`/`steps`/`seconds`）。
落不到任何字段的键**不报错、也不瞎塞**，进 `params_ignored` 明确告诉你。

响应里带回执，别靠猜：

```jsonc
{
  "data": [...],
  "params_used":    [{ "key": "overrides.11.megapixels", "field": "f_1792158785162_1f4k", "via": "overrides" }],
  "params_ignored": ["Seed"]            // 这个工作流没有 seed 字段，直说
}
```

**调参前先预演**（不跑图、不吃显存）：

```jsonc
POST /v1/images/generations  { "model": "2.1", "prompt": "猫", "dry_run": true, "params": { "加速": true } }
→ { "object": "params_preview", "values": { "f_1792051098530_tj4x": "猫", "f_1792051243703_p1oc": true }, ... }
```

**让客户端知道能传什么**：`GET /v1/models/{id}` 现在返回

- `parameter_spec[]`：每个字段的 `id / name / type / default / node / input`，外加 `address{field,name,input,node_input}` 四种寻址写法；
- `standard_aliases`：`prompt / width / height / seed / steps / duration` 各自落到哪个字段（`null` = 这个工作流没有该能力）。

自建前端照着 `parameter_spec` 渲染表单即可；成品客户端（LobeChat / Cherry Studio 等）只认标准字段，
这时候要么用 `params` 手填，要么直接用引擎自带的工作流页——那一页本来就是全参数表单。

## OpenAI 协议符合度

用官方 `openai` Python SDK（2.24.0）对着引擎逐项跑过（脚本：`scripts/openai-compliance.py`，起假 ComfyUI，全程只走 HTTP）：

| 调用 | 结果 | 说明 |
| --- | --- | --- |
| `models.list()` | ✅ | `object=model`、`owned_by=comfyui2api` |
| `models.retrieve(id)` | ✅ | Model 必备三字段齐全，同时保留 `fields` 等业务扩展 |
| `images.generate(...)` | ✅ | 返回 `created` + `data[].url`，另带 `task_id` |
| `images.generate(response_format="b64_json")` | ✅ | 直接从媒体库读字节转 base64，不再只给 URL |
| `images.generate(n=2)` | ✅ | 真的再跑一次图（不是静默少给）；`n>4` → `400 n_too_large` |
| `images.edit(...)` | ✅ | multipart `image` / `mask` 全收 |
| `audio.speech.create(...)` | ✅ | 返回二进制音频 |
| `videos.create / retrieve` | ✅ | 状态按 OpenAI 词表映射：`queued / in_progress / completed / failed` |
| `videos.download_content(id)` | ✅ | `GET /v1/videos/{id}/content` 返回字节 + `content-disposition` |
| `chat.completions.create(...)` | ✅ | `driver=openai` 的模型原样转发（含 `stream:true` SSE） |
| 错误体 | ✅ | `{error:{message,type:"invalid_request_error",code}}` |

刻意不做的部分（不是漏）：

- **不用 `n` 复跑工作流之外的东西**：引擎按「一次执行 = 一次出图」，所以 `n` 是串行多跑几次；ComfyUI 的 batch 语义不另外翻译。
- **`/v1/embeddings`、`/v1/audio/transcriptions`、`/v1/files`、`/v1/responses` 不实现**：引擎是生成侧，不是通用网关；需要这些能力请直接接上游。
- **`user`、`style`、`quality` 等不影响图图的字段**：能透传给上游渠道就透传；走本地工作流时忽略（工作流没有对应入口）。

## 运行页签：分组 + 参考图排序

- 字段按用途分成 **内容 / 媒体 / 参数** 三段，媒体行可拖动排序（本地链按媒体字段的相对顺序注入参考图）。
- 排序只重排媒体字段，文本/参数保持原位；改完是「未保存」，点「保存配置」落库。
- 字段为空时给「自动识别媒体字段」，扫 `LoadImage / LoadAudio / *LoadVideo` 一次补齐。

## 最近产物

- 模型表新增「最近产物」列：按 模型名/别名/绑定工作流 匹配 `generation_logs`，视频模型优先取视频，
  其它优先取图；没有产物显示 `—`。
- 历史页签的「产物」列也改成了缩略图（最多 4 个，多了显示 `+N`），可直接点开原文件。
- 数据来源：成功/失败任务都会写 `outputs[{url, storageKey, mimeType, name}]` 进 `generation_logs`。

## 与画布工作流页的能力对照

引擎工作流页是把画布那份拆出来的，判定规则要与画布一致（不同会导致"跑一次"的产物不一样）：

| 能力 | 端点 / 位置 | 说明 |
|---|---|---|
| 库增删改查 / 导出 / 导入 / 跑一次 / 任务 | `/api/workflows*`、`/api/tasks/:id` | 一致 |
| 从 ComfyUI 导入 | `POST /api/workflows/import-comfyui` | 会记 `source{instance, relativePath, syncedSha256}`，同一来源重复导入复用条目 |
| 来源状态 | `GET /api/workflows/{name}` 的 `source.syncState` | `current / changed / missing`，现场比 sha256 |
| 从 ComfyUI 同步 | `POST /api/workflows/{name}/sync-comfyui` | 重新读原图，保留字段配置与模型绑定 |
| UI ↔ API 转换 | `POST /api/workflows/convert-graph` | 外部工具可直接用，回带 `uiWorkflow` |
| 在 ComfyUI 打开 | `POST /api/workflows/{name}/open-in-comfyui` | 先推送（伴生扩展），再按需写盘 |
| 字段参数 | 字段表「更多」展开 | `min/max/step/options/randomEnabled`，与画布字段编辑器对齐 |
| 自动识别媒体字段 | 字段页签按钮 | 扫 `LoadImage / LoadAudio / *LoadVideo`，UI 图先转 API 再扫 |
| 输出节点 | 基本配置 | 从未配置 → 默认勾**链路末端**；用户清空后保持空；「全选/清空」按钮 |
| 预览节点 | 基本配置 | 图里**恰好一个**逐帧预览桥时自动采用，并落库（后端运行时读持久化配置） |

仍未对齐（有意留白或待排期）：

- 画布 RunningHub 是工作流页内的页签，引擎是独立页面（功能等价，入口不同）。
- 画布字段里的 `rhSource / rhIndex`（RunningHub 字段来源与素材序号）由引擎的「RunningHub」页做字段映射，不在字段表里。
- 画布「最近产物」面板、运行页签的多图拖拽排序，引擎只做了简化版。

## 在 ComfyUI 里打开工作流

详情页右上角「在 ComfyUI 打开」→ `POST /api/workflows/{name}/open-in-comfyui`，两步：

1. **写盘**：UI 原图（`nodes`/`links`）写进 `<comfy_root>/user/default/workflows/<file>`，
   重启 ComfyUI 后 `File → Load` 里仍在；
2. **推送**：把 **API 格式**图 POST 给伴生扩展 `POST /infinite-canvas/open-workflow`
   （`custom_nodes/infinite-canvas-open-workflow`），已连接的浏览器直接载入，不用手动 Load。

要点：

- 只有 **UI 原图** 能写盘。库里如果是 API 图（`id → {class_type}`），写进工作流目录只会得到一个打不开的
  文件，所以接口返回 `reason: "api-only"` 而不是制造垃圾文件；这种情况只能靠伴生扩展推送。
- 推送失败不影响写盘（ComfyUI 没开 → `pushed:false` + `pushError`），前端提示 File → Load。
- 远程实例写不了别人的磁盘 → `reason: "remote"`，前端走导出下载。
- 实例根目录在「实例」页登记（`~/.comfyui2api/comfyui-instances.json` 的 `roots`），没登记报 `no-root`。

## 接入 OpenAI 兼容的上游模型

模型有两种驱动，同在一张模型表里（`driver` 字段）：

| driver | 含义 | 谁执行 |
|---|---|---|
| `comfyui`（默认） | 绑定工作流 | 引擎在本机 ComfyUI 上跑图 |
| `openai` | 上游是任意 OpenAI 兼容服务 | 引擎原样转发，不二次翻译 |

上游模型记录 `endpoint = { baseUrl, apiKey, apiFormat, upstreamModel }`；`baseUrl` 带不带 `/v1` 都行，引擎会补。
**apiKey 只存服务端**：`/api/models`、`/v1/models` 一律掩码，只回 `hasApiKey: true`。

支持转发的端点：

| 引擎端点 | 转发到上游 | 说明 |
|---|---|---|
| `POST /v1/chat/completions` | `/chat/completions` | 支持 `stream:true`，SSE 原样透传 |
| `POST /v1/images/generations` | `/images/generations` | JSON 透传 |
| `POST /v1/images/edits` | `/images/edits` | 重组 multipart（mask 也按 image 字段带过去） |
| `POST /v1/audio/speech` | `/audio/speech` | 二进制透传，回 `content-type` |
| `POST /v1/videos` | —— | 上游各家异步格式不一致，暂返回 501 |

同步画布那批上游模型（`kind=api/local`，`hermes` 渠道跳过——那是画布 agent 通道）：

```bash
python scripts/sync-canvas-models.py            # 工作流 16 + 上游 40 = 56 条
python scripts/sync-canvas-models.py --dry-run
```

上游不可达时返回 `502 {"code":"upstream_unreachable"}` 并带出 baseUrl；把工作流模型拿去调 chat 会返回
`400 {"code":"not_a_chat_model"}` 并提示该走哪个端点。

## 与画布的模型表对等

引擎的模型表以画布的 `ai.config`（`kind=comfyui` 渠道）为准，同步是一条命令：

```bash
python scripts/sync-canvas-models.py            # 同步 + 逐条对账（名称/能力/场景路由）
python scripts/sync-canvas-models.py --dry-run  # 只看会做什么
```

- 端点：`POST /api/models/sync`，体 `{channel, models[], prune}`；`prune` 只删同步/播种来的模型，
  手建的保留。返回 `created/updated/removed/unchanged/missingWorkflows`。
- 画布的 `__unsupported__` 哨兵原样搬过来：调用不支持的场景返回 `400 route_unsupported`。
- **播种只做一次**（`models.seededAt`）：否则同步成 16 条后，没被引用的工作流会被重新播种，
  一刷新又变成 34 条（踩过）。没被任何模型引用的工作流仍可按文件名直调。

## 回归测试：迁移前后 ComfyUI 入参必须一致

`src/models/param-harness.ts` 会起一个**假 ComfyUI**，把每次 `/prompt` 收到的图录下来；只走对外
HTTP 协议（`/v1/images/generations`、`/v1/images/edits`、`/v1/videos`、`/v1/audio/speech`），
所以拍到的就是"真正送进 ComfyUI 的东西"。

```bash
npm test                                        # 含回归门
node --import tsx scripts/param-snapshot.mts out.json   # 手动拍一份快照
```

- 金标文件 `src/models/testdata/model-param-snapshot.json` 是**迁移前**（模型 id == 工作流名）跑出来的，
  测试断言当前代码逐字复现它。**不要为了让它变绿去重生成金标** —— 那等于把回归门拆了。
- 另外两个用例覆盖新语义：多对一（两个模型共用一张图，参数覆盖只改自己被覆盖的字段）、
  场景路由（纯文本走 T2I、带图走 I2V，模型名不变）。

## 开发/改前端

```bash
npm run dev:web      # Vite 5273，/api 反代到 8300
npm run build        # tsc + vite → dist/web，serve 自动托管
```

## 调试模式（mock）

控制台左侧「调试」页，或直接：

```bash
curl -X PUT http://127.0.0.1:8300/api/debug -H 'content-type: application/json' -d '{"enabled":true}'
curl -X PUT http://127.0.0.1:8300/api/debug -H 'content-type: application/json' -d '{"delayMs":1500}'   # 可选：人为延迟
curl http://127.0.0.1:8300/api/debug/logs?limit=50
```

打开后 `POST /v1/images/generations`、`/v1/images/edits`、`/v1/videos`、`/v1/audio/speech` 不再提交 ComfyUI：

| 请求 | 假产物 |
| --- | --- |
| 图片 | 现场编码的 768×768 PNG（`response_format=b64_json` 时回 base64） |
| 视频 | 仓库自带 `assets/mock/video.mp4`（1 秒 320×240，1.9 KB）；缺失时用 ffmpeg 现场合成，再不行才退 PNG。任务直接 `succeeded`，`/content` 可下载 |
| 音频 | 仓库自带 `assets/mock/audio.wav`（1.2 秒 440Hz，38 KB）；缺失时程序化合成 1.5 秒 WAV。响应头带 `x-mock: 1` |

- 开关存 `runtime_settings.debug.mock`，进程重启后仍生效
- 每次命中按行写 `<dataDir>/debug-mock.log`（JSONL，>8MB 自动只留最后 5000 行），开关切换本身也记一行
- mock 不写 `generation_logs`，所以「生成日志」页看不到；命中记录只在「调试」页/`/api/debug/logs`
- 关掉即恢复真实链路，无需重启

## 文字模型渠道（OpenAI 兼容）

引擎本职是把 ComfyUI 工作流包成 OpenAI 接口；文字模型不需要显卡，所以这里只登记上游渠道并转发。

```bash
# 接入（baseUrl 带不带 /v1 都行；不填 models 会自动拉上游 /v1/models 当候选）
curl -X POST http://127.0.0.1:8300/api/text-channels -H 'content-type: application/json' \
  -d '{"name":"cc-proxy","baseUrl":"http://127.0.0.1:3050/v1","apiKey":"sk-..."}'

# 只暴露要用的模型（候选池再大也只暴露这些，否则客户端模型列表会被刷屏）
curl -X PUT http://127.0.0.1:8300/api/text-channels/<id> -H 'content-type: application/json' \
  -d '{"models":["deepseek/deepseek-v4.1-flash"]}'

# 发请求
curl http://127.0.0.1:8300/v1/chat/completions -H 'content-type: application/json' \
  -d '{"model":"deepseek/deepseek-v4.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

要点：

- `/v1/models` 里文字模型带 `capability:"text"`、`driver:"openai-chat"`、`channel`、`reasoning_effort`（该模型配置的默认思考等级：`off` = 关闭思考，null = 不干预）、`reasoning_off_style`
- 思考等级：渠道级 `reasoningEffort` + 按模型覆盖 `modelReasoning`（如 `{"gpt-6-thinking":"high"}`）；客户端没带 `reasoning_effort` / `reasoning` / `thinking` 时引擎补一个，带了就完全听客户端的
- **关闭思考模式**：`reasoningEffort` 填 `off`（`none` / `disabled` / `false` 都归一成 `off`）。上游字段各家不同，所以渠道级还有一个 `reasoningOffStyle` 决定怎么写：
  | 写法 | 请求体 | 适用 |
  |---|---|---|
  | `none`（默认） | `reasoning_effort: "none"` | OpenAI 风格网关 |
  | `thinking-disabled` | `thinking: { type: "disabled" }` | DeepSeek / Anthropic 风格 |
  | `enable-thinking-false` | `enable_thinking: false` | Qwen / vLLM |
  | `budget-zero` | `thinking_budget: 0` | 只认预算的上游 |
  客户端自己写 `reasoning_effort: "none"`（或 `false`）时，引擎也会换成渠道选定的写法，客户端不必知道上游是哪家。
- 工作流的 LLM 前置解析也吃这套配置：把那个文字模型设成 `off`，提示词编译就不产生思考 token，更快
- 同名模型在多个渠道时用 `渠道名::模型名` 指定
- `stream:true` 时 SSE 原样直通（含 `[DONE]`），引擎不解析内容
- 每次调用在「任务」页留一条 `kind=chat`：`input.prompt` 是最后一条 user 文本，`result.usage` 是上游 usage，`result.preview` 是回复前 200 字
- 上游 401/403 折成 502（避免客户端以为自己 key 错）；上游不可达 → 502 `upstream_unreachable`
- 「调试」页打开 mock 时 `/v1/chat/completions` 也回假回复，不会打到上游
- apiKey 只存 `runtime_settings.text.channels`，对外一律 `sk-…1234` 形式掩码

## LLM 前置解析（可选，逐工作流）

工作流可以开一个开关：生成前先让**文字模型**把用户的自然语言编译成「优化后的提示词 + 字段值」，再执行工作流。

```bash
# 打开（model 可省略，跟随全局默认）
curl -X PUT http://127.0.0.1:8300/api/workflows/custom%2FKrea2%E6%96%87%E7%94%9F%E5%9B%BE.json/llm \
  -H 'content-type: application/json' \
  -d '{"enabled":true,"model":"cc-proxy::deepseek/deepseek-v4.1-flash","instructions":"必须保留服装颜色"}'

# 试跑：只跑解析，不执行工作流
curl -X POST http://127.0.0.1:8300/api/workflows/<name>/llm/preview \
  -H 'content-type: application/json' -d '{"prompt":"画个穿红裙的女孩在雨夜街头回头"}'

# 全局默认（不配的话取第一个文字模型）
curl -X PUT http://127.0.0.1:8300/api/llm -H 'content-type: application/json' \
  -d '{"defaultModel":"deepseek/deepseek-v4.1-flash","timeoutMs":12000}'
```

行为要点：

- **合并顺序**：LLM 给的参数 < 用户显式参数（用户写的更具体，不被模型改掉）。提示词默认被优化版替换，传 `keep_prompt: true` 保留原文。
- **输出必须是 JSON**：请求带 `response_format:{type:"json_object"}`，system 里限死 schema `{"prompt","params","notes"}`；解析时还会剥 ```json 代码块、从解释文字里抠第一个对象。
- **params 会被校验**：只接受工作流真实存在的字段（id / 名称 / 输入名都能寻址），数字检查 `min/max`，dropdown 检查 `options`，别的全丢——模型编造字段进不去。
- **失败只降级**：没配模型、上游超时、JSON 坏 → 用原始提示词照常生成，响应里带 `llm.error` 说明原因。
- **速度**：默认 12s 超时、`max_tokens 600`、提示词要求 300 字以内；同一（模型 + 提示词 + 字段签名）在进程内缓存 10 分钟，重复点发送不重复烧钱。实测 deepseek-v4.1-flash 编译一条中文提示词 3.4–5.5s。
- 响应里多一个 `llm` 字段：`{model, ms, cached, prompt, params, notes, error?}`，`dry_run: true` 也能看到（不跑图）。

## LLM 分析字段（导入时用）

```bash
# 只看建议
curl -X POST http://127.0.0.1:8300/api/workflows/<name>/llm/fields \
  -H 'content-type: application/json' -d '{"maxFields":8}'

# 直接写回字段配置（不重复已有 node.input）
curl -X POST http://127.0.0.1:8300/api/workflows/<name>/llm/fields \
  -H 'content-type: application/json' -d '{"maxFields":8,"apply":true}'
```

- 喂给模型的是压缩后的节点清单（`id | class_type | 输入名=示例值`，最多 45 个节点），要它挑出「值得暴露的参数」并给出 `name/type/role/default/options/reason`。
- 返回的 `node.input` 必须真实存在（用图的输入表校验），编造的直接丢；`type` 只允许 text/number/slider/boolean/dropdown/image/audio/video，`role` 只允许标准角色表里的值。
- 这是一次性配置操作，不进热路径，超时给到 30s（实测 331 节点级工作流约 10s）。控制台工作流详情页有「LLM 分析字段」按钮：先弹建议表，确认后才写回。
- 控制台对应卡片：工作流详情页「LLM 前置解析」（开关 / 模型 / 额外指令 / 试跑解析 / LLM 分析字段）。
