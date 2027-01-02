# Media2API 接入文档

给第三方客户端用的协议面说明。网关将 ComfyUI / RunningHub 工作流、Tela 视频及文字渠道统一为 OpenAI 兼容接口；**接入只需要本文的 `/v1/*` 与 `/media/*`，不需要知道画布、工作流文件或 ComfyUI 节点**。管理面 (`/api/*`) 是本地运维用的，不属于接入协议。

示例使用端口 8300；实际模型名称、能力及参数从 `/v1/models` 查询。原 `comfyui2api` 服务标识、环境变量及 API 保持兼容。

## 1. 连通与鉴权

- 默认监听 `127.0.0.1:8189`（`COMFYUI2API_PORT`）；画布 dev 栈用 `8300`。
- 启动参数 `serve --token xxx` 或环境变量 `COMFYUI2API_TOKEN` 一旦设置，**所有 `/v1`、`/api`、`/media` 请求都要带令牌**：`Authorization: Bearer xxx` 或 `?token=xxx`。`GET /health` 与控制台静态页面免鉴权。
- 令牌没设时不要把这个端口暴露到本机之外。

```bash
curl -s http://127.0.0.1:8300/health
# {"ok":true,"service":"comfyui2api","comfyui":"http://127.0.0.1:8188",...,"stale":false}
```

`stale:true` 表示磁盘上的构建比进程新，服务端跑的是旧代码（仅诊断提示）。

## 2. 模型发现

```bash
curl -s http://127.0.0.1:8300/v1/models
# {"object":"list","data":[{"id":"2.1","capability":"image","model_type":"image",...}]}
```

- `id`：提交生成请求时的 `model`。同名跨渠道的文字模型写成 `渠道名::模型名`。
- `capability` / `model_type`：`image|video|audio|text|workflow`。客户端可按 `model_type` 自动分配协议。
- `media_inputs`：`{images, videos, audios}` 的槽位声明。带参考图请求前先看这里，槽位为 0 的模型会拒绝图生图请求（`route_unsupported`）。
- `routing`：按 `text` / `single` / `multi`（参考图张数）分派到不同工作流；`params` 是按场景的字段覆盖。
- 文字模型默认**不在** `/v1/models` 列出（`text.exposeModels` 默认关），但 `/v1/chat/completions` 仍可用。

详情端点给出这个模型真正能吃的参数，客户端应数据驱动渲染，不要硬编码能力表：

```bash
curl -s http://127.0.0.1:8300/v1/models/2.1
# { "id":"custom/2.1文生图-加速开关 (1).json", "parameter_spec":[{ "id":"f_...","name":"输入提示词","type":"text","options":[...],"default":... }],
#   "standard_params":{"supported":[...],"missing":[...],"roles":{...}}, "media_inputs":{...} }
```

`id` 含 `/`、空格、中文时整段 URL 编码（`quote(id, safe='')`），详情里的 `id` 是绑定工作流名，和列表里的短名可以不同。**执行时提交的仍是列表里的 `model` 名**。`parameter_spec[].id` 才是 `params{}` 的键，显示名不行。

## 3. 统一调用约定

**参数三层**（优先级从低到高）：

1. 标准参数：`prompt`/`negative_prompt`/`size`/`seed`/`steps`/`cfg_scale`/`seconds`/`fps`/`frames`/`quality`/`style`/`language`/`voice` 等，按字段 `role` 落到节点；`size:"1024x768"` 会优先精确命中，否则折算到比例下拉。
2. 模型字段：`params: {"<parameter_spec.id>": value}`，同名 input 命中多个节点时全改。
3. 节点级：`overrides: {"<节点id>.<输入名>": value}`，最精确、跨工作流通用。

未知顶层键（SDK 的 `extra_body` 摊到 body 顶层）也会被当作字段 id / 显示名 / input 名尝试匹配。落不到任何字段的键不报错，在回执里列出。完整角色映射表与参数落图细节见本文第 8 节。

**`dry_run:true` 是参数调试闸门**：四个生成端点都支持，只回映射结果、不烧显卡：

```bash
curl -s -X POST http://127.0.0.1:8300/v1/images/generations \
  -H 'content-type: application/json' \
  -d '{"model":"2.1","prompt":"一只猫","dry_run":true}'
# {"object":"params_preview","model":"custom/2.1文生图-加速开关 (1).json","workflow":"...",
#  "values":{"f_1792051098530_tj4x":"一只猫"},
#  "standard_mapped":[{"param":"prompt","mapped_to":"f_...","note":"输入提示词"}]}
```

回执键：`params_used` / `params_ignored` / `standard_mapped` / `standard_unsupported`；图片端点的响应体还带 `task_id`，音频端点的 `dry_run` 响应体没有、真跑时在响应头 `x-task-id`。有值时才出现。把 `values` 里的落点核对对了再去掉 `dry_run` 真跑。

## 4. 端点

### 图片：`POST /v1/images/generations`、`POST /v1/images/edits`

JSON body。文生图用 `generations`；带参考图用 `edits`（multipart，`image` 字段重复传多张，按 `media_inputs.images` 声明顺序填槽）。

```json
{"model":"2.1","prompt":"一只猫","size":"1024x768","seed":42,"n":1,"response_format":"url"}
```

同步返回，不是轮询：

```json
{"created":1760000000,"data":[{"url":"http://127.0.0.1:8300/media/output%3A...","revised_prompt":"一只猫"}],"task_id":"..."}
```

- `response_format:"b64_json"` 时 `data[].b64_json` 给 base64 原文。
- `n` 最多 4。每轮可产生多张，只提交补足剩余数量所需的轮次。批次有固定的轮次身份，原样重投会接回同一组任务；已成功的轮次不再生成。
- 建议将一次真实生成操作的 UUID 放入请求头 `Idempotency-Key`（1–128 个 ASCII 字母、数字或 `_ . : -`）。同键同请求复用同一批次，即使引擎重启；换键表示新一次生成。同键修改端点、JSON 或上传文件返回 `409 idempotency_conflict`。显式键永久绑定这次操作，包括失败/取消；确认要重新生成时使用新键。调试模式与 dry_run 不绑定生成操作。
- 完成后重放返回原 `task_id`、媒体及已知 seed，`idempotent_replay:true` 表示直接读取原结果，不重复执行前置 LLM 或返回其临时参数报告。中途重启时，已提交的轮次仍按原任务读取；未提交轮次若无法按原输入与原工作流继续，会返回 409，不会悄悄重跑或混用新参数。
- 不带键的旧客户端继续按“最终工作流＋参数＋张数”在默认十分钟窗口内接回；失败/取消的轮次可重跑。要在窗口内有意再生成相同内容，用新的显式键。升级前未记录关联的多轮任务若不能还原完整批次，返回 `409 legacy_image_batch_unknown` 和首轮任务 ID，请先核对原结果。
- 带图请求先确认模型 `media_inputs.images` 有槽位，否则 400 `route_unsupported`。

### 视频：`POST /v1/videos` → `GET /v1/videos/{id}` → `GET /v1/videos/{id}/content`

`POST` 成功受理后返回 **202**（ComfyUI/工作流路径）或 **200**（Tela 原生路径）：`{"id":"<taskId>","object":"video","status":"queued",...}`。轮询详情：

```json
{"id":"...","object":"video","status":"completed","progress":1,"model":"...","urls":["http://.../media/..."],"media":[{"url":"...","storage_key":"...","mime_type":"video/mp4","filename":"..."}]}
```

`status` 是 OpenAI 词表 `queued / in_progress / completed / failed`（引擎内部 `running/succeeded/cancelled` 已被转换）。完成后 `GET /v1/videos/{id}/content` 流式返回已归档视频字节（支持 HEAD、单范围 `Range: bytes=...`、206/416；保留文件名）；未完成回 409 `video_not_ready`。

视频提交、参数预演和状态回读新增 `execution_route`：原请求模型 `requestedModel`、稳定模型 ID（若为模型目录记录）、实际工作流 ID 和当时标题 `workflowId/workflowTitle`、引擎 `engine`、场景 `scenario/requestedScenario`、参考数量及选路方式 `match`。Tela 另保留预设来源和已提交模型 `sourceWorkflow/nativeModel`；原引擎状态报告当前 checkpoint 时记录 `observedModel`。不参与 provider 参数与计费；同一个已接受的请求 ID 回原任务与其保存的路线，不再进行全能模型裁决。任务列表/详情从同一历史快照投影，无法确认旧任务子工作流时不会按当前配置猜测。

参考素材与 `seconds`/`size`/`seed` 等参数同图片端点；工作流的时长参数通过 `durationTarget` 等配置映射；Tela 使用原生 `frames` / `seconds`。具体参数由目标模型声明。

**固定工作流版本**（用于依据已确认的工作流计划去重）：

