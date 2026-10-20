# CopilotProxy 全量审查记录

日期：2026-10-20，基线：`b4f6f97841439e6437c87c40818682bf2601cd62`。工作副本：`D:/codex/CopilotProxy`。

当前状态（2026-10-20）：38 项发现已完成对应实现与本地回归，逐项证据、真实供应商/SDK 结果及未验证边界见[现代化验证记录](../../validation/2026-10-20-modernization.md)。以下源码行号、机制和最初探针描述保留为基线审查历史，不代表当前源码仍有相同缺陷。最终整分支独立评审和推送由控制器另行执行。

## 结论与覆盖

该版本存在会影响实际代理可用性、模型更新、工具执行正确性、会话隔离和桌面生命周期的缺陷。仅更新型号或依赖版本无法覆盖根因。建议保留产品入口，对模型目录、请求执行和协议转换做职责拆分；具体设计见 [设计草案](../specs/2026-10-20-proxy-modernization-design.md)。

完成全部 44 个文本文件、12,011 行的源代码/配置/文档阅读；库存共 54 个 Git 文件，10 个图片/图标资源未做视觉评审。全量范围包括 18 个 JavaScript 模块、全部 C#/XAML/resx、命令脚本、项目/解决方案、发布配置、CI、依赖声明、README 和元文件。

以下 **38 项分组发现**均有基线源码依据，其中 29 个最初探针场景复现了具体偏差；最初探针不是完整回归测试，也不是实际付费模型或 IDE 集成验证。在该审查快照时产品缺陷尚未修复，仅增加审查、设计和计划文档；依赖安装、产品实现和后续验收状态以文首验证记录为准。

## 核心代理：18 项

| ID | 优先级 | 来源 | 已确认机制 / 影响 | 验收方向 |
|---|---|---|---|---|
| C01 | P1 | `src/script/src/mimo-client.js:59-62` | 白名单仅允许两个旧型号，未来官方模型被过滤 | 新目录 ID 自动进入可调用目录 |
| C02 | P1 | `deepseek-client.js:47-54`、`snet-handle.js:320-345,433-443` | 忽略 context_window、输出限制、模态和 effort 元数据，并统一宣称 1M/工具能力 | 元数据按官方响应保真且所有列表一致 |
| C03 | P1 | `server.js:924` | `/v1/models` 调用 `pushV1Model(name,...)`，当前作用域没有 name | 替身目录非空时列表成功返回 |
| C04 | P1 | `server.js:2146,2161-2196` | 原生 chat 只从全文提取工具，完全未消费上游 message.tool_calls | 原生 function calling 可完成多轮 |
| C05 | P1 | `server.js:1346-1348,1331-1337`、`snet-handle.js:479-488` | OpenAI 参数未传入执行请求；按旧型号强制 LOW/MAXIMUM；NONE 仍开启 thinking | max_tokens、tool_choice、think:false、reasoning_effort 等按请求生效 |
| C06 | P1 | `snet-handle.js:49-66,787-794` | flash/新型号被认定不支持推理而剥离 reasoning，且无 thinkingTag 时不回传 | 官方要求的推理历史完整回传 |
| C07 | P1 | `snet-handle.js:881-889` | 429 变为成功文本/stop；其他网络错误变为助手文字而非传输失败 | 错误状态与流中 error 可观测，不误报任务完成 |
| C08 | P1 | `server.js:1435-1439,1492-1494` | 每次发送全部已累积工具参数，客户端继续拼接后得到重复 JSON；最终状态/用量又被改成固定值 | 任意分片长参数只拼接一次，usage/length 保留 |
| C09 | P1 | `snet-handle.js:701-715,725-745` | SSE 尾包无换行被丢弃，非法包吞掉，截断 EOF 仍产出成功 stop | 增量解析、错误包和异常 EOF 明确处理 |
| C10 | P1 | `server.js:2377-2410`、`snet-handle.js:842-857,872-879` | 客户端取消未传上游；Node 写响应忽略背压且 reader 异常未进入外层 catch | 断开及时取消并释放队列/reader，慢客户端有界内存 |
| C11 | P2 | `server.js:153-186`、`snet-handle.js:137-139`、两客户端 Base URL 常量 | 静态模块读取先于 .env；随后覆盖真实 Bun 对象。发现和推理可用不同地址 | Node/Bun 启动与发现使用相同已加载配置 |
| C12 | P2 | `server.js:2025,2146,2229,2260,2282` | native chat 强制等上游非流式后伪造分片；正则切分丢换行；错误/结束原因丢失 | 真增量响应，stream:false 单 JSON，文本/usage/finish 一致 |
| C13 | P1/P2 | `snet-handle.js:517-520,685-693` | 客户端 128 token 被改成 32768；即使压缩 off，工具输出仍无条件截为 4K | 无请求外提额度，无静默内容丢失 |
| C14 | P2 | `snet-handle.js:246-258,310-352,378-391` | 磁盘目录无 TTL/端点隔离，刷新不清空旧 map，多次并发刷新无统一合并 | 目录原子替换，凭据/端点隔离，TTL 与故障退避 |
| C15 | P1/P2 | `server.js:1129-1166,1676-1691,1715-1729` | 以内部完成标记/文字规则吞掉下一次用户请求、删其他工具或从推理生成动作 | 所有真实用户轮次和原生工具批次保真 |
| C16 | P2 | `server.js:1992-1997` | 拉取/复制/删除伪成功，embedding 永远返回 [[0]] | 支持矩阵诚实；无实现明确失败 |
| C17 | P2 | `server.js:205-210,1028,2374-2383` | 无效 JSON 走 500；字节限制晚于完整解析、Node 按字符串计数且限制不同于配置 | 统一早期字节限额、400/413 与请求校验 |
| C18 | P2 | `server.js:2328-2343,2306-2310,2619-2627` | 冲突时静默换端口导致管理地址错位；/stop 直接 exit；Node 环境因 Bun shim 走不存在的 Bun.spawn | 明确端口冲突、统一关闭、真实运行时分支 |

