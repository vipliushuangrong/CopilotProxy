# CopilotProxy Modernization Implementation Plan

当前执行状态（2026-10-20）：Tasks 1–8 及其针对性修正已完成逐项评审；Task 9 完成本地压测、全新依赖/测试/构建、文档与已有真实验收证据汇总。最终整分支独立评审和推送由控制器另行执行，未执行外部发布。见[当前验证记录及 38 项映射](../../validation/2026-10-20-modernization.md)。下方步骤与复选框保留获批计划的历史执行说明，当前状态以验证记录为准；不能把未执行的 GUI/真实 SCM 项视为通过。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复全量审查的 38 项问题，提供自动发现官方模型、符合当前协议并可验证可靠性的 CopilotProxy。

**Architecture:** 保留 WPF 和 Node/Bun 入口，拆分官方目录、规范化消息、取消/队列、上游事件及协议编码。Ollama 和 OpenAI 共用一条请求执行链路；桌面和构建只管理自己拥有的进程与产物。按依赖顺序实施，避免两个工作单元同时编辑核心管线。

**Tech Stack:** JavaScript ESM、Node 22+（本机 24.15.0）、Bun、Hono、node:test、.NET 10 WPF、PowerShell/CMD、GitHub Actions。2026-10-20 只读 npm registry 查询结果：hono 4.13.13、@hono/node-server 2.1.5。

**Spec:** [已批准设计](../specs/2026-10-20-proxy-modernization-design.md)；[38 项审查映射](../reviews/2026-10-20-full-code-review.md)。先读两份文档，复现证据在 `D:/codex/artifacts/copilotproxy-audit-20261020/`。

## Global Constraints

- 移除 `DEFAULT_MODEL`、桌面属性和任何隐藏的固定型号回退；每次生成请求显式传入 model。
- 使用供应商官方模型目录 API，启动时和缓存过期后自动刷新；不维护允许型号白名单。
- 默认目录有效期 5 分钟；最多保留同端点同凭据下 1 小时以内的最近成功结果并明确标记陈旧；401/403 或凭据变更立即失效。
- 内部 ID 保留 `ds/<官方id>` 与 `mimo/<官方id>`；`:latest` 仅为兼容别名。
- 无显式推理要求时尊重上游默认；关闭压缩时必须真正无损；不从 Markdown/推理文字制造工具动作。
- 缓存严格隔离、队列有界；取消后 1 秒内释放已占用槽位；固定替身负载至少 1,000 请求/50 并发与 100 个大工具结果请求。
- 不停止任意端口占用者、不自动发付费保活、不包含用户密钥、不修改已发布标签、不执行外部发布。
- 所有结论区分模拟、真实 HTTP、WPF 编译/UI、Bun/SCM、真实模型和 IDE；无法执行的验收项保留明确状态。

## Review Focus

- 新模型包含冒号、同名显示名称或重复目录项：ID 路由应可逆、无歧义，不覆盖其他供应商（Task 2）。
- UTF-8 字节在 HTTP/SSE 分片处断开，取消发生在排队或退避中：不得乱码、超限或继续执行（Tasks 3、5、6）。
- 工具返回同时含文字、多个调用和空 reasoning：保持 JSON Schema、原始 ID、换行与结束原因（Tasks 4、5、6）。
- 两个客户端用相同开场白且同一工作区，服务在两轮间重启：不猜测复用其他会话推理（Task 4）。
- 配置路径含空格、de-DE 小数、构建失败及运行中改端口：不丢配置、不误杀、不虚报成功（Tasks 1、7、8）。

---

### Task 1: 可测试的运行时配置与依赖入口

**Files:** Create `src/script/src/config.js`, `src/script/test/config.test.js`, `src/script/.env.example`, `src/script/package-lock.json`; modify `package.json`, `polyfill.js`, `server.js`, `.gitignore`.

