# CopilotProxy 现代化验证记录

日期：2026-10-20（Asia/Shanghai）。原始基线 `b4f6f97841439e6437c87c40818682bf2601cd62`；Task 9 集成基线 `161118aa482eafc57a35d265fd701b8750e999ff`；最终整分支修复基线 `cac6523535f995dfb774db7b64fc0bfc40beb020`。本轮修复更新下列测试数及传输/配置/桌面行为；旧原始证据仍按历史结果保留。

38 项发现均有对应实现与本地回归；这不等于实际 GUI、SCM、远程 CI 或未来供应商模型已验收。最初[全量审查](../superpowers/reviews/2026-10-20-full-code-review.md)和[获批设计](../superpowers/specs/2026-10-20-proxy-modernization-design.md)保留历史依据。最终整分支独立评审、密钥终检和推送由控制器另行执行；本次未发布 release。

## 最终整分支审查修复

I1：响应编码器观察传输自己的总超时信号，不依赖下游继续读取即可归还迭代器。六个暂停读取用例覆盖 OpenAI/native 编码的文本、推理及工具增量，验证取消自有上游、槽位与 onFinish 恰好释放一次、输出 REQUEST_TIMEOUT 且没有假成功终止。另两个实际应用用例验证暂停读取时 active_requests 也归零；原有外部取消及 JSON/SSE 成败回归仍通过。

I2：历史消息的可选 `tool_calls:null` 视为空，转发时保留。两个实际 localhost 端点均使用既有 MiMo JSON 形状，将完整原样返回的助手追加到第二轮后成功；非空非法形状仍返回 400，合法工具历史和推理回归仍通过。

I3：MainWindowModel 的实际构建/设置操作委托给 DesktopRuntimeController，App.StartPath、EnvHandle.Load/Save 和启动共用所选入口的配置。六个生产引用控制器用例（构建用例执行实际 CmdHandle 子进程）验证：源配置不同或缺失时 Build/Rebuild 保留分发配置字节；属性编辑器未返回隐藏键时仍保留端口、Key 与未知值；首次构建仅给缺失配置复制源字节或写入默认值，源模式回退保留。这是控制器/进程验证，不是 WPF 弹窗验收。

M1：loadConfig 捕获 REQUEST_LOG，startServer 按快照启用日志。默认/快照回归和真实启动子进程验证 false 关闭元数据、true 保留元数据，端口冲突仍走独立错误通道。

全新 npm ci 后顺序执行：JS **156/156**、实际 C# **24/24**、实际 VS MSBuild Debug/Release 均退出 0。记录为 `.superpowers/sdd/2026-10-20-proxy-modernization/final-fix-{npm-ci,js-full,csharp-full,vs-debug,vs-release}.{stdout.log,stderr.log,exit.json}`。

本轮 Node x64/Bun 冒烟 16/16、Node x86 WOW64 冒烟 13/13、实际 WPF publish/ZIP 六处哨兵检查均通过。Release 和 scratch publish 各输出 72 行既有 nullable 警告（36 个位置，WPF 临时/最终编译重复）；本轮增量 Debug/C# 命令未输出警告，不代表所有警告消失。证据另见 `final-fix-{build-smoke,x86-smoke-final,package,bench}`。

本轮本地负载普通 1000/1000、大工具历史 100/100、三波各 100/100，实际槽位峰值 15、排队峰值 35；第 51 个请求返回 503 且未触达上游；50 个同时取消在 55.89 ms 后全零。仅取消网络关闭传播期间观测到 16，非取消阶段不超过 15，仍遵循既有 Ruling 15。独立代理 RSS 峰值 370,638,848 bytes，后三波结束为 358,973,440 → 290,799,616 → 294,547,456 bytes；短时回落不证明长期稳定。普通 p50/p95 为 118.66/202.50 ms、吞吐 383.20 req/s；大工具历史为 481.52/790.20 ms、86.80 req/s。完整新采样和产物路径在本地 final-fix-report.md 记录；以下旧性能曲线保留历史身份。既有 nullable 警告及 GUI/SCM/真实供应商/远程 CI 边界未重新标记为通过；本轮没有付费供应商请求。

## NB1 桌面构建退出补充

