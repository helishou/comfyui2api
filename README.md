# @basketikun/media-engine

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
| `workflows/` | 内置工作流 JSON（首启会被复制到数据目录） |

导出面见 `package.json` 的 `exports`，全部是子路径（`./comfyui/bridge`、`./runtime/runninghub`、`./workflows/executor` …）。

## 依赖注入（引擎不认识宿主）

引擎只依赖四个接口 + 目录注入，实现由宿主提供：

- `TaskStore` / `MediaStore` / `SettingStore` / `EnginePersistence`（`src/contracts.ts`）
- `setEngineDirs({ dataDir, mediaDir, mediaToolsDir })`（`src/dirs.ts`），或走 `MEDIA_ENGINE_*` 环境变量（兼容 `INFINITE_CANVAS_*`），默认 `~/.media-engine`
- 可选 `onTaskTerminal` 回写钩子；不传即无宿主回写

## 开发

```bash
npm install
npm run build     # tsc → dist
npm run check     # 只做类型检查（增量）
npm test          # node:test（157 个用例）
```

## 还没做

- 独立存储（tasks / task_events / media_files / settings / workflow_configs 五表 SQLite）与 `serve` 命令
- 对外 OpenAI 兼容层：`GET /v1/models`、`POST /v1/images/generations|edits`、`POST /v1/videos`、`POST /v1/audio/speech` —— 现在只有出站客户端，没有服务端
- 画布侧迁移：`infinite-canvas-mcp` 目前仍以 `workspace:^` 内嵌一份同名副本（32 个测试文件 + 运行时装配直接 import）。按解耦目标，那批 import 要换成协议客户端，届时本仓库是唯一源码