除 C01、C02、C03 的完整路径外，本表简写 JS 路径均相对于 `src/script/src/`。C01-C09、C12-C13、C16 中的主要数据偏差已有本地探针；其余是源码确定的控制/数据流缺陷，未把推测的外部结果写为已实测。

## 工具、会话与辅助模块：11 项

| ID | 优先级 | 来源（`src/script/src/`） | 确认的问题 | 验收方向 |
|---|---|---|---|---|
| H01 | P1 | `tool-extractor.js:154-157` | 修复正则在解析前损坏合法 JSON，丢 runSubagent/任意工具 | 合法参数与调用 ID 原样保留 |
| H02 | P1 | `reasoning-cache.js:217,244,267,291,296` | g:model:last 等回退把另一个会话的推理附到当前请求 | 会话、供应商、端点、凭据和消息身份严格隔离 |
| H03 | P1 | `logger.js:313-328` | 非 TTY/非 plain 请求完成回调引用块外 initLine，抛 ReferenceError | 各日志模式成功请求都正常完成 |
| H04 | P1 | `tool-extractor.js:543-568,599` | 普通 Markdown 示例会生成 create_file 工具调用，未限制到已声明工具 | 说明文字保持文字，不制造动作 |
| H05 | P1/P2 | `token-optimizer.js:88-120` | 删除 strict、const、anyOf、additionalProperties 等 schema 约束，压缩 off 也生效 | 默认工具 schema 深度一致 |
| H06 | P2 | `tool-extractor.js:160,165-170,207-210,398` | 先补空默认值遮住真实 path，终端可选参数/ID 丢失 | 合法字段、别名、0/false 保留 |
| H07 | P2 | `concurrency.js:109,121-125` | 唤醒前未预留槽，同轮新请求可抢占导致上限 1 实际运行 2 | 所有调度次序满足并发上限与取消 |
| H08 | P2 | `message-pipeline.js:65-70,114-120,154` | 两阶段孤立工具过滤跨用户轮次后遗留 dangling call，缺少结果 ID 仍接受 | 连续工具交换确定关联或明确拒绝 |
| H09 | P2 | `stream-handler.js:46-51,77-78,89` | 覆盖而非拼接推理/函数名片段；有工具时丢伴随文本 | 任意分片、并行工具、文本与工具一致 |
| H10 | P2 | `reasoning-cache.js:19,215-244` | TTL 检查对象时间戳而写入字符串，永久例外绕过容量上限 | 假时钟到期与条目/字节上限 |
| H11 | P2 | `win-service.js:7-8,145-153`、`polyfill.js:4-5` | Node 因 env shim 被认成 Bun，导入 bun:ffi 失败 | Node fallback 与真实 Bun/SCM 分别验证 |

18 项辅助探针均复现预期的缺陷偏差。保活模块只记日志、不请求上游，当前不能维持所宣传的 KV Cache；不能把补发付费请求当作默认修复。部分 session map、replay marker 校验及 dormant 压缩还有低影响问题，详见外部辅助模块记录。

## 桌面、配置、构建与发布：9 项