在 `ed71721` 的有限重审中，原 I1/I2/I3/M1 均已确认修复；另发现新增控制器等待 CmdHandle 时捕获 UI 上下文，WPF 同步等待退出可能阻塞该 continuation。按 Ruling 16 仅给该 await 增加 `.ConfigureAwait(false)`；其后只有文件操作，无需 UI 上下文。既有不泵送上下文退出回归扩展为直接 CmdHandle 和实际 DesktopRuntimeController 两种路径：先等待自有子进程报告 PID，再取消并同步等待任务，断言子进程退出且没有上下文投递。RED 为直接路径通过、控制器路径超时并有 1 个待执行 continuation；GREEN 两项均通过。最新实际 C# 全套 **25/25** 通过；JS 156/156 是此前结果，本次没有修改或重跑 JS/运行时/压测。本轮实际 VS MSBuild Debug/Release 均退出 0，新的 WPF Release publish/ZIP 再次通过六处哨兵检查；完整编译仍有既有 72 行 nullable 警告。确切命令、原始输出与最新包路径见 `final-fix-nb1-*` 及本地 final-fix-report.md；保留上文 24/24 的原始修复轮身份。

## 可执行检查与证据位置

在仓库根目录逐条执行并检查退出码，不要在 npm ci 删除/替换依赖目录时并发执行 MSBuild 文件枚举：

```powershell
npm.cmd --prefix src/script ci
npm.cmd --prefix src/script test
npm.cmd --silent --prefix src/script run bench > local-load.json
dotnet test tests/Snet.CopilotProxy.Tests/Snet.CopilotProxy.Tests.csproj -m:1 -p:UseSharedCompilation=false --logger "console;verbosity=normal"
& '<Visual Studio 安装目录>/MSBuild/Current/Bin/MSBuild.exe' Snet.CopilotProxy.sln /restore /t:Build /p:Configuration=Debug '/p:Platform=Any CPU' /m:1 /p:UseSharedCompilation=false /v:minimal
# Release 同上，替换 Configuration
powershell -NoProfile -File tests/scripts/Build-Smoke.ps1 -BunPath '<实际 Bun.exe>'
powershell -NoProfile -File tests/scripts/Validate-Package.ps1
powershell -NoProfile -File tests/scripts/Release-Smoke.ps1
```

Task 9 历史快照： `npm test` 明确选择 `test/*.test.js`，143 个真实测试通过，不运行 `load.mjs`；原来的 145 个计数额外包含两个被自动发现的 fixture 模块。全新 `npm ci`、JS 143/143、C# 18/18、实际 Visual Studio Professional 18.11.0 MSBuild Debug/Release 均退出 0。Debug、Release、scratch publish 分别输出 74、37、74 行既有 nullable 警告，受 WPF 临时/最终编译与增量编译影响，不把少输出警告说成已修复。初次 C# 检查在同时 npm ci 时出现 BG1002/BG1003（字面 `**/*.xaml`）；之后顺序执行实际 VS 编译和同一 C# 命令均通过，未修改项目文件。并发目录替换是可能原因，未把推断当作确定根因。

本机完整证据位于忽略目录 `.superpowers/sdd/2026-10-20-proxy-modernization/`：`task-9-{npm-ci-final,js-final,csharp-final,vs-debug,vs-release,build,x86-build,package,release}` 各有 `.stdout.log`、`.stderr.log`、`.exit.json`（明确子进程退出码）。`task-9-report.md` 记录最终 SHA、确切命令与分发路径。独立外部证据根目录为 `D:/codex/artifacts/copilotproxy-audit-20261020/`；下列 JSON 文件均指该目录，包含当时 revision/时间和清洗后的状态，不随仓库分发。没有将私有 env 或密钥复制进仓库。

## 38 项发现逐项映射

表中“通过”指命名的本地回归/实际本地 HTTP，外部边界单列。JS 测试均位于 [`src/script/test`](../../src/script/test)，桌面测试位于 [`DesktopTests.cs`](../../tests/Snet.CopilotProxy.Tests/DesktopTests.cs)，构建脚本位于 [`tests/scripts`](../../tests/scripts)。测试名称保持可搜索，未使用同一实现计算预期值。