**Interfaces:** `loadConfig({env=process.env,envPath}={}) -> Config`、`getRuntime() -> 'node'|'bun'`；Config 包括 host、port、字节限额、超时/重试/队列限制、模型 TTL、provider baseURL/key、压缩和语言；没有 defaultModel。`Config` 给 Tasks 2、3、5、6 消费。

- [ ] 写配置回归：环境变量优先、空值/非法数字、路径含空格、文件加载早于使用；assert.equal(config.port, 18080)、assert.ok(!('defaultModel' in config))；Bun.serve 引用前后相同。
- [ ] 运行 `node --test test/config.test.js`（cwd `src/script`），确认失败原因对应旧加载顺序/缺失配置模块。
- [ ] 实现配置入口并由 server 启动阶段加载，移除 Bun 全局替换；pin `hono=4.13.13`、`@hono/node-server=2.1.5`，移除冗余外部 undici，用运行时 fetch；保留所需工具依赖并生成 lockfile，加入 `test: node --test`、Node 版本声明和标准 .gitignore。
- [ ] `npm.cmd install` 后 `npm.cmd ci`、`npm.cmd test`；检查模板没有 DEFAULT_MODEL，安装目录/配置/缓存未进入 Git。此任务只建立可运行入口，不把旧完整服务器烟测算作通过。
- [ ] 明确暂存本任务文件并提交 `refactor: load proxy config before runtime initialization`。

### Task 2: 官方模型目录、能力与刷新

**Files:** Create `src/script/src/model-registry.js`, `src/script/test/models.test.js`; modify `deepseek-client.js`, `mimo-client.js`, `snet-handle.js` 模型管理部分。

**Interfaces:** `createModelRegistry(config,{fetchImpl=fetch,now=Date.now}={}) -> {list({force=false}={}),resolve(id),refresh(),status()}`；list/refresh 返回 Promise，resolve 同步返回 `ModelDescriptor|null`。描述符包含 id、apiModel、provider、name、contextLength/maxOutputTokens（可未知）、input/output modalities、thinking values/default、capabilities。后续请求和所有列表共用此对象。

- [ ] 写目录测试：任意未来 ID、带冒号 ID、重复/同名项目、无 key、官方 metadata、300000ms TTL、3600000ms stale 上限、单 provider 失败、401/403 失效、端点/Key 变化、刷新并发合并、删除不残留。断言两个 provider 的计数与调用次数，无旧型号允许列表。
- [ ] 运行 `node --test test/models.test.js`，确认新 MiMo/元数据/陈旧映射用例失败。
- [ ] 实现官方目录并发获取、原子替换和缓存隔离；只剥离兼容 :latest；移除 models.dev、假分隔模型及旧型号重命名规则。保留现有 snet-handle 模型导出作为薄兼容，避免各路由自行推断能力。
- [ ] 运行目录+配置测试；加入目录新增项后无需源码变化即可 resolve 的断言；所有名称别名歧义明确拒绝。
- [ ] 提交 `feat: discover provider models and capabilities dynamically`。

### Task 3: 有界队列、取消与总时限

**Files:** Modify `concurrency.js`; create `src/script/test/concurrency.test.js`。

**Interfaces:** `ConcurrencyQueue.acquire(priority=0,{signal,timeoutMs}={}) -> Promise<releaseOnce>`；`run(fn,priority=0,opts={})` 使用同一租约。`ModelConcurrencyManager.runRequest(model,fn,enableRetry,opts)` 兼容迁移，最终分类由实际 thinking 参数决定；队列错误带明确 code/status。

- [ ] 写旧竞争次序测试，断言最大 1 始终不超过 1；覆盖调整并发时唤醒、重复 release、clear、排队超时、队列上限、已取消及排队中取消、FIFO/优先级、NaN 配置。
- [ ] 运行 `node --test test/concurrency.test.js`，确认现有竞争可复现。
- [ ] 唤醒前同步预留槽位，租约仅释放一次；取消移除等待项并清理 listener/timer；统一有界容量/等待时间。重试仅保留到 Task 5 的传输层，避免重复退避。
- [ ] 跑配置+队列测试与 1000 次确定性交错调度；取消后 1 秒内 running/queued 回到零。
- [ ] 提交 `fix: bound concurrency and cancel queued requests`。