| ID | 优先级 | 来源 | 确认的问题 | 验收方向 |
|---|---|---|---|---|
| D01 | P1 | `src/App.xaml.cs:178-197,228-234` | 第二实例 Shutdown 后继续启动清理，退出回调也停止首实例代理 | 唤醒首窗口且不改变原代理 PID/健康 |
| D02 | P1 | `src/script/start.cmd:31-34`、两个构建脚本的 StopExistingService | 按端口/进程名强杀任意进程，含真实 Ollama；先清理再加载自定义端口 | 冲突报告且不结束不属于自身的进程 |
| D03 | P2 | `src/handler/CmdHandle.cs:66-76`、`src/MainWindowModel.cs:299-307,396-451` | 取消/Dispose 先于终止，端口变更又用新地址停旧服务，可残留进程 | 受控进程树取消与旧地址停机 |
| D04 | P2 | `src/App.xaml.cs:178-183` | async void Exit 的 await 清理无法被 WPF 退出等待 | 退出前 await 清理，持有实例所有权至结束 |
| D05 | P2 | `src/handler/EnvHandle.cs:19-75,164` | Load 未填 ExtraKeys，保存/构建丢未知 JS 配置 | 未知键往返保留，显式丢弃废弃 DEFAULT_MODEL |
| D06 | P2 | `src/handler/EnvHandle.cs:61,144,221-224` | 温度数值受文化影响，空 nullable 回读变默认 | invariant culture 和 null 往返 |
| D07 | P2 | `src/script/build-node.cmd:14-17,73-104`、`build-bun.cmd:77-115`、`src/MainWindowModel.cs:63-65,223-236` | npm/编译失败仍 exit 0，目录存在就视为构建成功 | 非零退出传播、真实产物启动检查 |
| D08 | P2 | `src/Snet.CopilotProxy.csproj:49-54` | script 通配发布包含本地 .env/.cache/.dist 私密配置 | 发布哨兵扫描无用户配置或密钥 |
| D09 | P2 | `.github/workflows/release.yml:25-33,81-86,98-120` | 标签事件用 csproj 版本，手动发布删除已有 release/tag | 版本匹配与已发布版本不可静默替换 |

另外必须同时移除 `src/models/EnvConfigModel.cs:21-25`、`src/handler/EnvHandle.cs:46,106-107` 和 JS/README/生成模板中的默认模型。桌面没有固定模型下拉，但属性编辑器暴露 DefaultModel，仍在本次删除范围。

## 验证记录与明确边界

- Node v24.15.0 对 18 个 JS 文件 `node --check` 通过。
- 核心模拟上游探针 6 项：新 MiMo ID、元数据、推理与输出上限、429、尾包、截断流。
- 路由探针 5 项：模型列表、native 工具/think、流式换行、假 embedding、OpenAI 参数。使用原路由函数体和替身 Hono registration/stream wrapper，非真实 Hono HTTP 端到端测试。
- 辅助模块探针 18 项：全部复现问题，不意味着回归通过。
- 两个嵌入 C# 启动器分别通过 PowerShell Add-Type 内存编译；resx XML 及资源键对比通过；文化格式探针复现数值偏差。
- 首轮临时路由探针的截断标记受 PowerShell 管道编码影响，意外短暂执行了替身服务启动段；已终止自己的探针进程、删除其生成的 .cache，改用保存的 UTF-8 脚本和 ASCII 边界断言后重跑。最新可复现脚本跳过 startup/env、不会监听 HTTP；未请求真实上游、未停止其他应用。
- 基线审查时未安装 Hono/undici 或 .NET 产品依赖，也未执行 WPF 构建、真实 Bun 编译/SCM、IDE、真实模型或密钥发布扫描，当时未发现 Bun 命令。后续已完成依赖安装、构建、Bun/Node 包和真实供应商测试；实际 SCM、GUI 和远程发布仍未验收，见文首现状链接。

本地证据目录：`D:/codex/artifacts/copilotproxy-audit-20261020/`。其中 `inventory.json` 记录基线每个文件的 SHA-256/行数；`core-probes.json`、`route-probes.mjs/.json`、`helper-probes.mjs/.json` 保存复现；`desktop-audit.md`、`helper-audit.md` 保存分域逐项依据及更细的验证边界。

## 后续验收原则

每项修复先将对应偏差转为失败回归用例，再修复并通过同一用例；真实 HTTP 集成验证不得用抽取函数探针代替。性能使用固定替身上游记录基线和升级后数据。实际模型、IDE、WPF、Bun/SCM 和分发包验证分别记录，不能合并成笼统的“全功能可用”。设计和计划已获批准并实施；最初审批历史保留，外部发布未执行。