| ID | 对应实现与独立预期 / 用例 | 结果及边界 |
|---|---|---|
| C01 | models：`discovers future IDs from both official endpoints and preserves opaque colons and case` | 通过；未来 ID 不被型号白名单过滤 |
| C02 | models：`normalizes authoritative metadata and leaves identity-only MiMo capabilities unknown`；HTTP 官方缺字段补充/API 优先 | 通过；未知值不伪造，账号目录实测另列 |
| C03 | HTTP：`actual HTTP catalog IDs roundtrip into show without fabricated model variants` | 通过，非空 `/v1/models` 与 show 可用 |
| C04 | HTTP native image/schema/tools；真实三轮 OpenAI SSE→native JSON→OpenAI JSON | 本地通过；真实 7/7 对话通过 |
| C05 | transport：`thinking controls use exact official values...`；MiMo exact cap、SDK | 通过；显式 128/2048 cap 未增加，默认控制不按名称猜测 |
| C06 | transport required reasoning / exact scope；native reasoning roundtrip；真实三轮所有前序 hash | 通过；允许真实空 reasoning，不能伪造非空 |
| C07 | transport：`upstream 429, authentication, quota and 5xx remain errors...`；HTTP 预响应错误 | 通过；流后错误不输出成功终止 |
| C08 | HTTP：`OpenAI SSE emits tool argument/name fragments once and keeps real usage and finish` | 通过；真实长参数只拼一次、usage/length 保留 |
| C09 | SSE split UTF-8/CRLF/尾包、`JSON byte reads share cancellation and SSE requires both termination markers` | 通过；缺 finish 或字面 DONE 均不推断成功 |
| C10 | HTTP stalled downstream disconnect、transport deadline/reader cancel；本地饱和压测 | 通过；取消清空小于 1 秒，网络关闭传播边界见下 |
| C11 | config：`loads configuration before legacy module initialization without upstream calls`、preserves real Bun；双运行时 smoke | 通过；相同启动配置供发现与推理 |
| C12 | HTTP：`native default NDJSON and stream false JSON preserve newlines, thinking, usage and finish` | 通过；真实分片由统一事件链编码 |
| C13 | transport 完整长历史及显式参数；load 100×262144 字符；MiMo exact cap | 通过，off 不截断；基线 0/100 保真改善为 100/100 |
| C14 | models TTL/stale/auth/rotation/parallel refresh/old response race | 通过；成功目录最多同范围 1h、失败冷却 5s |
| C15 | messages full-history clone；tools Markdown/XML/JSON examples never actions；HTTP 每请求上下文 | 通过；真实用户轮次不被内部标记吞掉 |
| C16 | HTTP：`local-only actions return honest 501...` | 通过；不提供假 embedding 或本地模型管理成功 |
| C17 | HTTP JSON/模型/字节限额、chunked multibyte limit/prevalidation | 通过，400/413 在转发前明确失败 |
| C18 | runtime occupied listener；真实 source/managed health/stop；config Node/Bun detection | 通过；冲突不杀占用者，不静默换端口 |
| H01 | tools：`valid tool JSON preserves bytes, ID, path aliases and terminal optional fields` | 通过；任意已声明工具、合法 JSON 原样保留 |
| H02 | sessions exact scope / same workspace no continuity / model isolation / history fingerprint | 通过；无跨工作区、端点、凭据或历史回退 |
| H03 | SSE：`request logging completes outside TTY, defaults to metadata and redacts configured keys even in DEBUG` | 通过；非 TTY 完成回调无异常 |
| H04 | tools：`Markdown, XML and JSON examples never become actions` | 通过；不会从说明生成动作 |
| H05 | messages：`off compression preserves full bodies, schema keywords and strict mode` | 通过；strict/const/anyOf/additionalProperties 保留 |
| H06 | tools 合法字段/0/false/别名/终端可选参数；missing required rejection | 通过；不制造默认参数遮盖真实值 |
| H07 | concurrency：1000 interleavings、FIFO/priority/overflow/abort；HTTP load | 通过，活跃≤配置，排队有界 |
| H08 | messages deterministic no-ID association / invalid exchanges reject / sequential native unnamed results | 通过；歧义拒绝，不剥离合法历史 |
| H09 | SSE：`legacy assembly concatenates reasoning and names...`；JSON/SSE equivalence | 通过；伴随文本、并行工具与推理完整 |
| H10 | sessions：`reasoning TTL, entry and UTF-8 byte bounds apply to all entries`；load | 通过；无永久例外绕过容量 |
| H11 | config Node bridge / real Bun；distribution bare Node service fails explicitly；实际包 delegation | 通过运行时/隔离 SCM 命令；实际 SCM 未验证 |
| D01 | `SecondInstanceDoesNotAcquireFirstInstanceOwnership` | 通过所有权回归；GUI 首窗口唤醒/PID 的端到端验收未执行 |
| D02 | Build-Smoke source 与 managed occupied-port / unrelated-listener survival | Node x64、x86 WOW64、Bun x64 本地通过 |
| D03 | `CancellationTerminatesAndAwaitsOwnedChild`、`ConfigPortEditStopsOldOwnedListenerAndPreservesUnrelatedListener` | 通过实际自有子进程；停止树可能强制结束，不等同 HTTP 鉴权停机 |
| D04 | `ShutdownDoesNotRequireTheCallingUiContextToPump`、`NormalExitNotifiesAfterAllOutputAndExit` | 通过；真实 WPF UI 退出流程未手动验收 |
| D05 | `LoadSavePreservesUnknownKeysAndInvariantNullableTemperature`、`SaveRemovesRetiredDefaultModelEvenFromExtraKeys` | 通过；未知键保留，旧默认模型键丢弃 |
| D06 | 同一配置 theory 的文化/空 nullable 往返；`NewConfigurationLeavesTemperatureToUpstream` | 通过 |
| D07 | Build-Smoke npm/compiler failures、path spaces、locked-output rollback、真实运行时启动 | 通过；失败非零，旧产物/配置保留 |
| D08 | Validate-Package 实际 publish+ZIP 的六处假密钥哨兵；manifest package path/hash rejection | 通过；实际密钥终检由控制器另行记录 |
| D09 | Release-Smoke 六个发布决策、三种架构映射、项目版本统一 | 本地通过；未运行远程 Actions、tag/release 发布 |