### Task 4: 消息、工具与会话保真

**Files:** Modify `message-pipeline.js`, `tool-extractor.js`, `tool-schemas.js`, `token-optimizer.js`, `reasoning-cache.js`, `reasoning-replay.js`, `session-tracker.js`, `session-keepalive.js`; create `src/script/test/messages.test.js`, `sessions.test.js`, `tools.test.js`。

**Interfaces:** `normalizeMessages(messages,{protocol,tools,sessionId}={}) -> canonical OpenAI messages`；`createReasoningStore({ttlMs,maxEntries,maxBytes,now})->{put(scope,identity,text),get(scope,identity),deleteSession(scope),clear()}`，scope 含显式会话、provider、endpoint/key 指纹；`normalizeToolCall` 对合法调用保真，返回错误而非编造所需参数。

- [ ] 将 helper 18 场景中消息/工具/缓存偏差变成产品失败用例：JSON 原样解析、path 别名、终端可选字段、strict/anyOf/$ref/const 保留、跨用户轮次工具关系、普通示例无动作、同工作区同开场白隔离、重启缺缓存明确失败、TTL/条目/字节上限。
- [ ] 运行 `node --test test/messages.test.js test/sessions.test.js test/tools.test.js`，保存对应失败。
- [ ] 实现连续工具交换的确定关联，默认无损转发；移除全局最近推理/按工具名猜测、Markdown/推理转动作、强制身份/自主行为改写、自动吞任务请求。压缩设置保留为显式选项，关闭时深度一致；任何重新接入的级别单独测试。保活改为本地状态与空闲回收并保持管理 API 兼容，不发上游 ping。
- [ ] 跑本任务及目录测试；断言缺显式会话 ID 时不做跨请求推理恢复，配置为 off 时 schema/正文不变化，所有计时器可 shutdown。
- [ ] 提交 `fix: preserve tool and reasoning history within session boundaries`。

### Task 5: 单一上游执行管线与 SSE

**Files:** Create `src/script/src/provider-transport.js`, `src/script/src/sse-parser.js`, `src/script/test/transport.test.js`, `sse.test.js`; modify `snet-handle.js`, `stream-handler.js`, `logger.js`。

**Interfaces:** `executeChat(request,{signal}={}) -> AsyncGenerator<ProxyEvent>`，request 含 Task 2 描述符、规范化消息/tools、参数、session scope；事件为 `{type:'text'|'thinking'|'tool_delta'|'done',...}`，done 保留 finishReason/usage。`parseSSE(body,{signal}={}) -> AsyncGenerator<object>`。Task 6 仅编码这些事件，不重做上游请求。

- [ ] 写失败用例：think false/null/官方级别、OpenAI none/max、完整历史、输出限额不增大、JSON 格式/Schema、tool_choice/stop/penalties；429/401/402/5xx、Retry-After、取消退避、网络断开和总时限；UTF-8/CRLF/多 data/尾包/上游 error/截断 EOF；文字+多个工具+空 reasoning+usage+length。
- [ ] `node --test test/transport.test.js test/sse.test.js`；先重现 core 探针中的错误吞没和片段丢失。
- [ ] 使用原生 fetch 和 Task 3 租约实现唯一重试/超时路径；未知网络 POST 不盲目重放；响应已向下游发出后不自动重试。实现健壮 SSE 与 reader finally 清理；删除无条件上下文压缩、旧型号 thinking/min-token 规则；修复 logger initLine 及流式拼接。
- [ ] 同一替身响应分别以流式/非流式收集，深度比较正文、工具、推理、usage/finish；跑全部 JS 测试。
- [ ] 提交 `refactor: unify cancellable upstream chat transport`。

### Task 6: 统一 Ollama/OpenAI 路由与真实 HTTP