1. 请求 `GET /v1/models/{id}?video_workflow_plan=1&reference_count=0`，用本次实际参考图数量替换 `0`。响应禁止缓存；`workflow_revision` 为不透明版本字符串，无法固定时为 `null`。
2. 向 `POST /v1/videos/pinned` 发送原视频参数，并填入 `expected_workflow_revision`。版本不符时返回 409 `workflow_revision_changed`，不会提交任务；缺失或格式错误返回 400 `invalid_workflow_revision`。已受理的响应回传 `workflow_revision`。
3. 仅固定本地工作流图、执行配置和模型参数默认值，不固定外部模型权重。调试模式、云端执行、动态模型路由、工作流启用 LLM 和外部风格配方不走固定版本提交；普通 `POST /v1/videos` 保持可用。
4. Tela 固定预设纯执行使用 GET 附加 `executionOnly=1`，POST 附加 `executionOnly: true`。仅明确 checkpoint、已验证有序 LoRA 栈且回环服务的完整预设可固定，绑定默认参数、帧槽和服务地址；远程、调试及裸默认模型仍不提供版本。

**视频预览**（生成过程中看当前采样帧，不必等成片）：

- `GET /v1/videos/{id}` 在预览帧存在时带 `preview_url` 和 `preview: {mime, step, total, source?, url}`。`source=step` 是 KJ 逐帧桥，`source=node` 是工作流里 `PreviewImage` 节点的完成帧（图里恰好一个预览节点时自动识别，多个或没有就无预览）。轮询里**不含** base64，避免每次拉几 MB。
- `GET /v1/videos/{id}/preview` 回当前帧原始字节，`content-type` 按帧自身（`image/jpeg` / `image/webp` / `video/mp4` 都可能），`cache-control: no-store`；直接给 `<img>` / `<video src>` 用即可。无帧时 404 `preview_not_ready`，任务不存在 404 `video_not_found`，坏帧 502 `preview_invalid`。
- 该端点按请求 `Origin` 回显 CORS 头，浏览器跨域 fetch 也能取；鉴权仍按全局 token（`?token=` 或 Bearer）。
- 预览帧只在任务运行期间保留（内存、约 2 分钟 TTL），任务终态清除；错过了就看完成后的 `poster_url`——`GET /media/{storageKey}/poster` 是成品首帧 PNG（ffmpeg 抽帧，失败回 404）。

### 音频：`POST /v1/audio/speech`

同步回**音频字节**（不是 JSON），头里带 `x-task-id`、`x-params-used`、`x-params-ignored`；`content-type` 由产物决定。

### 文字：`POST /v1/chat/completions`

OpenAI 兼容上游原样转发，`stream:true` 走 SSE，以 `data: [DONE]` 结束。客户端可带 `reasoning_effort` / `reasoning` / `thinking` 控制思考等级；引擎按渠道配置的写法转换，上游 401/403 折成 **502**，不会把你自己的 key 误报成错的。

### 任务与媒体

- `GET /v1/tasks/{id}`：`{id,status,progress,model,error,media[],created_at,updated_at}`（内部状态词表）。
- `POST /v1/tasks/{id}/cancel`：取消任务（多段任务会取消其子任务）。
- `GET /media/{storageKey}`：产物字节。storageKey 含 `/`、`:`、中文时整段编码。带 `Origin` 时会回显 CORS 头；`GET /media/{key}/poster` 是视频首帧 PNG。
- `GET /v1/events`：SSE 事件流，含 `after` 游标，可用来代替轮询。

## 5. 错误、降级与超时

错误统一形状：

```json
{"error":{"message":"模型不存在：xxx","type":"invalid_request_error","code":"model_not_found"}}
```

常见 `code`：`model_required`、`model_not_found`、`route_unsupported`（图生图模型没带参考图，400）、`n_too_large`、`video_not_found`、`video_not_ready`、`preview_not_ready`、`preview_invalid`、`upstream_error` / `upstream_unreachable`（502）、`workflow_missing`（404）。鉴权失败回 401。

**Tela 预设也支持独立 LLM 前置解析**：资源库 → Tela 工作流 → 编辑参数，可设置开关、文字模型、思考等级、提示词格式、额外指令、超时和输出 Token 上限。新转换时复制原工作流的 LLM 配置，重新转换保留已编辑的预设配置；旧预设保持关闭，用户可从原工作流复制或手动开启。普通视频请求（包括参数预览）仅在开启时调用文字模型；明确请求参数及预设已设定的参数优先，其他建议仅在原生 Tela 校验通过后采用。实际提交的优化提示词与解析记录显示在任务详情的前置解析事件中。`keep_prompt:true` 保留原文，`executionOnly:true`、固定纯执行和 mock 均不调用解析器。不会将参考媒体、ComfyUI 节点参数或模型/LoRA 文件设置交给解析器。

**LLM 前置解析失败不阻断生图**：工作流开了前置解析时，解析出错（没模型/超时/坏 JSON）会退回「原样提示词 + 空参数」，图照出；全能模型路由失败退回场景默认工作流。错误原因写在响应的 `llm.error` 和生成日志里。调试 mock 开启时解析会主动短路，不打真实文字渠道。

**提交超时 ≠ 没提交**：图片/音频是同步端点，客户端读超时（如 90s）时任务通常已在引擎里 `running`。**不要重提**——重复请求不代表恢复原任务，可能创建另一条执行；应先按原任务 ID 或图片的幂等键核对。先查 `GET /api/tasks?limit=8` 按 `createdAt` 找任务，或记下响应头/回执里的 `task_id` 继续轮询。同步端点超时会回 504 并带 `task_id`。

## 6. 接入自检清单

1. `GET /health` 看 `ok:true`、`stale:false`（有 token 先带上）。
2. `GET /v1/models` 按 `capability` / `model_type` 选模型，记下 `media_inputs`。
3. `GET /v1/models/{id}` 读 `parameter_spec` / `standard_params.supported`，渲染参数控件。
4. 用同一个 `model` 打一次 `dry_run:true`，核对 `values` 和 `standard_mapped`。
5. 去掉 `dry_run` 真跑一次，图片/音频用 `task_id` 查任务，视频按 HTTP 200/202 → 轮询 → `/content` 走完。
6. 用 `GET /media/{storageKey}` 验证产物字节可下载（客户端可能在 Node 里直接 fetch，URL 必须是绝对地址）。

中文模型名 + 长提示词建议用 Python `urllib` / `requests` 显式 UTF-8 发包；git-bash 的 `curl -d` / `-F` 会把中文按 GBK 发出去，报「模型不存在」。

## 7. 控制面（运维参考，非接入必需）

`GET|POST /api/models`、`GET|PUT|DELETE /api/models/{id}`；`/api/workflows*`；`GET /api/tasks`；`GET /api/logs`；`GET|PUT /api/debug`；`/api/text-channels*`；`GET|PUT /api/settings`；`GET|PUT /api/llm`；`GET /api/stats/*`。工作流名在 `/api/workflows/{name}` 里要带目录和 `.json` 并整段编码。控制台入口 `http://127.0.0.1:<port>/`。

### 统一任务记录

- `GET /api/runs`：同一次执行的任务、日志和产物汇总为一条记录。按 `status=active` 可筛排队中或运行中，也可按具体状态、`q`、`model`（含工作流）、`platform`、`from/to`（ISO 时间）过滤。用 `limit/offset` 分页，`total` 是合并和过滤后的总数。列表仅返回简要错误、提示词摘要和有限的产物预览。
- `GET /api/runs/{id}`：读取单条记录的完整日志快照、任务事件和产物。路径参数整体 URL 编码，格式为 `task:<runtimeTaskId>` 或 `log:<logId>`。任务被正常清理但日志仍保留时，仍使用原来的 `task:` ID，只是不再提供取消等在途操作。没有运行任务 ID 的历史日志保持独立。
- `GET /api/runs/summary`：按工作流统计同一套执行记录，不会把同一任务和它的日志各算一次。
- `DELETE /api/runs/logs`：传入已结束记录的 `{ids:[...]}`，只清理这些记录关联的生成日志，保留任务、事件和媒体文件。如有仍在执行、待确认或已不存在的记录，整批不删除。

`/api/tasks` 和 `/api/logs` 保持兼容；控制台旧日志链接仍指向任务页。

## 8. 参数寻址与协议符合度（实现细节）

### 自定义参数怎么走 OpenAI 协议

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

优先级：`overrides` > `params` > `fields` > 未知顶层键 > 标准别名（`size`/`seed`/`steps`/`seconds`）。对于声明从 `size` 派生的几何字段，显式尺寸优先于 `fields` 中可能陈旧的默认值；若确实需要手动覆盖，请使用 `overrides` 或 `params`。原生 H3 百万像素派生工作流的模型详情另返回 `video_size`，其中 `tiers` 给出可请求尺寸、实际派生的 MP 和一采估算尺寸，估算不等同于最终产物分辨率。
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

### OpenAI 协议符合度（实测）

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
| `chat.completions.create(...)` | ✅ | 已配置的 OpenAI 兼容文字渠道转发（含 `stream:true` SSE） |
| 错误体 | ✅ | `{error:{message,type:"invalid_request_error",code}}` |