## 独立本地负载与内存

[`test/load.mjs`](../../src/script/test/load.mjs) 是可独立执行的本地夹具：外层协调器和上游、独立实际 `startServer` 子进程、真实 Hono HTTP / provider transport / 队列 / 推理存储。只传入允许的基本系统环境和合成凭据，空的临时配置文件隔离用户 `.env`；上游 fetch 被限制为夹具 origin。20ms 固定上游，不使用真实模型延迟估算网关开销。TTFB 为 JSON 响应头可用时间，不是供应商首 token。

`task-9-bench-final-accepted.stdout.log` 是完整 JSON，包括 10ms 目标采样（实际间隔受调度影响）。普通请求 1000/1000、大工具历史 100/100、另三波各 100/100 均成功，文本/finish/usage 和完整工具结果均断言一致。配置活跃 15、等待 35；第 51 个请求 503，未触达上游。取消同时发给 50 个客户端，50 个调用均观察到 AbortError，**131.34ms** 后队列、槽位和上游连接均为零。31 条 4096 字节推理加固定键恰好满足注入的 128KiB 字节预算；条目配置为 64，TTL 1 秒后清理为零。生产缓存默认值仍为 5000 条/16MiB/24h；生产默认排队容量仍为 100，夹具使用更小边界以实际触发。

| 工作负载 | p50 / p95 总耗时 ms | TTFB p50 / p95 ms | 吞吐 req/s | 峰值活跃/排队 |
|---|---|---|---|---|
| 1000 普通 / 50 客户端 | 123.44 / 193.29 | 123.23 / 193.20 | 385.10 | 15 / 35 |
| 100 大工具历史 / 50 客户端 | 544.48 / 858.08 | 544.33 / 857.95 | 75.74 | 15 / 30 |

最终轮在编译检查结束后执行，仍不是标准化硬件基准；下表的控制器公平对照为顺序运行。独立代理 RSS 峰值 **349,302,784 bytes**，大载荷结束约 316.2MB，后三波结束约 337.7→267.3→277.0MB，出现 GC 回落，没有这段短窗口内持续单调增长的证据。先前 `task-9-bench-accepted` 与早期 .NET 检查有 CPU/IO 重叠，原始输出保留，不用其延迟作隔离比较。保留完整曲线；短时三波不证明无限时长无泄漏，RSS 也不等于存储的有效正文大小。

