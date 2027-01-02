# Media2API · 媒体生成网关

原名 **comfyui2api**。统一接入 ComfyUI、Tela、RunningHub 与 OpenAI 兼容文字渠道，为无限画布及其他客户端提供模型发现、图像/音频/视频生成、任务管理和媒体归档。

**Media2API 是网关，不是另一个生成模型。** 具体推理仍在选定的本机引擎或远程执行平台完成。

[接入协议与参数说明](docs/API.md) · [Tela 官方项目](https://github.com/sfumato-ai/tela) · [ComfyUI 官方项目](https://github.com/Comfy-Org/ComfyUI)

## 能力一览

| 后端 | 用途 | 接入方式 |
| --- | --- | --- |
| ComfyUI | 图像、视频、语音等节点工作流；本地或远程实例 | 导入或同步工作流，注册模型并绑定标准字段 |
| Tela | 原生异步 MiniMax H3 视频，支持普通参考素材以及首帧/首尾帧 | 连接 Tela 服务，调用 `tela-h3` 或保存的 Tela 预设 |
| RunningHub | 云端工作流执行 | 配置档案与字段映射，用本网关统一提交和查询 |
| OpenAI 兼容文字渠道 | 文本对话、SSE 流式转发、可选工作流前置 LLM | 注册上游渠道、选择实际对外暴露的模型 |

客户端通过 `/v1/models` 发现已配置模型，通过 OpenAI 兼容的图像、视频、语音、对话接口调用；具体支持哪些媒体和参数由模型详情公布。完整请求格式、回执、错误及管理接口见 [API 文档](docs/API.md)。

## 快速开始

环境要求：Node.js 22.16+（22.x）或 Node.js 24+。需要真实生成时，另行安装并配置相关引擎及模型；视频信息探测等媒体工具按部署需要准备 FFmpeg/FFprobe。

```bash
git clone https://github.com/helishou/comfyui2api.git
cd comfyui2api
npm install
npm run build
node dist/cli/serve.js serve --port 8300
```

打开 <http://127.0.0.1:8300>。命令行默认端口为 8189，原 Windows 启动脚本默认使用 8300。已有 npm 安装方式和 `comfyui2api serve` 命令仍有效。

- **ComfyUI**：默认地址 `http://127.0.0.1:8188`，可用 `--comfy` 参数或实例页切换到实际地址。
- **Tela**：在网关进程启动前设置 `COMFYUI2API_TELA_URL=http://127.0.0.1:8765`；如配置了本机 Tela 可执行文件而未指定 URL，则使用该默认地址。支持 `COMFYUI2API_TELA_MODEL` 指定 checkpoint、`COMFYUI2API_TELA_API_KEY` 配置服务端访问凭据。
- **Tela · MAGI-2**：MAGI-2 使用独立的第二个 Tela 端点（默认 `http://127.0.0.1:8768`，运行时设置 `tela.magi.url` 已配好），`GET /v1/models` 列出 `magi2`（`MAGI-2 Tela`），预设 ID 为 `tela-magi2-preset-*`。**直接 `POST /v1/videos {"model":"magi2","prompt":"…"}` 即可**：本机端点离线时网关自动启动 AIwood Tela（`tela-next.exe`，`--start-free` + 显式预算，独立进程）并等待就绪，已在线则复用；`COMFYUI2API_TELA_MAGI_AUTOSTART=0` 可关闭。路径/预算可用 `COMFYUI2API_TELA_MAGI_ROOT`（默认 `D:\TelaMAGI2`）、`_EXE`、`_MODELS`、`_WORK`、`_LOG`、`_VRAM`（默认 `24gb`）、`_RAM`（默认 `40gb`）覆盖。MAGI-2 默认 608x352、1 秒、12.5 fps，支持 1–120 的 `fps`。
- **RunningHub / 文字模型**：在对应控制台页面配置渠道、凭据及要发布的模型，不需要把上游凭据暴露给客户端。

默认绑定本机回环地址。无令牌时只建议本机直连使用；对外部署应配置服务端 `COMFYUI2API_TOKEN` 与网关访问控制。引擎启动、停止等管理操作使用专门的本机直连或 Bearer 授权，不能仅靠 URL token。

### 验证连接，不执行生成

```bash
curl http://127.0.0.1:8300/health
curl http://127.0.0.1:8300/v1/models
```

`/health` 验证网关进程，而不是 GPU 引擎是否就绪。参数验证使用生成接口的 `dry_run:true`；它不启动本机推理引擎，但启用前置 LLM 等外部能力的工作流可能仍调用其文本渠道。可在调试页开启 mock 测试网关和客户端，不触发真实生成。

## 控制台工作台

- **工作流库**：集中浏览 ComfyUI 原工作流、RunningHub 配置对应的工作流和 Tela 预设；支持上传 JSON、导入/导出工作流包、从已登记的本机 ComfyUI 导入工作流、来源变更检查和同步。同步对比在库内页签。原图与字段配置分开管理。
- **模型**：把工作流、场景路由及参数预设组合为稳定模型 ID。一个工作流可以对应多个模型，一个模型也可按输入场景（纯文本、单图、多图）选择不同目标。客户端不需要知道具体图文件。全能模型也可在此设置路由。
- **试用**：按模型能力展示媒体上传、提示词、字段、参数预演、动态 LoRA 等；实际能力以按场景选中的模型/工作流为准。
- **任务**：运行任务、生成日志、归档结果按真实运行任务 ID 合并。支持状态/模型/平台/时间等筛选，查看请求正文、已记录的输入图片/视频/音频、参数、阶段进度、错误、执行事件和产物。请求分辨率、提交尺寸及成片尺寸应分别理解，未记录的旧数据不猜测。无关联任务 ID 的历史日志独立保留。
- **输出图库**：独立于任务列表，按媒体浏览归档结果。支持图片、视频筛选和搜索、预览、下载、查看生成参数、明确确认后永久删除。只管理本网关归档，不扫描底层引擎的任意文件夹。

### 工作流与参数

ComfyUI 工作流支持 UI/API 格式转换、节点标准字段识别、媒体输入排序、输出与预览节点配置。保存的字段绑定以 `node + input` 为身份；同步不应因为节点显示名变化丢掉已有配置。通过标准角色把 `prompt`、尺寸、时长、seed、steps 等标准参数映射到真实输入，不能映射的字段在预演/响应中报告。详见 [参数寻址](docs/API.md#8-参数寻址与协议符合度实现细节)。

如需从其他工具同步模型/工作流，可使用 `scripts/sync-canvas-models.py` 和 `scripts/sync-canvas-workflows.py`；先核对默认来源和目标，支持试跑的入口优先使用试跑。发布后的模型 ID、场景路由与原始工作流文件不要求同名。

工作流可选 LLM 前置解析或字段分析。前置解析启用时可能改变提交正文；如需保留用户输入，关闭该工作流功能，或在支持的接口上传 `keep_prompt:true`。调用方明确参数优先，模型建议值要按实际字段校验。解析失败使用原文本降级。动态 LoRA 与风格配方为显式选择的功能；默认不会仅因项目名称自动套用配方。

### H3 转 Tela 预设

在符合条件的 H3 视频工作流详情中选择「转为 Tela 工作流」，预览转换报告、确认可用 checkpoint 后保存。原工作流不变，Tela 预设保持自己的稳定 ID，可以在工作流库查看/修改。

可迁移经验证可表达的尺寸、时长/帧数、seed、steps、音频模式、受支持采样器、完整单阶段手动 Sigma 序列以及活动路径上可等价的 LoRA 文件名、强度和顺序。原始提示词、参考素材、模型权重文件及 ComfyUI 专用节点不自动复制。需要首尾帧的模式有独立输入约束。

**这是语义参数迁移，不是逐节点翻译任意 ComfyUI 图。** 检查预览里不兼容的字段；Tela 权重、LoRA 与对应能力须在实际安装中存在。原工作流修改后可以重新预览转换，不会无提示覆盖已有 Tela 预设。运行和参数预演走同一 Tela 选择。详见 [Tela 接入与转换](docs/API.md#11-tela-视频引擎)。

## 本机引擎的运行与运维

在 Media2API 进程环境中配置可信本机路径，再从「实例」页保存启动参数。以 Windows PowerShell 为例（路径按实际安装修改）：

```powershell
$env:COMFYUI2API_LAUNCH_COMFYUI_EXE = "D:\ComfyUI\python\python.exe"
$env:COMFYUI2API_LAUNCH_COMFYUI_ROOT = "D:\ComfyUI\ComfyUI"
$env:COMFYUI2API_LAUNCH_TELA_EXE = "D:\Tela\bin\tela.exe"
$env:COMFYUI2API_TELA_URL = "http://127.0.0.1:8765"
node dist/cli/serve.js serve --port 8300
```

- 顶栏 ComfyUI / Tela 入口显示各自状态及快捷起停。启动参数来自实例页和服务端预先配置的启动器；不会把任意 shell 命令交给浏览器。
- 真实生成默认允许对目标本机引擎按需启动；设置 `COMFYUI2API_LAUNCH_ON_DEMAND=0` 可关闭。需要已配置路径、目标为同机回环且请求有启动授权。健康检查、查询历史、`dry_run` 和远程任务不自动启动本机引擎。
- 两个引擎的本机生成与手动启动共享资源交接队列。等原引擎工作收敛、原受管实例退出并释放端口，再启动对端；已等待的对端请求不会被后来同引擎请求插队。这保证的是指定受管进程之间的交接，不是整机显存/内存计量，也不覆盖绕过网关的其他客户端。
- 任务取消使用原任务回执。Tela 在原生取消不可用时，可按严格身份与独占条件退出本网关启动的专用进程；不影响其他任务、不自动重发。手动关闭引擎是单独的明确操作，能够停止当前受管或可核验身份的本机外部引擎，并如实结算受影响任务。
- 查看顶栏「运行日志」可搜寻和筛选真实 stdout/stderr，关闭后仍能查看网关归档。支持 Windows 本机打开已配置目录的独立终端，不提供远程 shell。
- 实例页支持检查两个引擎的官方更新。符合条件的官方 ComfyUI Git 源码安装可在服务停止、无冲突改动并核准具体版本时直接快进更新，不安装依赖；Tela 检查已装和官方发行版本，使用匹配平台/CUDA 的官方完整发行包升级，不只替换 exe。

旧的 `start-engine.bat` / `stop-engine.bat` 仍可用于启动、停止 **网关本身**。已有 `integrations/comfyui-node/` 伴生自定义节点也保留，用于依附 ComfyUI 启动网关的旧部署。双引擎按需管理优先让网关独立运行，避免负责驱动 ComfyUI 的网关随被切换的引擎一同退出。

具体环境变量、启动和交接错误、关闭确认、安全边界详见 [运行管理](docs/API.md#12-本机引擎运行管理)。

## 架构与数据

```text
客户端 / 控制台
       │
       ▼
  HTTP API · 模型目录 · 工作流路由
       │
       ├─ ComfyUI 工作流执行器 ── 本机 / 远程
       ├─ Tela 原生 API ───────── 本机 / 远程视频
       ├─ RunningHub ──────────── 云端工作流
       └─ 文字渠道 ─────────────── 对话 / 可选解析
       │
       ▼
 SQLite 任务、事件与配置  ·  本地媒体归档
```

主要实现：

| 目录 | 职责 |
| --- | --- |
| `src/server/` | HTTP、控制面、模型/任务查询及本机引擎管理 |
| `src/models/` · `src/workflows/` | 模型目录、场景路由、工作流、字段、执行图及 Tela 转换 |
| `src/comfyui/` · `src/runtime/` | 后端适配、任务观察、取消、恢复、H3 续写与媒体工具 |
| `src/storage/` | SQLite、任务与事件、生成历史和媒体归档 |
| `web/` | React 控制台 |
| `workflows/` | 随仓库版本化的工作流及旁挂字段配置 |

网关可独立部署，服务端不需要安装无限画布。调用方通过协议连接，不应依赖其内部表结构。嵌入式接口和原包导出保持兼容。

默认数据目录仍为 `~/.comfyui2api`，运行库为 `comfyui2api.sqlite`，媒体目录默认是其下 `runtime-media/`。工作流库按显式目录、仓库工作流或数据目录配置解析；旁挂配置用于保留导入/编辑后的工作流设置。启动会核对可恢复的原任务；不把未核实结果当作新任务重投。日志/执行事件保留期默认不限，在杂项设置中可配置。

## 开发与验证

```bash
npm install
npm run dev:web     # Vite 开发控制台
npm run check       # 后端与 Web TypeScript 检查
npm run build       # 后端 dist 及 dist/web，serve 自动托管
npm test            # node:test，含模拟后端和 HTTP 回归
```

回归测试覆盖模型/参数映射、任务恢复与取消、跨引擎资源交接及转换预设。参数金标 `src/models/testdata/model-param-snapshot.json` 用于识别历史工作流输入回归，不应为了让测试变绿重拍金标。真实生成效果取决于安装的节点和模型，模拟服务测试不证明具体 GPU 上的成片质量。

## 名称与兼容性

Media2API 为项目与控制台品牌。为保证既有部署平滑升级，仓库 URL、npm 包名 `comfyui2api`、旧 CLI、`COMFYUI2API_*` / 已有兼容变量、数据目录、SQLite 文件、API 路径、历史任务/模型 ID 和健康检查的 `service:"comfyui2api"` 标识暂不改动。使用原仓库拉取更新并重新构建即可，无需迁移旧数据或重新配置画布。

未来若正式改仓库和发布包名，应先审计依赖、子模块、启动器及发布渠道，提供旧名称转接，再单独执行迁移。

MIT License.


### ComfyUI 工作流导入与输出校验

UI 格式（nodes/links）保留原始文件；本地执行在所选 ComfyUI 就绪后读取该实例的 `/object_info`，依据输入名/顺序解析控件值，之后才注入字段与上传媒体。纯控件（不出现在 inputs 插槽中）也参与转换。原生 API JSON 直接使用其命名参数。无法证明自定义控件顺序或 UE 高级规则时，要求在原实例通过 `app.graphToPrompt()` 导出 API 图，避免猜测连线或参数；不会擅自覆盖存储的原图。

`POST /api/workflows/convert-graph` 默认用于离线图形检查（`conversion: inspection_only`）；传入 `execution: true` 可请求当前实例目录支持的转换。提交前对目标输出的依赖图校验必填输入，HTTP 200 的 `node_errors` 也会按受影响输出判定并留存实际 prompt_id；指定输出缺失时不使用其他预览或文本冒充成片，保留落盘宽限与实际 history 节点诊断。