刻意不做的部分（不是漏）：

- **`n` 只表示期望返回的图片数**：单次工作流可能输出多张；网关只在不足时安排后续轮次，并按原批次回执处理重放。
- **`/v1/embeddings`、`/v1/audio/transcriptions`、`/v1/files`、`/v1/responses` 不实现**：引擎是生成侧，不是通用网关；需要这些能力请直接接上游。
- **`user`、`style`、`quality` 等不影响图图的字段**：能透传给上游渠道就透传；走本地工作流时忽略（工作流没有对应入口）。



## 9. 实验性功能：动态 LoRA

> **实验性**：接口和落图行为可能调整。默认不启用——只有请求里显式带 `loras` 才生效，不带时与旧行为完全一致。

按请求传入 LoRA 列表，引擎在本次执行的**图副本**上追加 LoRA 链（保留工作流原有的 LoRA 节点，新 LoRA 按传入顺序接在链尾），
不需要在工作流里预置节点，也不会写回磁盘上的工作流文件。

```http
POST /v1/images/generations
{
  "model": "...",
  "prompt": "一只猫",
  "loras": [
    { "name": "xxx.safetensors", "strength": 0.8 },
    { "name": "yyy.safetensors", "strength": 1.35 }
  ]
}
```

- 适用范围：`/v1/images/generations`、`/v1/images/edits`、`/v1/videos`、`/v1/audio/*`。控制台工作流页的 `POST /api/workflows/{name}/run` 暂不支持（它只接 fields）。
- 也可写在 `params.loras`；两种写法等价，顶层优先。
- 字段别名：名称认 `name / lora_name / file / lora`，强度认 `strength / strength_model / weight`（字符串数字也可以）。
- 强度范围 `0–2`，缺省 `0.8`；跑飞的收敛到边界并给出告警。一次最多 12 个，坏项跳过并告警，不会拖垮整次生成。
- `dry_run:true` 的回参里能看到 `values.__loras` 与 `experimental: ["dynamicLoras"]`；真实请求也带这个实验标记。
- 任务与生成日志里记 `dynamic_loras` / `params.dynamicLora`，包含实际落图的节点 id、名称、强度、追加位置 `appendedTo`、保留的原 LoRA `existingLoraIds` 与告警，可据此核对是否真的挂上。
- 前提：工作流图里要有模型源（`UNETLoader` / `CheckpointLoader` 等）及其下游消费者；找不到会明确报错，不会静默跳过。
- 控制台「试用」页模型参数里有「动态 LoRA（实验性）」录入区，可直接增删并点「预演参数」核对。

## 10. 风格配方库（保存/应用/删除）

把当前的一组动态 LoRA 连同底模存成配方，下次一键回填。配方落在引擎自己的 `runtime_settings`（key `styles.recipes`），与画布数据库无关。

- `GET /api/style-recipes?baseModelId=<可选>` → `{ data: StyleRecipe[] }`
- `POST /api/style-recipes` → body `{ id?, label, baseModelId, loraSlots: [{name, strength}] }`，返回保存后的配方
- `DELETE /api/style-recipes/{id}` → `{ ok, id }`

`StyleRecipe = { id, label, baseModelId, loraSlots, missing, missingModel, missingLoras }`。`baseModelId` 口径固定为 `/v1/models` 里的 `id`（即模型名称）；旧的唯一别名仍可解析到原登记模型，无法确定的旧配方保留原值并提示失配。模型管理与对外目录不再提供别名字段。底模/LoRA 缺失同样只报不换，`loraSlots` 原样保留。每条配方最多 10 个 LoRA（全局动态上限仍是 12，不受影响）。

生成请求可以直接带配方 id，服务端按 `(styleRecipeId, model)` 查库并展开成同一条动态 LoRA 通道：

```http
POST /v1/images/generations
{
  "model": "<publicModel().id>",
  "prompt": "一只猫",
  "styleRecipeId": "<配方 id>"
}
```

- 也可写在 `params.styleRecipeId`；显式传了 `loras` 时以 `loras` 为准，不再展开配方。
- 配方 id 匹配不到对应底模的配方时静默忽略，行为与不带该字段完全一致。
- 应用链路复用 `parseDynamicLoras` / `applyDynamicLoras`：**追加**到工作流原 LoRA 链尾，不会用 `setLoraChain` 覆盖预置链。H3 的 `loraSlots` 属于 bridge/runtime-params，不走这里。
- 控制台「试用」页动态 LoRA 区提供保存/选择应用/删除入口；应用只回填输入框，改完再生成。

## 11. Tela 视频引擎

### 接入原生异步 API