最初 RED `task-9-bench` 是夹具没有把定制缓存注入 transport；之后 `task-9-bench-final/green/logical/phase` 的全局上游计数将异步关闭通知算作占用槽位，曾看到 16–18。最终按逻辑响应完成/finish/提前 close 的 releaseOnce 计数，并保留按阶段网络观测：普通/大载荷/非取消处理不超过 15，实际子进程槽位始终不超过 15，取消传播时仍可能短暂有 **16** 个尚未观察到关闭的 HTTP 响应（此前诊断轮 17）。这不是 16 个已拥有的代理槽位；不能把网络关闭通知时间当作槽位生命周期，也不能保证供应商在观察到关闭前已经停止计算。要保证全局每一微秒供应商任务数，需要供应商确认取消协议。该边界明确保留，未改成“先取消队列”弱化同时取消场景，严格并发上限仍为 15。

### 原始副本的固定对照

所有证据位于外部根目录。`baseline-b4f6f97` 的 54 个跟踪文件哈希重新与 `inventory.json` 一致。相同外部 `fixed-http-benchmark.mjs` 固定 1000 请求/50 客户端、配置 15、100 个 262144 字符工具结果；自动兼容旧版导入自启动及新版 `startServer`。第一次新版仅导入启动的无效结果 `fixed-http-modernization-invalid-startup.json`（零负载）保留且排除。

最新 `--equal-delay` 只移除 SSE 的额外 2ms 尾部计时，旧 JSON/新 SSE 均用相同 20ms 夹具；Windows 计时粒度可能把旧额外等待放大，先前结果不能作为纯网关开销比较。

| 相同 20ms，无额外 SSE 等待 | 旧版 `fixed-http-baseline-equal-delay.json` | 新版 `fixed-http-modernization-equal-delay.json` |
|---|---|---|
| 普通成功数 / p95 / 吞吐 | 1000 / 231.49ms / 383.76 req/s | 1000 / 192.61ms / 374.17 req/s |
| 普通峰值 RSS | 155,025,408 B | 149,348,352 B |
| 大工具结果完整保留 | 0/100（只转发 2628 字符） | 100/100（262144 字符） |
| 大载荷响应成功 / p95 / RSS | 100 / 542.39ms / 276,627,456 B | 100 / 743.09ms / 286,773,248 B |
| 取消后状态 | 1112.60ms 仍 15 活跃 + 35 排队 | 95.78ms 后 0 活跃 + 0 排队 |

旧版大载荷快是有损转发，不能称为等价工作性能优势；新版正确处理约百倍工具正文。普通尾延迟改善、吞吐相近但略低，不作“全面更快”承诺。先前 `fixed-http-baseline.json`、`fixed-http-baseline-recheck.json`、`fixed-http-modernization.json` 也保留：普通 p95/吞吐分别约 185ms/460、1146ms/299、192ms/350，说明环境与计时方式存在显著方差。

## 真实供应商与真实 Copilot SDK

以下是已授权的既有实际 HTTP 验收，Task 9 没有新增付费调用。共 **66 次实际聊天 POST 尝试**，含初始失败、直接诊断和有针对性的重试；不是 66 个全部成功测试。外部工具只在进程内读取私有配置，报告不含 Key/授权头。供应商目录是账号当时快照，不是运行时 allowlist。

| 验收 | 结果与证据 |
|---|---|
| 官方目录 | 当时 2 个 DeepSeek + 5 个 MiMo 通用聊天模型；专用 ASR/TTS 不纳入聊天失败数。ID 保留官方大小写与原值 |
| JSON/SSE 基础生成 | `live-basic-models-after-null-fix.json`：14/14 HTTP200、非空内容、真实 finish / DONE；原始 `live-basic-models.json` 为 8 通过/6 失败。直接 MiMo nullable 响应确认是真实协议形态，修复后全矩阵重跑，不归因额度 |
| 视觉 | 5 个已知视觉模型 × OpenAI/native JSON：合计 10/10。`live-vision-models.json` 8/10 在 8 token cap 内识别红色；2 个 native 场景正确 length 截断，`live-vision-models-retest.json` 明确提高为 32 后 2/2。256×256 PNG 独立解码 RGB255/0/0，不是生成图服务。没有把截断当代码故障 |
| 推理工具三轮 | `live-reasoning-tools-assessment.json`：7/7 对话，OpenAI SSE→native JSON→OpenAI JSON；thinking 开启、2048 cap 原值、原生 ID/函数/参数/随机 marker、全部此前 reasoning hash（含空串）一致。工具仅返回内存 marker，不执行网络/文件/命令 |
| 初始工具探针偏差 | `live-reasoning-tools-models.json` 初始 19 POST：4 直接通过；两个 DeepSeek 被不合理“每轮 reasoning 非空”断言判失败；MiMo v2.5-pro 被外部客户端后续空 ID 覆盖首 ID。保留原始结果；`...mimo-pro-retest.json` 1 次定位、`...retest2.json` 3 次完整对话通过。评估器仅重评空 reasoning 断言，不制造推理、不重跑已通过模型 |
| 实际 SDK / 本地上游 | `copilot-sdk-proxy-wire[-sse].json`、`copilot-sdk-proxy-mimo-wire[-sse].json`：官方 SDK1.0.23/runtime1.0.100→实际代理→本地夹具，多轮工具/非工具推理、精确 ID/cap、binary thinking 全部通过；不是直接夹具替代代理 |
| SDK 空 ID 增量 | `copilot-sdk-proxy-mimo-empty-id.json` / `-sse.json`：初始有效 ID/名称，后续 id/name 空串+参数片段；JSON/SSE 两次退出0、8 个断言全通过、工具仅一次、final/followup wire-ok。该两次诊断未单独捕获 stderr，不声称 stderr=0。实际 IDE GUI 均 false |

