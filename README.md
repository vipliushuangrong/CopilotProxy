# CopilotProxy

Windows WPF 管理工具与本地 Ollama / OpenAI Chat Completions 兼容代理，把 Copilot Chat / Agent 连接到 DeepSeek 和 Xiaomi MiMo。模型来自账号可见的官方目录，不维护固定型号白名单。每次生成请求必须显式提供 `model`。

[官方网站](https://snet.cn) · [GitHub](https://github.com/shunnet/CopilotProxy) · [验证记录与 38 项修复映射](docs/validation/2026-10-20-modernization.md)

## 运行与构建

| 用途 | 要求 |
|---|---|
| Windows x64 Node 包 / 源码 | Node 24；源码最低 Node 22，按 lockfile 安装依赖 |
| Windows x86 Node 包 | Node 22，实测 22.23.3 / ia32 在 x64 Windows WOW64 下运行；Node 24 不提供 Windows x86 包 |
| Windows x64 Bun 包 / 源码 | Bun，实测 1.4.3，原生 HTTP 与独立编译 |
| WPF 开发 | Windows、.NET 10 SDK、Visual Studio 2026 的 .NET 桌面开发工作负载 |
| 上游 | 至少一个有效 DeepSeek / MiMo Key；权限和额度决定可见及可调用模型 |

Node 22 维护期于 **2027-04-30** 结束，x86 部署需在此之前重新评估支持范围。[Node 发布计划](https://github.com/nodejs/Release/blob/main/schedule.json)。启动器采用 V8 按架构选择的默认堆限制；需要调优时使用适合目标架构的 `NODE_OPTIONS`。

仓库根目录执行，PowerShell 请逐条检查退出码，依赖安装结束后再构建：

```powershell
npm.cmd --prefix src/script ci
dotnet build Snet.CopilotProxy.sln -m:1 -p:UseSharedCompilation=false
npm.cmd --prefix src/script test
dotnet test tests/Snet.CopilotProxy.Tests/Snet.CopilotProxy.Tests.csproj -m:1 -p:UseSharedCompilation=false
```

Visual Studio 打开 `Snet.CopilotProxy.sln`，以 WPF 项目为启动项目构建/调试；Debug 输出包含脚本路径。VS MSBuild Debug/Release 已实际通过，WPF 交互仍需手动验收。VS Code 可用集成终端执行上述命令，用 Node 调试器启动 `src/script/src/server.js`，工作目录设为 `src/script`。

### 配置与启动

首次复制 `src/script/.env.example` 为 `.env` 并填入 Key；已有文件请直接编辑。也可在 WPF 设置页保存，或设置 `SNET_ENV_PATH` 指向外部配置。进程环境优先于文件，显式配置路径不存在时启动失败。不要提交个人配置。

```powershell
Set-Location src/script
Copy-Item .env.example .env   # 仅首次创建
notepad .env
npm.cmd run node             # Node 前台
# 或 .\start.cmd             # Windows 自动选择运行时
# 或 npm.cmd start           # Bun
```

默认地址 `http://127.0.0.1:11434`。端口占用时明确失败，不换端口、不终止占用者。管理接口只接受可信本机连接，修改操作另校验 Origin/Host；该服务未提供公网鉴权。

### 独立包与 Windows 服务

`src/script/build.cmd` 选择 Bun 优先、Node 备用；`build-node.cmd` / `build-bun.cmd` 明确选择。Node 包携带当前构建架构的 Node；Bun 包为 x64 编译程序。失败返回非零，保留既有产物和本地配置。

两种包均由托管 `service.exe` 管理子进程和 SCM 入口。裸 JS 服务管理命令委托经过清单验证的相邻托管入口，没有该入口时明确失败。真实 SCM 安装/启动/停止尚未验收，隔离命令替身测试不能代替实际 Windows 服务验收。

本地 `.dist/.env` 会保留；`.dist` 是工作目录，不能直接归档。使用 `Package.ps1 -Destination <新的目录>` 按当前 `distribution.json` 的文件与哈希导出干净包，排除个人配置、缓存和旧运行时。WPF publish 只复制明确的源码/生产依赖，不复制源码 `.env`。发布要求新标签与项目版本一致，保留既有标签及 release。本次未执行远程 CI、推送或发布。

## 连接 Copilot

### Visual Studio 2026

使用 **18.10+ 的新 Agent (Preview)**。打开 Chat → 模型选择器 → **Add a model / Manage Models** → 连接 **Ollama 自定义端点**，服务地址为 `http://127.0.0.1:11434`，选择目录返回的完整 ID，再进入 Agent (Preview)。OpenAI 自定义端点也可连接 Chat Completions：基地址为 `http://127.0.0.1:11434/v1`，实际请求路径 `/v1/chat/completions`。字段名称以当前界面为准，不把 VS Code JSON 配置粘贴进 Visual Studio。

微软说明 18.10 的 BYOK 替换旧 Ask/Agent 体验，既有 Ollama 模型可能需重新添加。依据：[当前 VS 指南](https://learn.microsoft.com/en-us/visualstudio/ide/copilot-select-add-models?view=visualstudio)、[2026-09-29 更新说明](https://devblogs.microsoft.com/visualstudio/visual-studio-september-update-power-your-workflow-with-your-model/)。本机 VS Professional 18.11.0 构建通过；实际 IDE GUI 未执行，不承诺所有内联补全或其他 IDE 功能。

### VS Code

模型选择器 → **Manage Language Models**（命令 `Chat: Manage Language Models`）→ **Add Models → Custom Endpoint**，选择 **Chat Completions**。当前文档已弃用内置 Ollama 提供程序及旧 `github.copilot.chat.customOAIModels`；原生 Ollama 方式请按官方 Ollama 扩展的当前说明设置 `http://127.0.0.1:11434`。

Custom Endpoint 的 `chatLanguageModels.json` 可使用自动发现：

```json
[
  {
    "name": "CopilotProxy",
    "vendor": "customendpoint",
    "apiType": "chat-completions",
    "url": "http://127.0.0.1:11434/v1"
  }
]
```

供应商 Key 只配置在代理端；如客户端强制要求 Key，可填无权限的本地占位文本，代理不使用该字段选择供应商凭据。手动配置时从 `/v1/models` 复制 ID，完整 URL 用 `http://127.0.0.1:11434/v1/chat/completions`，工具/视觉/上下文以实际元数据为准。Responses 和 Messages 未实现。

当前 Agent Host 的 BYOK 可能需要实验设置 `chat.agentHost.byokModels.enabled`，组织策略也影响可用性。依据：[VS Code 当前模型配置](https://code.visualstudio.com/docs/agent-customization/language-models)。实际 VS Code GUI 未验收；官方 Copilot SDK 1.0.23 / runtime 1.0.100 的真实客户端本地协议测试已通过，包括多轮工具、推理和空 ID 增量。

## 模型、推理、工具与图片

- 启动及五分钟 TTL 过期后访问供应商官方 `/models`。ID 为 `ds/<官方ID>` / `mimo/<官方ID>`；`:latest` 只是兼容别名。认证失败或凭据/端点变更立即失效，暂时故障最多使用同凭据/端点一小时内成功目录并标记 `stale`。
- API 元数据优先。仅对确切型号的缺失字段使用注明来源的官方能力补充；未知能力/上下文保持未知，未来新型号不会因此被过滤。专用语音模型不列为通用聊天模型。验收账号快照不是固定型号表。
- 无显式推理控制时尊重上游默认，不按名称强制 LOW/MAX。原生 `think`、OpenAI `reasoning_effort` / `reasoning.effort` 和供应商 `thinking` 按声明能力映射；冲突/不支持值明确失败。MiMo 二元思考不伪造多档 effort。显式输出 cap 不增加，MiMo 使用同值 `max_completion_tokens`。
- 完整回传原生 `thinking` / `reasoning_content`，包括无工具历史助手轮次。仅在显式 `x-session-id`、精确历史、供应商、端点和凭据范围内恢复缺失推理；信息不足则明确失败，不按工作区猜测。内存缓存重启丢失。
- 仅转发原生声明工具调用，不从 Markdown、计划或推理文字制造动作。参数、ID、schema、大工具结果保持完整，非法交换明确拒绝。默认 `COMPRESSION_LEVEL=off` 无损；`lite` 仅压缩函数描述空白，其余旧模式拒绝。
- 原生 `messages[].images` 与 OpenAI `image_url` 输入传给视觉模型；不提供生成图片、音频合成或 embedding。`/api/show` 的 `general.architecture=copilotproxy` 是公开网关兼容命名空间，`copilotproxy.context_length` 供 Copilot 读取真实已知上下文，不是底层神经网络架构；未知上下文省略，IDE 回退由 IDE 决定。
- “会话保活”仅指有界本地状态与空闲清理，不自动发送付费 ping，不保证供应商 KV Cache 持续存在。

## API 支持矩阵

| 方法与路径 | 行为 |
|---|---|
| `GET /api/tags`、`/api/list`、`/api/models`、`/v1/models` | 动态目录、真实已知能力、陈旧状态 |
| `POST /api/show` | 能力、已知上下文、声明的思考选项 |
| `POST /api/chat`、`/api/generate` | 默认 NDJSON；`stream:false` 单 JSON，保留 thinking、换行、结束原因和用量 |
| `POST /v1/chat/completions` | JSON/SSE、原生工具与推理，参数只输出新增片段 |
| `POST /v1/completions` | 字符串 prompt 的 JSON/SSE；不支持 suffix、echo、best_of、多 choice，明确拒绝 |
| `GET /api/ps` | 当前活跃请求模型，不伪称本地驻留模型 |
| `GET /health`、`/api/version`、`/version` | 健康、版本与目录状态 |
| `GET /api/stats`、`POST /api/refresh`、`/api/diagnostics` | 本机统计、刷新、本地诊断，诊断不发推理请求 |
| `GET/POST /api/language`、`POST /api/session/stop`、`GET /stop` | 语言、本机会话取消、优雅关闭 |
| `POST /api/pull`、`/api/push`、`/api/copy`、`/api/create`、`/api/embed`、`/api/embeddings`；`DELETE /api/delete` | 未实现的本地操作明确 501 |

缺少 model / 无效 JSON 为 400，未知模型 404，超大输入 413，队列溢出 503。上游认证、额度、限流保留失败状态；流开始后的错误不伪造成功结束。没有 `/v1/responses`。

WPF 设置与启动共用实际入口旁的 `.env`（优先 `.dist/service.exe`，否则源目录 `start.cmd`）。Build/Rebuild 逐字节保留已有 `.dist/.env`；首次桌面构建仅在配置不存在时从源文件复制，源文件也不存在则使用默认值。设置保存保留未知键，只修改所选运行入口的配置。`REQUEST_LOG=false` 在重启后关闭请求/完成元数据日志，错误仍可见。

## 配置与限制

完整模板见 [`.env.example`](src/script/.env.example)。按启动快照加载，保存新配置后重启；WPF 保留未知有效配置键。

| 变量 | 默认值 | 含义 |
|---|---|---|
| `SERVER_HOST` / `SERVER_PORT` | `127.0.0.1` / `11434` | 监听地址 |
| `DEEPSEEK_API_KEY` / `MIMO_API_KEY` | 空 | 各供应商凭据 |
| `DEEPSEEK_BASE_URL` / `MIMO_BASE_URL` | 见模板 | 目录与生成共用地址 |
| `CONCURRENCY_STANDARD` / `CONCURRENCY_THINKING` | `15` / `5` | 按实际思考状态分队列 |
| `MAX_QUEUE_SIZE` / `QUEUE_TIMEOUT_MS` | `100` / `30000` | 每队列等待上限；容量 0 禁止等待 |
| `REQUEST_TIMEOUT_MS` / `THINKING_TIMEOUT_MS` | 各 `300000` | 排队、请求与读取共用总截止时间 |
| `MAX_REQUEST_BODY_BYTES` / `MAX_UPSTREAM_RESPONSE_BYTES` | 各 `67108864` | 读取字节限制，非 token 上限 |
| `RETRY_MAX` / `RETRY_BASE_DELAY_MS` | `6` / `100` | 明确 429/502/503/504 有限重试；不重播不确定网络 POST 或已输出的流 |
| `MODEL_TTL_MS` / `MODEL_STALE_TTL_MS` | `300000` / `3600000` | 新鲜期 / 陈旧结果期限 |
| `DEFAULT_TEMPERATURE` | 空 | 上游默认；非空范围 0..2 |
| `COMPRESSION_LEVEL` / `SNET_LANGUAGE` | `off` / `zh` | off 或 lite；zh 或 en |

推理恢复缓存默认 5,000 条 / 16 MiB / 24 小时，条目与 UTF-8 字节双重约束，到期按访问清理。默认日志只记录元数据，不打印正文或密钥。

## 故障排查与验收

先查 `/health`、`/v1/models`，再用返回的完整 ID 生成。目录为空时检查供应商 Key、地址、权限和目录错误/陈旧状态，不补固定默认型号。`length` 表示达到调用者输出 cap，增加预算需由调用者决定。供应商约束仍适用，例如 DeepSeek thinking 不支持 required/named tool_choice。

```powershell
npm.cmd --silent --prefix src/script run bench > local-load.json
```

压测完全本地，不读取个人 `.env`。独立代理进程执行 1,000 请求/50 客户端、100 个 262,144 字符工具历史、队列饱和/取消和三轮 RSS 趋势，JSON 记录 TTFB、p50/p95、吞吐、RSS、队列与缓存。普通 `npm test` 仅选择 `*.test.js`，不会隐式压测。

截至 2026-10-20：156 个 JS 测试、25 个 C# 测试与 VS Debug/Release 构建通过；真实账号 7 个聊天模型基础 JSON/SSE 14/14、5 个视觉模型两路径合计 10/10、7 个模型推理工具三轮对话通过。初始失败、截断、探针修正及具体运行时边界保留在[验证记录](docs/validation/2026-10-20-modernization.md)。这些结果不代表 GUI、实际 SCM、原生 32 位 Windows、无限时长内存稳定性或未来型号已经验收。

## 界面截图

![主界面](image/1.png)
![设置](image/2.png)

MIT License · [Snet.cn](https://snet.cn)