在另一个进程启动 [`tela serve`](https://github.com/sfumato-ai/tela/blob/main/docs/cli.md#persistent-server--tela-serve)，加载支持所需生成模式的 H3 checkpoint。设置 `COMFYUI2API_TELA_URL=http://127.0.0.1:8765` 后重启 Media2API（配置可执行文件而未指定 URL 时，使用默认 Tela 地址），`GET /v1/models` 会列出 `tela-h3`。可用 `COMFYUI2API_TELA_MODEL` 指定 Tela 已安装的 checkpoint；若 Tela 鉴权已启用，使用服务端环境变量 `COMFYUI2API_TELA_API_KEY`。未配置 URL 时原有模型和工作流不变。

- `POST /v1/videos`：请求示例 `{"model":"tela-h3","prompt":"镜头缓慢推近一只猫","size":"1280x704","seconds":6}`。也支持同时传 `width` 和 `height`，两边均须为 32 的倍数；可用 `frames` 代替 `seconds`，帧率为 24。模型会将时长对齐到支持的帧数。支持 `seed`、`steps`、`negative_prompt` 和 `audio`（`generate` / `forced` / `none`）。
- 参考：`images`、`videos`、`audios` 可传有序 data URI 数组，或用 multipart 上传；`first_frame`、`last_frame` 为单独的首尾帧，不占普通参考图的序号。素材合计不超过 32 MiB。不接受 URL 或上游文件路径。
- 兼容 Tela 官方视频输入：`input_reference`（data URI 或 `{image_url: data URI}`）、`refs`、`first-frame`、`last-frame`。JSON 的普通图片按 `input_reference`、`refs`、`images` 的顺序编号；首尾帧不占号。`refs` 可交错放图片、视频和音频，根据 MIME 分到三类，各类内部保留原序。图和视频参考项可含 `size`、`window`、`prompt_only`；图片 `size` 支持正整数 `WxH`、`match`（按渲染像素面积匹配）或 `max`（短边上限 2048，不放大），视频尺寸仅接受正数 `Xmp`，独立音频不能设尺寸、窗口或仅提示词。multipart 同一类素材可混用文件和 data URI，编号按表单原序；文件上传本身不能附带 per-ref 选项，需要选项时用 JSON 请求，或在 multipart 文本 `refs` 字段里传 JSON 对象（如 `{"data":"data:image/png;base64,...","size":"max"}`）。重复首尾帧、远程链接和 `file_id` 在提交前拒绝。见 [Tela HTTP 解析器](https://github.com/sfumato-ai/tela/blob/1e3c35d16d03945dd45a3a17facdb3b87eabf5b2/native/apps/tela/serve/routes.cpp) 与[官方 ComfyUI 节点](https://github.com/sfumato-ai/tela/blob/1e3c35d16d03945dd45a3a17facdb3b87eabf5b2/comfyui/tela_nodes.py)。
- 转换后的 FL2VA / I2VA 预设会公布 `required_frame_inputs`：指定首尾帧或仅首帧。推荐直接按 `first_frame`、`last_frame` 上传；也接受不混用具名帧、张数恰好匹配的有序 `images`（先首后尾）。缺帧返回 400，未提交生成。素材文件不进入预设。旧版预设请从原工作流重新转换。
- 只有已识别活动输出链上的同名采样器和单阶段完整手动 Sigma 序列会迁移。请求可用 `sampler`、`knots` 覆盖；`knots` 与 `steps` 二选一。ComfyUI 调度器名称、自定义或多阶段采样器不会冒充等价配置，转换预览会说明差异。来源：[Tela H3 选项](https://github.com/sfumato-ai/tela/blob/fccaaa5341ef57205527d1e80ca2568691437f28/native/src/models/h3/options.cpp)、[公共采样器与 HTTP 策略](https://github.com/sfumato-ai/tela/blob/fccaaa5341ef57205527d1e80ca2568691437f28/native/src/engine/options.cpp)。
- 用 `dry_run=true` 本地检查请求，不联网也不入队。直接调用 Tela 不使用 ComfyUI 工作流，不支持 `/v1/videos/pinned`。
- Tela H3 普通参考图尺寸模式：工作流库 → Tela 预设 → 编辑参数可选择 `match`（按输出像素面积等比缩小）或 `max`（短边上限 2048，不放大小图）。HTTP 网关接受 `ref_image_size`，请求值覆盖预设；空字符串沿用预设，JSON null 不使用预设模式。仅在未明确指定单张参考图 `size` 时，网关将选项写入该图片的原生 `refs[].size`；首尾帧、参考视频、音频及图片顺序不变。dry_run 返回实际 `reference_image_sizes`（如有显式尺寸），不提交生成。
- 原生多镜头 `shots` 尚未适配，指定该字段会在提交前返回错误。可设置 `preview`（布尔值或 `auto` / `on` / `off` / `linear` / `vae`，其中 `auto`、`on`、`vae` 支持 `:fps=<N>`，0 < N ≤ 24，或 `:fps=full` / `:fps=auto`）。工作流库 → Tela 预设详情 → 编辑参数可设置默认预览模式和帧率（默认不指定）。每次请求显式指定的顶层 preview 优先于 fields.preview（包含全能模型选流到 Tela 的情况），再优先于预设；省略或空字符串使用工作流默认值，再回退到 Tela 服务默认设置（官方默认关闭）；JSON null 显式继承服务。修改预设不会影响已提交任务。若已启用或原任务已有预览帧，视频状态含 `preview_url` 与 `preview.source=tela`；同一任务的 `GET /v1/videos/{id}/preview` 使用相同鉴权取最新 PNG，附带 `X-Tela-Preview-Step`、`X-Tela-Preview-Steps`、`X-Tela-Preview-Seq`（上游提供时）。等待首帧、任务结束或没有预览时回 404，不影响生成状态。实时帧不落库成成片；
- 从 `GET /v1/videos/{id}` 查询进度或错误，从 `GET /v1/videos/{id}/content` 下载本地归档的 MP4。重启时根据原 Tela 回执继续查询，不自动重发生成请求。网关按原回执取消排队或运行中的任务。原任务端点须明确回执 `deleted: true`；含 `id` 或 `object` 时必须对应原任务与 `video.deleted`。排队任务兼容只回 `{ "deleted": true }` 的旧适配器；运行中任务要求完整原 ID 和删除对象；空 2xx、`deleted: false` 或身份不符均不算取消，仍查询原任务。


#### 从 H3 工作流保存 Tela 预设

在控制台的已保存 H3 视频工作流详情点「转为 Tela 工作流」，预览可用参数后保存。原工作流和其执行设置不变。Tela 工作流单独列在工作流库，可以从那里进入试用页或删除该预设。每个源工作流有一个独立且稳定的模型 ID；源流修改后不会自动重写预设，同源再次转换会更新该 ID 的默认值。

- 预览：`GET /api/workflows/{encoded_name}/tela-conversion`。
- 保存：`POST /api/workflows/{encoded_name}/tela-conversion`，请求体 `{"revision":"<预览返回的 revision>"}`。预览过期时返回 409，请重新预览。保存只查询 Tela 模型目录，不会生成视频。
- 管理：`GET /api/tela-workflows`；`POST /api/tela-workflows/{preset_id}/duplicate`（可选 `{"title":"副本"}`）独立复制已保存预设及全部参数、checkpoint、LoRA、首尾帧槽位，保留原 ComfyUI 来源，不改绑原模型；`PUT /api/tela-workflows/{preset_id}` 编辑已保存参数；`DELETE /api/tela-workflows/{preset_id}` 只删除预设。`GET /api/tela-workflows/checkpoints` 返回模型/LoRA/采样器候选。未配置 Tela 时仍可保存和管理。
- 配置 Tela 后，预设以 `driver: "tela"` 出现在 `GET /v1/models`；模型详情包含 `source_workflow` 和 `defaults`。执行用普通 `POST /v1/videos`，`model` 填预设 ID，和直接调用 `tela-h3` 使用同一套接口。`prompt` 按次提供，`dry_run: true` 可验证生效参数而不调用上游。

#### 第二个 Tela 端点：MAGI-2

MAGI-2（AIwood Tela `tela-next.exe`，沙盒外另起常驻进程）作为独立 Tela 家族接入，不与 H3 共用端口、进程或受管交接：

- 配置：网关启动前设置 `COMFYUI2API_TELA_MAGI_URL=http://127.0.0.1:8768`（可选 `COMFYUI2API_TELA_MAGI_MODEL`、`COMFYUI2API_TELA_MAGI_API_KEY`）；也支持在运行时设置写入 `tela.magi.url` / `tela.magi.model` 后重启网关生效。未配置时 H3 行为不变。
- 模型与预设：登记模型 `magi2`（显示名 `MAGI-2 Tela`）出现在 `GET /v1/models`，`GET /v1/models/tela-magi2` 提供裸模型详情；MAGI 预设 ID 为 `tela-magi2-preset-<24 位十六进制>`，带 `family: "magi2"`，可经 `/api/tela-workflows` 列表、编辑、复制、删除。MAGI 预设不经 H3 工作流转换创建，保存于同一 `tela.presets.v1` 设置。
- 参数差异：默认尺寸 `608x352`、默认 1 秒；`size` 仅要求 1–4096（不要求 32 的倍数），支持 `fps`（1–120，默认 12.5）；其余 `seconds/frames/steps/seed/cfg/audio` 与 H3 相同。采样器根据 [Tela 原生 CLI](https://github.com/sfumato-ai/tela/blob/main/docs/cli.md) 按模型家族校验：MAGI-2 支持 `euler/res_2s/dpmpp_2m/unipc`；H3 支持全部 11 种（包括 `unipc`）。旧版本 Tela 须更新才能使用新采样器，已有预设不会自动改写。模型详情的 `family` 为 `magi2`，`fields.step` 为 16。
- 执行：`POST /v1/videos` 的 `model` 填 `magi2` 登记模型名、`tela-magi2` 裸模型名或预设 ID，走普通 Tela 任务链路；MAGI 端点不参与 `local-engines` 的显存交接（只有 H3 一个受管槽位）。
- 按需启动：MAGI 端点为回环地址（`127.0.0.1` / `localhost` / `[::1]`）且网关未显式传入 `options.telaMagi` 时，网关在提交任务或恢复旧任务前自动探测 `/health`，离线则启动 `tela-next.exe serve`（独立进程，不随网关退出）并等待就绪；已在线则直接复用。用 `COMFYUI2API_TELA_MAGI_AUTOSTART=0` 或运行时设置 `tela.magi.autostart: false` 可关闭。路径与预算用 `COMFYUI2API_TELA_MAGI_ROOT`（默认 `D:\TelaMAGI2`）、`_EXE`、`_MODELS`、`_WORK`、`_LOG`、`_VRAM`（默认 `12gb`）、`_RAM`（默认 `40gb`）覆盖。
- 服务端要求：MAGI-2 INT4 ConvRot 约 245 GB 权重按磁盘流式加载，启动时须显式 `--vram-budget` / `--ram-budget`（"auto" 在该构建按 0 处理）并使用 `--start-free`（常驻权重约 28 GB 显存）；自动启动固定采用该配置，手动启动可用 `scripts/serve-tela-magi.ps1`。
- 仅迁移 Tela 可验证的尺寸、时长或帧数、种子、步数和安全的音频模式。运行时显式的 `size` 或 `width`＋`height`，以及 `seconds` 或 `frames`，会覆盖预设相应默认值。Tela 固定 24 fps；提示词、参考素材、LoRA 权重文件、文本编码器/VAE 路径和 ComfyUI 专用节点设置不会复制。可等价表示的 LoRA 栈配置按下文迁移。 预设中强度 0 表示禁用：保留编辑记录，实际提交时跳过该项；显式清空启动默认栈仍生效。此功能不将 ComfyUI 节点图转换成可逐节点运行的图。

转换预览从 H3 模型加载器读取原模型名，并查询 Tela 的视频模型目录。唯一同名模型会自动选中；其余情况需显式选择。POST 可传 `checkpoint`（预览中的 Tela 模型 ID）。离线转换可保存原模型名，但未绑定的预设不会提交任务；配置服务后重新预览并绑定。保存的模型 ID 优先于实例默认配置，真实异步提交及 dry_run 使用同一选择。

## 12. 本机引擎运行管理

### 从控制台启动本机 ComfyUI / Tela

在「系统 → 实例 → 本机引擎启动」保存 GPU 编号、ComfyUI 显存模式或 Tela 空闲卸载时间，再点对应的启动按钮。参数保存在 Media2API，下次启动生效。它不会重启在线实例，也不会执行 Docker 容器之外的宿主机程序。

启动前先在 **Media2API 服务进程** 配置以下本机引擎路径。默认绑定 127.0.0.1 时，可直连本机控制台查看状态并控制进程，无需令牌；非回环监听需要 `COMFYUI2API_TOKEN`（或 `--token`）和 Bearer 请求头。免令牌模式不支持反向代理或转发端口。

- ComfyUI：`COMFYUI2API_LAUNCH_COMFYUI_EXE` 为已安装的 Python 绝对路径（便携版可指向内置的 python.exe），`COMFYUI2API_LAUNCH_COMFYUI_ROOT` 为包含 main.py 的目录。使用控制台已选的本机 ComfyUI 地址作为端口来源。
- Tela：`COMFYUI2API_LAUNCH_TELA_EXE` 为 Tela 可执行文件绝对路径，`COMFYUI2API_TELA_URL` 为同机服务地址；配置了可执行文件而未指定地址时，使用 `http://127.0.0.1:8765`。即使完全未配置 Tela，控制台也会检查默认端口是否已有 Tela；发现在线只更新状态，不自动注册生成模型或接管进程。已使用 Tela API key 的部署沿用 `COMFYUI2API_TELA_API_KEY`。

**取消运行中的 Tela 视频。** 画布或控制台取消会先对原生精确 ID 调用 DELETE。部署支持原生中断时直接采信肯定回执。若 Tela 返回 409，且原任务属于网关亲自启动的专用进程、网关及上游都没有其他正在准备/排队/执行的工作，网关对同一子进程先请求退出，必要时终止它。只有看到真实退出且原端口已释放，才返回 `remoteCancellation.state=confirmed, mechanism=managed_process_exit`。后续生成按需重新启动；不补发原任务。收到 404、超时或无肯定回执不会触发强停。另有作业时保留队列、继续核实。Windows 仅操作配置的直接 .exe，不通过 taskkill 或按名称/进程树查杀。

自行启动、远程或网关重启前的进程不能被接管。若要共享原生 Tela 给其他软件，请设置 `COMFYUI2API_TELA_SHARED=1`（已有服务端原生 API key 也保留共享行为）：可按原任务原生取消，但不允许强停进程。未设置共享时，由网关启动的专用 Tela 使用每次启动的新内部凭据；只从网关端点提交，画布无需配置这个凭据。凭据不写任务和配置接口；私有数据目录中的实例文件仅供网关重启后查询旧回执，不能据此结束旧 PID。不要把启动器指向会把 GPU 工作移交给独立守护进程的代理或外壳。
- 高级参数由部署者在 `COMFYUI2API_LAUNCH_COMFYUI_ARGS` 或 `COMFYUI2API_LAUNCH_TELA_ARGS` 设置为 JSON 字符串数组（例如 Tela 的 `["--checkpoint","h3.safetensors"]`），不使用 shell。监听固定在 127.0.0.1，端口取现有引擎地址；网页不接受命令、路径或任意参数。远程引擎仍沿用独立部署。
- ComfyUI 控制台可明确选择 SageAttention（`--use-sage-attention`）或 PyTorch SDPA，并设置预留显存 GB（`--reserve-vram`）。默认继承原服务端参数；显式选项只替换对应参数组，下次启动生效。Sage 需要安装兼容的 Python/CUDA 组件，日志确认实际生效，不能仅凭启动参数保证速度。H3 工作流级专用加速独立于全局选项。
- 启动日志写在数据目录的 `engine-logs/comfyui.log` 和 `engine-logs/tela.log`。引擎独立运行，关闭控制台或重启 Media2API 不会主动关闭已启动的引擎。

已有服务端令牌的部署，控制台 API 仍要求 Bearer header，不接受 URL token。无令牌的本机控制台从同一地址发起写操作时携带 `X-ComfyUI2API-Local-Engine: 1`：`GET /api/local-engines`、`PUT /api/local-engines/{comfyui|tela}/settings`、`POST /api/local-engines/{comfyui|tela}/start`（不带启动参数）。引擎通过自己的健康接口报告在线；端口被别的程序占用时不会再启动。

#### 从右上角查看引擎输出

点右上角 **ComfyUI / Tela → 运行日志**。无需重启引擎，可以搜索、只看错误、暂停跟随滚动，并复制或下载当前筛选结果。关闭引擎后仍能看最后的输出。日志来自网关启动进程时的合并 stdout/stderr；不猜测每行来自哪个流。引擎自己打印的时间戳照原样保留，面板额外显示文件更新时间。外部自行启动的进程应在原终端查看。

- `GET /api/local-engines/{comfyui|tela}/logs` 只读相应固定日志文件，沿用引擎管理访问控制。不接受文件路径。返回最近 64 KiB 内至多 400 个完整行，截断处和敏感信息会标明。带上前次的 `?revision=…`，内容未变化时不重复传输。下载仅包含当前筛选后的脱敏文本。
- Windows 桌面上通过本机回环地址直接访问时，可以点 **打开本机终端**，在引擎的已配置目录开一个新窗口。命令在 Windows 窗口中手动输入，不是连接现有服务进程的 stdin。浏览器没有发送命令、路径或参数的接口；远程、代理、非桌面部署不提供此操作。

#### Windows：确认启动器拿到的是哪一套配置

1. 在 Windows「编辑账户的环境变量」中设置上面列出的变量。EXE 填文件本身，ROOT 填含 `main.py` 的目录；含空格的路径不加外层引号。令牌沿用部署者管理的值，不要把它贴到日志、URL 或命令历史里。启用服务端令牌后，使用此网关的其他客户端也必须配置匹配的令牌。
2. 在原先启动 Media2API 的终端，从本仓库运行 `powershell -NoProfile -File .\scripts\serve-local.ps1 -CheckOnly`。`InProcess` 是该终端传给子进程的值是否存在，`InUser` 是当前 Windows 账户的用户级配置是否存在，`Same` 说明两者是否相同。只显示布尔值；这不是对其他账户的 Windows 服务或已经运行的进程的检测。
3. 若两列不同，关闭旧的启动器（包括长期打开的 IDE/终端宿主），从开始菜单新开 PowerShell，再按原方式重启。画布托管时要重新启动真正启动网关的 `dev:local` 父进程，仅重启子进程可能仍会继承旧值。不要同时启动第二个网关。
4. 单独运行本网关时，也可以在停好旧网关后使用 `powershell -NoProfile -File .\scripts\serve-local.ps1 -UseUserEnvironment -Port 8300`（端口换成自己的）。此模式明确选择当前用户保存的启动相关变量，清除本次进程中已不在用户级配置的对应变量；仅影响这次子进程，不改注册表、浏览器、其他进程或令牌。若依赖仅在终端或机器作用域设置的值，**不要加该开关**。这个前台辅助入口只绑定 127.0.0.1；高级部署和服务账户仍按原命令启动。
5. 确认新进程显示「回环直连免令牌」或「服务端令牌已配置」，并在「实例」检查路径和运行状态。启动后，ComfyUI 通过 `/system_stats` 验证在线，Tela 通过 `/health` 验证在线；网关本身的 `/health` 不代表 GPU 引擎已就绪。失败时查看对应的 `engine-logs` 日志，不用提交生成任务。

### 输出图库

控制台的侧栏「输出图库」展示通过 Media2API 已归档的图片和视频，包括 ComfyUI 与 Tela 的产物。可按类型筛选、预览和下载，查看与归档键严格对应的任务参数，并明确确认后永久删除。桌面端将指针移到视频卡片上可静音预播。图库不扫描其他程序的输出目录，也不展示参考图等输入素材。

`GET /api/output-gallery?kind=all&limit=24` 按归档时间倒序返回 `{data,next}`。类型支持 `all`、`image`、`video`，每页最多 50 个产物。可用 `q` 参数按显示文件名搜索（字面子串，最多 200 字符，ASCII 字母不区分大小写）。翻页时把返回的 `next` 原样作为 `after` 参数，并保留相同的 `kind` 和 `q`。

`GET /api/output-gallery/{id}/parameters` 读取可核实的任务/历史参数，旧数据缺失时不猜测。`DELETE /api/output-gallery/{id}` 请求体须显式给出 `{"confirmId":"<原 storageKey>","permanent":true}`，成功才移除图库归档。`id` 必须整体 URL 编码；此删除不可恢复。


### 真实生成请求按需启动本机引擎

先按上面的“本机引擎”说明配置可信可执行文件（ComfyUI 还需根目录）。真实生成默认按需启动，设置 `COMFYUI2API_LAUNCH_ON_DEMAND=0` 并重启网关可关闭。

图片（生成/编辑）、视频（包括 pinned）、语音及控制台工作流“运行”在选定本机 ComfyUI 后，先检查该地址的 `/system_stats`。Tela 视频/预设只检查自己的 `/health`；`ready:false` 会等待，不重启。已在线的服务直接复用，其他回环进程占用端口会报错。仅已授权的本机直连或有效的 `Authorization: Bearer` 请求能触发启动，查询参数令牌不能启动本机进程。使用“实例”页已保存的启动设置，不接收请求里的路径、命令或启动参数。两种引擎互不代启；RunningHub、远程引擎、已接受任务的查询/重连、模型列表、健康检查和 `/v1` 的参数试跑不会启动本机进程。

等待发生在向上游发送真实生成请求**之前**。进入引擎准备阶段可能先建立本地任务行，便于在任务页查看等待和启动日志；纯资源拒绝仍可能没有任务记录。并发请求共享预热，保留各自的生成任务。代理和客户端的 HTTP 超时应涵盖预热时间。默认等待 120 秒；可设 `COMFYUI2API_LAUNCH_TIMEOUT_MS` 为 100–600000 的整数毫秒。超时返回 HTTP 504（`local_engine_start_timeout`），本次生成尚未提交；仍在启动的子进程不会被杀掉，后续请求不会重复启动。查看数据目录 `engine-logs/comfyui.log` 或 `engine-logs/tela.log` 后重试。启动失败不会在后台重放原请求；正常提交后的重试/恢复仍遵循各接口原有的幂等契约。

### 同机 Tela 与 ComfyUI 的显存、内存交接

两套本机地址接到同一个 Media2API 网关后，手动启动与真实生成共享按到达顺序处理的入口。切换时先等原引擎的准备中请求、已接受的任务（含长视频分段）和上游队列都结束，再让网关启动的那个子进程退出。网关同时确认原进程退出、原端口不再监听，才准许另一个引擎启动或接单。不会为切换取消旧任务。相同引擎可继续并行使用，但后到的请求不会抢在已排队的另一引擎前面。

- 推荐按上文配置两套本机启动器，保留默认按需启动（或显式设置 `COMFYUI2API_LAUNCH_ON_DEMAND=1`），并把生成请求统一发给这一个网关。初次接入若已用其他启动器单独运行，请等任务结束后从原启动器退出。未启用按需启动时，首次离线目标仍需手动启动；本次网关曾为交接退出的受管引擎，可由已授权的新任务按原配置唤回。
- 快捷控制与本机引擎面板显示等待交接的请求数。状态接口每行新增 `resourceHandoff: { waiting, peer }`，这是提交前的等待；此时还没有新上游生成任务。等待默认最多 10 分钟，可用 `COMFYUI2API_HANDOFF_TIMEOUT_MS` 配置 100–3600000 毫秒。前置等待超时或客户端断开，不会在后台补交；已提交的任务仍按原任务生命周期处理。代理和客户端的有效响应头超时需要覆盖交接与启动时间（例如设为 300 秒的客户端会先断开）。
- `local_engine_handoff_external` 表示另一个引擎的端口已有外部进程，或上次网关留下的子进程可能仍存活。若该进程经 OS 级身份核验与已配置启动器完全一致（同一可执行文件绝对路径、ComfyUI `main.py` / Tela `serve` 入口与端口），且其上游队列空闲、网关无在途任务，网关会在停止前再次核验 `pid/born/signature` 后安全结束它，并等待端口释放，再放行另一个引擎——无需手动到原启动器关闭。身份不明、仍在跑任务或退出无法核实时仍返回 `local_engine_handoff_external`，请用原启动器核对并关闭，或使用本机引擎面板的显式两阶段身份核验关闭。自动交接绝不会仅凭旧 PID、端口或进程名终止程序。ComfyUI 的 `/free` 接收回执和 Tela 的显存停放都不能证明主机内存已释放，因此不能用它们代替上述交接。
- 作用范围是网关调度的本机引擎和各自的配置地址；RunningHub、远程推理、试跑、历史查询不参加切换。直接向底层进程提交、另一个网关、或自定义工作流节点再启动的外部程序，均不受这把锁约束。不要混用这些入口。验证的是两个指定引擎的进程生命周期，不是整机 RAM/VRAM 归零，也不会清理其他程序。

### Tela 转换预设的 LoRA

新预设保存出片采样路径上的 LoRA 文件名、强度和顺序，忽略未启用、旁路和明确零强度的适配器。LoRA 仍须预先存在于 Tela 的模型搜索目录，转换不复制或下载模型。ComfyUI 子目录名仅供原环境定位；预览会提示在 Tela 中按裸文件名查找，请核对是同一文件（勿放同名的不同权重）。

需要包含 [Tela PR #419](https://github.com/sfumato-ai/tela/pull/419) 的版本。网关在异步视频请求的 `options` 中先发 `lora=none`，再按原顺序发 `lora=<裸文件名>:<强度>:branch`，包括明确无 LoRA 时清空服务默认栈。旧版 Tela 会明确报错，不会无 LoRA 重发。旧预设需从原工作流重新转换（保留原模型 ID）。无法等价表示的重复文件、已生效的 CLIP LoRA、动态或不识别的 LoRA 分支会阻止转换。

### 顶栏本机引擎控制

控制台右上角的 ComfyUI、Tela 入口分别报告引擎状态。启动仍使用实例页的已保存设置和服务端固定启动配置。兼容的受管实例关闭与取消启动端点是 `POST /api/local-engines/{comfyui|tela}/stop`，请求体为 `{"instanceId":"<状态接口返回的当前受管进程标识>"}`，遵循和启动相同的本机直连或 Bearer 授权规则；同一请求可附加 `"force": true` 强制关闭。网关重启后不会接管仍存活的旧进程参与自动交接或任务取消。

受管实例的受控重启端点是 `POST /api/local-engines/{comfyui|tela}/restart`，遵循与启动/关闭相同的授权规则，请求体可选 `{"instanceId":"<当前受管进程标识>","force":false}`。仅对当前网关持有且标识匹配的受管子进程生效；外部自启实例、地址变化、正在启动/退出或更新中一律返回 409。默认仅在没有准备、排队或执行中的任务时允许，先对该确切子进程发退出请求（跨越刚启动保护与卡死时的队列探活超时），等子进程与端口真正释放后按单一来源命令重新拉起并等待健康检查；`"force": true` 才允许先收敛在途任务。被中断的任务只做收敛、永不自动重投。

受管子进程启动时只传递与解释器无关的环境变量：过滤父进程的 `PYTHONPATH`、`PYTHONHOME`、`VIRTUAL_ENV` 等路径覆盖，仅保留 `PYTHONIOENCODING`、`PYTHONUTF8`、`PYTHONDONTWRITEBYTECODE`、`PYTHONNOUSERSITE` 等编码/字节码开关，避免从 IDE、Hermes 或虚拟环境启动网关时用错的 site-packages 劫持便携 Python。受管进程在启动 10 秒内（可由 `COMFYUI2API_BOOT_FAILURE_MS` 调整，100–60000 毫秒）非正常退出时，退出码与脱敏日志摘要会写入持久化诊断并在 `GET /api/local-engines` 的 `phase:"failed"` / `error` 中呈现，网关重启后仍可查；重新启动或更改引擎地址后清除。

兼容端点的普通「关闭引擎」只能关闭由当前网关启动、且仍匹配原地址和标识的子进程。正在准备、排队或执行任务、或队列未知时普通关闭会拒绝；调用兼容端点时可明确使用 `force:true` 跳过队列检查，只对原受管子进程发退出请求（POSIX 使用 SIGTERM，1.5 秒后仍未退出再对同一子进程发 SIGKILL；[Windows 上 Node 会直接终止该进程](https://nodejs.org/api/child_process.html#subprocesskillsignal)，不保证优雅关机），并把该引擎未完成的本机任务如实收敛（Tela 任务标记失败、保留原回执；ComfyUI 任务取消），不会自动重试。强制关闭同样不按 PID、端口或进程名查找，也不接管外部进程。启动预检阶段可取消；普通关闭仍须从 ComfyUI `/queue` 或 Tela `/health` 确认队列为空。接受退出请求后先显示“正在退出”，收到退出事件才允许重新启动。通过本服务提交的生成与关闭互斥；如有绕过网关直连上游的客户端，先暂停它们再关闭，因为这些客户端不受网关调度锁控制。

控制台当前采用两阶段手动关闭：`POST /api/local-engines/{driver}/manual-stop-preview`（空请求体 `{}`）核对当前受管或经本机身份识别的外部进程，返回 `confirmationId`、`managed`、`busy`、`base`。随后 `POST /api/local-engines/{driver}/manual-stop` 提交 `{"confirmationId":"..."}`，只接受本次短时确认票据。若用户明确关闭，允许中断该引擎现有工作；成功返回 `stopped:true` 及受影响 `interruptedJobs`。编号过期、目标变化、无法核实进程身份时返回错误，不关闭别的程序。与自动资源交接或单任务取消不同，此手动入口允许关闭经识别的外部本机实例，但不接管任意远程服务，不接受客户端给出的 PID、路径或命令。


自动资源协调也等受管子进程真正退出后再发 `after`。 生成成功、明确失败、取消、准备阶段中断及受管进程意外退出都通过同一个归还闸门收尾；即使本地观测已因超时终止，随后确认受管进程退出也会触发归还，无须再次提交。仅观测超时且原进程尚在时不会据此终止进程。受管进程未退出、队列不可确认或仍有生成请求准备提交时不归还；若引擎是独立启动的，网关不终止它，资源是否足够仍由接收 `after` 的服务判断。并发提交共享正在执行的 `before` 调用。Tela 健康检查报告 `draining` 时，按需生成立即返回 HTTP 409（`local_engine_stopping`），不会等满预热超时或提交任务。

### Tela 视频状态观察

网关默认每秒读取原任务。原生失败和取消按回执收敛；状态读取初次默认 4 秒超时，连续不可读时逐步扩展至最多 30 秒（显式更长的基础超时仍受尊重），响应恢复到基础超时范围内后才回落；短暂断网保留上次进度。原任务阶段进入运行、百分比升高或原生预览序号增加都会更新 SQLite 中的计时，不拿总耗时或上游 elapsed_s 判定进展。持续有进展时不会在一小时截断。
- 默认 90 秒没有新进展，任务显示「核对中」，并额外核对同源 /health。明确空队列连续至少三次、持续 30 秒与原回执矛盾，或状态持续不可核实至少三次和 30 秒，结束本地等待。
- 队列非空但 25 分钟仍无可核实进展，只把本地等待归档，不把远端任务当成已失败，也不释放仍被原引擎实际占用的 GPU。任务列表显示「后台复查」，最后显示「结果未核实」。后台只按原回执 GET，按各轮之间 30 秒、2 分钟、5 分钟和 15 分钟最多 4 轮；重启不重置预算。晚到的成片挂回原任务，不生成新任务。确认原受管实例已更换时不会向新监听器读取同号结果。若复查取得同一原任务的新阶段、百分比或预览证据，则恢复实时观察，不重复推理；已耗尽自动复查的未知任务也可手动接回，复查只读原回执、不重新启动引擎、不重置自动预算。
- 对应本地归档的 OpenAI 兼容状态为 failed，error.code 为 tela_observation_archived；它不是上游执行失败的证明。可通过 COMFYUI2API_TELA_STALL_WARN_MS、COMFYUI2API_TELA_STALL_LIMIT_MS、COMFYUI2API_TELA_UNAVAILABLE_MS 和 COMFYUI2API_TELA_STATUS_TIMEOUT_MS 配置阈值（毫秒，正整数）。

- 同一任务等待资源或启动时取消，立即撤销该任务申请；其他共同等待者不受影响。引擎启动保护期内继续等待并重新核对原队列。任务中心从原事件派生阶段；已取消任务不能被接回。
- 批次结束后的自动资源归还若暂时查不到原受管引擎的队列，或原队列仍忙，将以 1、2、4 秒递增、最多 30 秒间隔重新核对；无需新任务触发。只在相同实例、无新任务或批次持有、原队列明确空闲并确认进程退出后才触发归还，不会因此重投生成请求。新实例或新任务撤销原归还重试，启动保护期保持原配置。
- Tela 原回执确认生成完成但媒体下载或归档失败时，只恢复原成片；自动复查结束后可通过原任务的「取回成片」进行 GET 恢复，不再次提交推理。
- GET /api/runs/counts 返回全局实际任务数 running、queued、reconciling、archiveFailed、failed，而非当前列表页计数。

### 检查与更新本机引擎

- \GET /api/local-engines/{comfyui|tela}/update\ 检查版本，返回 \status\、\canUpdate\、消息和可核实的 \currentVersion\ / \latestVersion\、官方 eleaseUrl\。检查不安装软件；应用更新时必须携带刚查到的版本对。
- ComfyUI：支持两种官方源码安装。跟踪官方 \origin/master\ 的 master 分支可执行精确快进；处于官方稳定发布标签（detached HEAD）的安装可在不切换分支的情况下更新到官方最新稳定标签。更新前要求官方来源可核实、Git 配置安全、受跟踪工作区干净；未跟踪文件仅在不会与目标版本冲突时允许保留。不会回退、清除本地修改、切换分支或安装 Python 依赖。
- Tela：核对官方稳定发行版与本机安装（优先读取运行中 /health 版本，否则在空闲时读取本机 \	ela.exe --version\）。当本机为 Windows x86_64 且能识别 CUDA 变体（cu128/cu134）时，可从官方发布页下载匹配的完整 zip 包，校验 \SHA256SUMS.txt\ 后执行更新。若 Tela 由本服务受管且空闲，会先自动停止、再替换程序目录（\in/lib/include/assets\ 与包内根级许可文件），最后自动重启并做健康验证；非本服务管理的运行实例不会被强制停止。更新保留 \models/\、\cache/\、\output/\、un/\、\logs/\ 和现有启动器；\presets/\ 仅补缺，不覆盖已有本地预设。失败时自动回滚程序目录。


### ComfyUI 视频/AV latent 续接（v1）

- `POST /v1/videos/continuation`（如需固定工作流版本：`/v1/videos/pinned-continuation`）的请求体与常规视频接口一致，另有 `continuation: {mode:"latent"|"video", save_latent:boolean, source_task_id?:string, source_video?:string}`。前驱视频必须是实际选中的视频 data URL，不接受本地任意路径；首段只有导出时不需要前驱。
- 续接命名空间由执行引擎自己的任务 ID 生成。仅来源任务成功且原引擎视频内容 SHA-256、工作流版本及 latent 槽均核验一致才允许复用；不能核验时使用提交的像素视频及音频引导。当前只支持本地 ComfyUI；Tela/RunningHub 通过明确错误拒绝。
- 延续旧任务结果、普通参考图、首尾帧的语义不变。续接源不计为普通参考槽。任务参数和执行日志记录实际续接机制及 latent 保存结果；没有文件不算保存成功。现有幂等回执仍适用。旧网关不存在新接口时不回退到普通生成。
- 动态全能模型详情标注 `routing_mode: "llm"` 和 `workflow_capability_provisional: true`，不得使用候选的默认槽位做硬判断；接收真实输入后一次模型分析。低置信度/非法候选拒绝，默认值和触发词不再覆盖语义选择。
- ComfyUI 确认完成、但获取原产物或归档失败时，任务显示「归档失败」；自动复查及手动原任务取回必须核对原站点、promptId、原 history 与输出描述，不重新提交。历史记录缺失不证明未提交；无法核实则保留历史任务。RunningHub 只用原远端任务 ID 与同站点/账号凭证复查，不重提生成；归档失败自动按 30、120、300、900 秒间隔最多复查四次，持久化次数与下次时间，服务重启不重置预算。取消、后续提交意图、账号或站点不匹配不触发旧任务复查。超过自动预算仍可显式取回原产物。所有归档下载失败时不能报告生成成功。
- `GET /v1/videos/{id}` 在精确完成回执但待归档时仍使用兼容的 failed 状态，错误码为 `generation_archive_pending`，区别于推理失败。调用方应等待/核对原任务，或明确请求 `POST /api/tasks/{id}/reclaim` 取回现有产物，不重新提交生成。
- 本地引擎交接按已有 FIFO 许可执行；后入且尚未解析完请求体的任务不阻塞前方交接。已核实身份的外部引擎仍有队列时等待，并在空闲与退出确认后切换。
- 视频请求在资源等待时可以有可见任务行，但提交回执仍为 pending；明确未接单且等待中断或取消后返回 not_submitted，保留诊断行。已接单回执不因迟到拒绝或任务页状态改变而转成未提交。

#### 按模型选择本机启动参数
- 按需启动时，从工作流实际 loader 字段（或 Tela 预设实际 checkpoint）解析权重；不从别名、提示词或文件名推测量化能力。只读受配置模型目录内的文件大小与 Safetensors 头（不加载权重），并核对选定 GPU 的总容量。
- ComfyUI 显存档位为自动且大权重接近显存上限时，保守选择低显存及预留显存；GPU/文件证据不足时保留现有启动参数。显式档位、显式预留和服务端注意力参数优先；不假设 SageAttention 已经安装，工作流专用加速不改写。对于已经运行的引擎，记录建议，但不擅自停止或重启。
- Tela 启动可在已有 checkpoint 参数未指定、模型文件已核实的情况下使用本次 checkpoint；执行请求仍使用用户原选模型。发现当前权重头与同一文件的原生缺失量化键错误相互印证时，在启动/交接之前阻止重复提交；不自动换模型。文件或 Tela 可执行文件更新后重新评估，不永久拉黑同名模型。
- 任务事件 `engine_model_profile` 记录决策依据，`engine_spawned.launchPlan` 记录本次启动计划；`engine_model_incompatible` 对明确格式冲突说明原因。没有可靠证据时保留原执行路径。
## 13. 创作与执行分离（executionOnly）

对于已经由导演 Agent 或用户完成的提示词，从 Canvas 到网关提交生成任务时可明确设定
JSON 布尔值 `executionOnly: true`。支持图片 generation/edit、视频普通及 pinned / continuation
入口、音频 speech，以及控制台的工作流 run（使用原有 fields 字段）。multipart 使用
`executionOnly=true`。未传或为 false 时，原有自动选流、提示词编译行为保持不变。

- 先查询 `GET /v1/models/{model}?executionOnly=1&reference_count=0`；只有
  `execution_only.allowed === true` 且 `execution_only.textCalls === 0` 才表示网关
  可使用该固定工作流及已声明的参考素材数量。该查询不联系文字模型、不会启动生成。
  对实际素材及字段，再使用相同 POST 参数加 `dry_run:true` 验证。
- 启用 Omni 动态文字选流的模型返回 409 / `execution_only_llm_route_required`，
  带明确 action 及可验证的固定工作流候选（候选无需文字模型）。纯执行不会猜选
  Omni 默认工作流，也不调用 compilePrompt、workflow LLM 或文本渠道。
- 本地 ComfyUI 工作流须有明确的正向字面量提示词角色/字段绑定；明确传入的非空
  negative_prompt 也必须匹配原文。Tela 原生请求保留正负向提示词字节，不 trim。
  不能核实字段、检测到已知文字生成/改写节点、云端不透明工作流、素材槽不足时，
  返回结构化阻塞原因，不降级到自动模式。
- 本地自定义节点的实现本身未被网关审计。零文字调用指 Media2API 网关自身；
  网关可核对提交的图和字段字节，不能单靠节点类名证明任意第三方插件内部逻辑。
  能力回执明确给出 `textCallScope: "gateway"`、`enginePluginBehavior: "not_audited"`。
- 请求回执、任务及日志保存正负向提示词的 SHA-256、UTF-8 字节数、字段地址，
  并在 ComfyUI 提交前核对最终执行图中对应输入。摘要不新增明文提示词副本、
  内联媒体或凭据。dry_run 回参描述待提交参数，不代表真实推理或验收。
- 同一视频请求 ID、图片显式 Idempotency-Key 不允许在纯执行／自动模式间混用或
  改变输入后接回旧任务。历史模式不明的回执不能作为本次纯执行证据。
  已接受任务只接回原编号；纯执行不自行触发自动长片拆分或 OOM 后重复推理。

## 14. 画布连续视频提交感知

画布提交的视频请求可带 `x-canvas-video-request-id`（UUID，用于精确回执与幂等）。
网关据此识别连续视频提交，避免段与段之间的短暂空闲触发本机引擎资源归还（停引擎 / `after`）。

- `dry_run`、被拒绝的提交、同请求 ID 的回执重放均不计数；非画布来源不受影响。
- 在静默窗口内出现第二条不同的画布视频请求时，判定为连续批次并登记一个短时隐式批次持有；
  之后的每条提交与本地任务终态都会续期。最后一条提交／终态后静默窗口结束，
  持有到期自动唤醒常规资源归还，不永久锁住引擎。
- 默认静默窗口为 120 秒，可由 `COMFYUI2API_CANVAS_VIDEO_STREAM_GAP_MS` 调整（10000–600000 毫秒）。
  画布显式登记的 `/api/local-engines/calls/batch-hold` 与隐式持有共用同一归还闸门，互不覆盖。
- `continuation.mode` 支持 `auto`（默认）：由网关依据连续提交识别自动选择续接格式。不连续的单条提交选择
  `video`（`resume_prev` + `prev_video`，须传 `source_video`），静默窗口内的连续提交选择 `latent`
  （`latent_prev_task` + `latent_save`，可不传 `source_video`，由网关以 `source_task_id` 与本库归档媒体
  SHA-256 核验来源任务及已保存 latent）；无法核验时拒绝并返回 `invalid_video_continuation`，不静默退化。
  显式 `mode:"latent"`/`"video"` 仍按原语义执行。Tela 原生 `extend` 经 HTTP 只有视频锚点格式，`auto`
  解析为 `video` 并保留 39 帧前缀裁切与连续提交识别。Tela 的 JSON 请求体上限为 16 MiB，
  因此当 `extend` 内嵌的上一段视频使 JSON 超限时，网关自动改用 Tela 原生 multipart 的
  `options=extend=...:39:tail` 文本分块上传（保留 `:39:tail` 修饰与源指纹核验，不受 JSON 上限约束）。
- `GET /v1/canvas-video-stream` 只读返回 `canvasVideoStream` 状态（含 `continuationMode`），供画布在提交前
  决定是否上传前驱视频；最终格式仍由网关在接单时按连续提交状态裁定。
- 走 `/v1/videos/pinned-continuation` 或 `/v1/videos/continuation` 的 Tela 原生 `extend` 视频续接同样按
  `x-canvas-video-request-id` 计入连续提交流，并在 `canvasVideoStream` 中单列 `continuationSubmissions`
  与 `lastContinuationAt`；`dry_run`、409/400 拒绝与同 ID 回执重放不计数。
- `GET /api/local-engines` 的 `canvasVideoStream` 只读字段返回 `active`、`submissions`、
  `continuationSubmissions`、`gapMs`、`lastSubmissionAt`、`lastContinuationAt`、`holdUntil`；
  不保存提示词、媒体 URL 或凭据。

### 画布多段批次日志

- `POST /api/canvas-video-batches` 登记不可变清单（`id`、有序 `segments[{key,label,model,dependsOn?}]`），同一 ID 同内容可重放。登记本身不启动模型。
- 视频 POST 支持 `x-canvas-batch-id`、`x-canvas-batch-segment` 与原 `x-canvas-video-request-id` 一起关联到精确单段接单回执，不能将既有独立请求补挂至其他批次。
- `POST /api/canvas-video-batches/{id}/report` 记录画布侧单段状态；它与引擎真实任务终态分别展示。查询 `GET /api/canvas-video-batches`（最近批次）或指定 ID 详情。
- 新批次清单可声明 `queuePolicy: "exclusive"`。画布在执行期间每 20 秒调用 `POST /api/canvas-video-batches/{id}/lease`，有效租约 120 秒；首个有效片段获准进入本机引擎后，同一批次保留后续提交权，其他本机网关请求等待。完成、暂停或取消后调用 `/release`；失联后租约自动过期。旧清单不自动更改策略。
- `GET /api/canvas-video-batches/admission` 返回当前队列拥有者及等待提交数；列表优先展示有效租约与最近历史。独占保护针对经过本网关的本机引擎提交，不会抢占已接单任务或拦截直接访问上游的外部提交。
- 画布批次的清单不代表所有片段已向引擎接单；实际任务、失败、接续机制、已归档及画布回写为不同证据。现有独立任务列表不增加虚构排队任务。
- ComfyUI 首段可以只导出 latent；末段可以提供已验证的源任务 ID 和归档 SHA-256 而不再次导出。仅有 latent 模式选择不足以证明载入成功。无源 MP4 且 latent 文件不可用时拒绝执行，不静默空接续。Tela 继续使用原生视频接续。

### 原生 Tela 工作流

工作流库的「新建 Tela」（也在新增/导入弹窗内）直接创建 H3 / MAGI-2 预设，无需 ComfyUI 图。POST `/api/tela-workflows` 接收 `family`、`title`、`checkpoint` 与可选 `defaults`、`llm`、`loras`；模型必须出现在对应家族的已核验目录。新预设独立 ID，默认值可编辑，支持复制，不影响源图或既有任务。

### MAGI-2 前置提示词解析

Tela MAGI-2 预设在开启解析但未选格式时，根据实际绑定角色自动选择：无参考为 T2V，具名首尾帧为 I2V，普通参考素材为 R2V。旧预设误选 H3 格式时按此规则解析；显式 MAGI-2 格式优先。解析器使用实际已验证的尺寸、时长/帧数/帧率与素材数量。配置页解析试跑使用未保存的草稿，POST `/api/tela-workflows/:id/llm/preview` 接收 `prompt`、`llm`、`defaults`、`media`（images/videos/audios/firstFrame/lastFrame 数量），只执行文字解析而不写预设、不启动视频服务或提交视频任务。

在工作流编辑页的「LLM 前置解析」中启用开关，再按实际 MAGI-2 接口选「提示词格式」，保存工作流并试跑解析（只调用文字模型）：

- `magi2-t2v`：本地文生视频，按官方 `global_layer` / `dynamic_layer` caption 结构生成 JSON，服务端渲染为模型输入 Markdown。
- `magi2-i2v`：本地图生视频，使用 `global_caption`、`reference_bank`、`shot_timeline`、音频时间轴等结构，再渲染 Markdown。
- `magi2-r2v`：本地多参考，按实际参考组顺序使用 `ref_1`、`ref_2` 等；不同媒体类型的组序必须在工作流/原稿中明确。
- `magi2-guide`：在线官方指南的描述式分镜结构，按上传类型引用 `@Image1`、`@Video1`、`@Audio1`。

沿用已配置的文字模型渠道，可独立配置超时和输出 Token（MAGI-2 默认 8192，默认超时至少 120 秒）。仅改写提示词，不写生成参数，不替换参考素材；向文字解析器提供的是时长、画幅及素材数量元数据，不上传原始参考媒体。结构或时长不匹配时保留原文并记录错误；纯执行、固定版本提交、mock 模式不会调用该解析器，`keep_prompt: true` 保留原文本。试跑不提交视频任务。

官方依据：[MAGI-2 本地推理及 prompt enhancement](https://github.com/SandAI-org/MAGI-2/tree/c906d4fed57d0fd73ba3feabda034951e2b66085#prompt-enhancement)、[在线 Prompt Guide](https://sand.ai/resource/magi-2-prompt-guide/)。