基础账号聊天 ID 快照：`ds/deepseek-flash`、`ds/deepseek-v4-pro`、`mimo/mimo-v2.5`、`mimo/mimo-v2.5-pro`、`mimo/mimo-v2.6-flash`、`mimo/mimo-v2.6-pro`、`mimo/mimo-v2.6-pro-ultraspeed`。视觉覆盖前述 DeepSeek flash 和 MiMo v2.5 / 三种 v2.6；未从 v2.5-pro 名称推断视觉。旧型号可能由供应商退役，未来运行仍以官方目录为准。

## 运行时、桌面、发布与剩余边界

- 新鲜本地 Build-Smoke：Node24 x64、Bun1.4.3 x64、Node22.23.3 ia32 WOW64 真实包均验证运行时身份、占用端口存活、健康、聊天/推理、停止、托管父进程结束后的子进程收束；配置/编译失败与后段文件锁失败的回滚均通过。对应 scratch、清单及所有子命令日志由 Task9 报告定位。Node22 维护结束 **2027-04-30**，Node24 没有官方 Windows x86 产物；原生 32 位 OS、x86 WPF GUI 仍未验收。移除固定 4GiB 堆限制，保留架构默认值。
- `service.exe` 是两种运行时的托管 SCM 包装器；裸 JS/Bun 管理命令只委托经清单 SHA 验证的相邻入口或失败。SCM 命令仅执行隔离记录器，不是真实安装。历史 Task8 曾因不正确 PATH 夹具尝试真实 `sc create`，结果 Access denied/5，未成功更改；保留原始记录并修正隔离，后续没有真实 SCM 操作。
- 最新实际 publish+ZIP 的六个假密钥哨兵均未泄漏。工作 `.dist` 保留本地 `.env`，只允许当前清单输入形成分发包。构建失败保留既有产物/配置，晚期安装失败回滚；同时回滚 I/O 故障会保留恢复备份。未宣称断电原子性。
- 配置按启动快照；桌面保存需重启自己拥有的服务才能生效。终止自己拥有的进程树可采用强制结束，不依赖对任意地址发送 HTTP stop。推理恢复要求显式会话与完整前序规范化历史指纹；客户端改写/压缩历史会安全 miss，应继续发送原生推理历史。失败目录冷却 5 秒；可用陈旧结果最多 1h。
- upstream null role/id/name 增量为无更新，空 ID/name 增量不覆盖有效身份；完成的工具调用仍必须有非空 ID 与名称。SSE 要求真实 finish 与字面 DONE，不把无标记 EOF 推断成功。MiMo recognized non-none effort 都映射同一个 enabled 模式，none 关闭，没有强度档位承诺。
- 实际 VS18.11 MSBuild 是开发/编译证据；实际 Copilot SDK 是协议证据。Visual Studio 18.10+ 新 Agent (Preview)、VS Code Custom Endpoint 设置按当前官方文档核对，GUI、普通内联补全、真实编辑动作未验收。工具验收只执行被动内存函数。
- 远程 GitHub Actions、真实发布、实际 SCM、原生32位 OS、WPF/IDE GUI、长时间压力稳定性、未来账号权限与未来模型均未验证。最终真实密钥字面终检需覆盖跟踪文件、基线后所有 Git 对象及三个实际分发目录，由控制器在最终提交后执行，不把旧扫描结果当作本次终检。