**Files:** Create `src/script/src/app.js`, `src/script/src/protocol.js`, `src/script/test/http.test.js`, `src/script/test/fixtures/upstream.js`; replace重复链路 `server.js`，调整 `stream-handler.js`。

**Interfaces:** `createApp({config,registry,executeChat,reasoningStore,lifecycle}) -> Hono`；`normalizeRequest(body,protocol,operation,context) -> CanonicalRequest`；`encodeEvents(events,{protocol,stream,operation,signal}) -> Response`。Node 使用 @hono/node-server，Bun 使用真实 Bun.serve；server 仅启动、日志和清理。

- [ ] 写真实本地 HTTP 失败用例：GET models/tags 和 POST show ID 可逆；缺 model 400/未知 404/坏 JSON 400/字节超限 413；native chat/generate 默认 NDJSON 和 stream:false JSON；thinking/tool_name/参数对象/图片/format；SSE 增量无重复工具参数，usage/finish/newline 不变；慢读、传输取消、并发请求 src 不串；不支持操作 501 而非假成功。
- [ ] `node --test test/http.test.js`，记录实际 HTTP 路径失败；不得用抽取函数替身替代本组。
- [ ] 路由共享规范化/执行/编码，保留已有文档端点和行内补全，列表能力由 registry 生成；修复 client scope 全局状态、管理状态/ps、请求预校验、字节限额；删除强制 task_complete/删历史 fallback。实现信号关闭、会话取消和活跃请求清理；端口冲突明确失败。管理端点绑定现有 loopback 安全边界。
- [ ] 跑真实 HTTP 和全部 JS 测试，检查 native 工具多轮与带图请求；适配器对 client disconnect 的取消传到替身上游，backpressure 无持续内存增长。
- [ ] 提交 `fix: align Ollama and OpenAI endpoints with shared proxy semantics`。

### Task 7: WPF 配置和所拥有进程生命周期

**Files:** Modify `src/models/EnvConfigModel.cs`, `src/handler/EnvHandle.cs`, `CmdHandle.cs`, `src/App.xaml.cs`, `MainWindowModel.cs`、相关 resx/Designer；create `tests/Snet.CopilotProxy.Tests/`（标准 xUnit 项目，引用生产项目）。

**Interfaces:** EnvHandle 保持现有 Load/Save API，新增可指定文件路径的可测试入口；`CmdHandle.RunAsync` 的创建/退出回调在清理完成后准确调用，取消拥有终止并 await 的语义；单实例路径返回明确 owner 状态；MainWindowModel 保存启动时 endpoint/Process/task。

- [ ] 用 `dotnet new xunit` 创建 net10.0-windows 测试项目并引用生产项目，写未知键/废弃 DEFAULT_MODEL/null温度/de-DE往返；受控长运行子进程取消后退出；正常退出通知、未拥有实例不停止、改端口仍停旧 endpoint 的回归。
- [ ] `dotnet test tests/Snet.CopilotProxy.Tests/Snet.CopilotProxy.Tests.csproj -m:1 -p:UseSharedCompilation=false`，确认测试真实执行且失败归因正确，不能以构建成功替代。
- [ ] 删除 DefaultModel 属性与 env 读写，保存未知键并 invariant culture；统一拥有者、取消和 awaited 退出；构建状态 finally 恢复、正常退出更新按钮、Node/Bun 检测一致。只改必要资源字符串。
- [ ] 跑 C# 测试与 `dotnet build src/Snet.CopilotProxy.csproj -m:1 -p:UseSharedCompilation=false`；UI 有条件时验证两次启动、构建取消、改端口、关闭托盘退出，不能运行则列明。
- [ ] 提交 `fix: make desktop config and process ownership reliable`。

### Task 8: 安全构建、分发、版本与 CI

**Files:** Modify `src/script/{start,build,build-node,build-bun}.cmd`, `src/script/src/win-service.js`, `src/Snet.CopilotProxy.csproj`, `.github/workflows/release.yml`、`package.json`；create `tests/scripts/Build-Smoke.ps1`, `Validate-Package.ps1`。

**Interfaces:** 构建脚本失败返回非零；产物 launcher 仅跟踪/终止自己启动的 PID/进程；读取实际配置后决定端口，冲突不杀其他程序；统一版本从项目 Version 在构建时注入脚本产物。

- [ ] 写受控脚本测试：假 npm/编译命令失败、路径含空格、端口无害监听器存活、Bun-only/Node 选择；向 scratch 输入放假 .env/.cache/.dist 密钥哨兵并断言 publish/archive 不含它；tag匹配/不匹配/已有release逻辑不破坏历史。
- [ ] 先运行脚本回归确认失败，再修复错误码、launcher 所有权、runtime检测、CSProj 排除和依赖打包顺序；CI 加 npm ci/测试/构建/烟测，移除删除 tag/release 的手动分支。Bun 静态编译 Node-only 适配器按真实运行时分支处理。
- [ ] `powershell -NoProfile -File tests/scripts/Build-Smoke.ps1` 与 `Validate-Package.ps1`；Node 分发包启动/health/stop；Bun 可用则编译后同组烟测，SCM 单列。未实际安装/启动Windows服务不可报通过；不运行 GitHub 发布。
- [ ] 提交 `fix: validate distribution outputs and preserve release history`。

### Task 9: 压测、全量复核与使用文档

**Files:** Create `src/script/test/load.mjs`, `docs/validation/2026-10-20-modernization.md`；modify README 与上述审查报告的修复状态。

**Interfaces:** `npm run bench` 使用本地替身端点，输出 JSON 报告：requests/concurrency、TTFB、p50/p95、throughput、peak active/queued/RSS、abort release；无密钥和付费调用。验证文档逐项映射 C01-C18/H01-H11/D01-D09 至用例与结果。

- [ ] 在核心改动前使用保存基线/独立旧版副本记录相同固定负载；升级后跑 1,000 请求/50 并发与 100 个大工具结果请求，所有响应计数一致、峰值并发不超配置、队列/缓存有界、取消后 1 秒释放；不得用真实模型延迟冒充网关开销。
- [ ] 全量 `npm ci && npm test`（在 PowerShell 分开运行并检查每个 exit code）、C# tests/build、两种产物烟测与哨兵扫描；失败项回到所属任务修复再重跑相关检查。
- [ ] README 更新模型自动发现、显式 model、端点支持矩阵、think/工具/图片、实际保活语义、runtime/构建/配置、故障排查与已验证边界；移除旧型号表和 DEFAULT_MODEL 宣传。
- [ ] 有可用凭据时执行两家真实目录、JSON/SSE、推理工具多轮和视觉能力验收；IDE/WPF/Bun/SCM 分别记录。缺外部条件的项标记未验证，并保留可执行检查步骤，不写全功能已验收。
- [ ] 执行全分支独立审查、修复确认发现、复跑必要验证并提交 `test: validate proxy behavior and document compatibility`；提供改动、实际通过证据与剩余外部边界。

## 依赖顺序、覆盖与执行选择

顺序为 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9。Tasks 7/8 与核心职责可由专门审阅者核查，但同一源码文件只能有一个写入者。C01/C02/C14 由 Task 2 覆盖；H07/C10 由 Tasks 3/5/6；H01/H02/H04-H06/H08/H10/C15 由 Task 4；C05-C09/C13/H03/H09 由 Tasks 5/6；C03/C04/C12/C16/C17 由 Task 6；C11/C18/H11 由 Tasks 1/6/8；D01-D06 由 Task 7；D07-D09 由 Tasks 7/8；全部真实边界与性能由 Task 9 汇总。

本计划已自审覆盖、接口名称、测试归属和未验证边界。推荐子代理逐任务实现与独立评审：模型目录、传输、协议和桌面之间有明确但敏感的接口，任何一处失真都会破坏 Agent 工具执行。另一可选方法是在当前会话由主代理顺序实现，最后进行一次完整独立评审，成本较低但中途无独立逐任务关卡。需用户审核本计划并选择执行方式后开始实现。
