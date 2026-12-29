# 外部代理持久会话

## 目标

持久会话是默认行为。DSH 调用 Codex/Antigravity 时，优先使用
`external_subagent_send`；一次性 `subagent_codex` / `subagent_antigravity` 仍保留，
但只有在明确需要“一次任务、不要保留上下文”时才使用。

## DSH 用法

按[三端持久委派约定](../../README.md#三端持久委派约定)组织任务正文和续聊参数。

`collab_check_workspace({backend,cwd})` 只检查 Codex 或 Antigravity 的启动前提；`unchecked` 表示没有原生受限命令的成功证据。查看[工作区健康与复验](../../docs/workspace-health.md)。

先用 `collab_access({cwd,backend})` 核对方向与授权。持久派发只接受 `access` 表达权限，省略时按只读处理。普通只读用 `access:"read"`；审查用 `access:"review"`，发起方在独立授权后可用 `collab_inspect` 补充结构化目录或 Git 元数据。Codex 在本轮已确认的原生只读沙箱中可使用本地只读命令查看源码和变更。Antigravity 使用内建列表、读取和搜索。两者都应返回已验证内容与缺口。拒绝、空答及工具失败的错误码详见[权限和迁移说明](../../docs/project-access.md)。DSH 出站使用 `access:"develop"` 需要本方向项目开发权限，按 ACP 文件类审批，不得用 `full` 补位。

直接说：

> 让 Codex 检查当前项目的登录模块。
> 继续刚才的审查，修复发现的问题。
> 查看这个会话的状态和历史。

推荐使用 `external_subagent_send`。它会按 backend + session + 精确 cwd 找到或创建会话，
随后继续同一上下文。已有会话的模型和推理强度，可在确认空闲后通过
`external_session` 的 `configure` 设置；有历史不禁止配置，但不能因此更换原生会话。
不要把“ensure 创建空会话后再 configure”当作可靠的首次初始化流程：Codex 的空会话可能尚未持久化，创建进程退出后不能严格恢复。DSH 向 Codex 或 Antigravity 首次发送时可直接带配置，在同一连接中完成创建、配置确认和发送；未知旧会话不会迁移到该路径。

## 会话独立选模型

例如：「让 Antigravity 用 `gemini-4-neon`、`high` 新开一个独立审查，保持当前会话不变。」调度者先用 `list_external_agent_models({backend:"antigravity"})` 查询原生 ID，再加 `model` 查询该模型支持的强度。以下仅为示例，以实时目录为准：

```js
external_subagent_send({backend:"antigravity", cwd:"D:/work/demo", session:"review",
  description:"独立审查", access:"review", model:"gemini-4-neon", reasoning_effort:"high",
  prompt:'检查 LABEL 的读取逻辑。\nfile_path="D:/work/demo/fixtures/带 空格.py"\n列出可复现的问题和证据。'})
```

`codex` 和 `antigravity` 的两个发送工具均可只传 `model`、只传 `reasoning_effort`（按当前模型校验），或一起传。模型不提供强度选项时省略强度。模型和强度的空字符串表示未指定。两者都省略时，已有会话沿用原选择，新会话使用原生默认值。切换已有会话须保持 backend、session 和 cwd 不变并确认空闲，不修改桌面配置。无法确认指定组合时不自动换模型、降档或重试。

acpx 0.23 会把进程以 SIGTERM 退出的会话也显示为 `dead`。仅当进程已退出、没有队列租约、原生锁可取得、最后请求 ID、消息序号与完整日志中的终态相匹配时，才允许严格恢复原 ID 进行配置。`dead` 本身不证明空闲；已有 owner、未知结果、损坏日志或身份变化仍阻止操作。正常完成可继续。执行端中止的记录还必须有同一请求的本地确认。配置需要原生返回所选值，不能只依赖本地缓存回填。

## Antigravity 桌面端用法

请先注册 `antigravity-codex` stdio MCP 服务。Antigravity 桌面聊天可以直接
调用 Codex，不需要手写终端命令：

> Ask Codex to inspect the authentication flow.
> Ask Codex to continue the previous review and fix the race condition.

MCP 的 `delegate_to_codex` 默认持久化（`codex_send` 为兼容别名）；省略 session 时使用 `default`，会话按精确项目
目录隔离。`codex_exec` 是显式的一次性例外。服务记录使用 `agy-` 前缀，默认不与
DSH 的会话名共享，避免两个主控互相抢占。

MCP 服务文件：[integrations/antigravity-codex-mcp/server.mjs](../../integrations/antigravity-codex-mcp/server.mjs)

## 实现与安全边界

DSH send activation → [collaboration-worker](<collaboration-worker.mjs>) → 公共 job 服务 → [runner](<runner.mjs>) → acpx 0.23 → `codex-acp` 或本机 `agy acp`。
控制动作由 runner 处理。取消走公共任务服务，按任务 ID 和版本通知正在执行的连接。

- Codex 和 Antigravity 的新会话均在创建连接上完成首轮。两者的续聊都在持锁连接上严格恢复原生会话，先核对上一轮日志、记录 ID、原生会话和代理身份，再确认本轮权限并发送。进程退出后保留会话记录。已有队列租约会阻止并发恢复，不主动清除。权限未确认时本轮消息不进入原生历史。修复权限后用同一目录和会话名、新请求 ID 继续。
- `ensure` 仅在记录不存在时创建，不用于重置已有会话。
- 已有会话首次通过这条路径发送时绑定记录、原生会话与代理会话 ID。续聊时即使同名，记录缺失、关闭或身份变化都会拒绝发送，禁止自动替换或重试。
- 同一 backend + cwd + session 使用 `~/.acpx/dsh-locks` 互斥锁。
- 默认 `approve-reads`；审批策略不是 OS 沙箱。
- 超时或断链后先检查 status/history，再决定是否重发。
- 发布副本按下文的安装位置解析运行时，不搜索 PATH；不复制认证，也不修改原生 `CODEX_HOME`。

## 实时公共记录与取消

- 每次 DSH activation 在启动时只生成一次 `requestId`。worker 在执行前持久登记 `jobId/channelId`，运行期间将公开 assistant 增量和有限工具元数据写入公共 journal，而不是等待最终 trace。
- 根目录优先级：测试/内部显式 `deps.root` → 环境变量 `DSH_COLLAB_ROOT` → `~/.acpx/collaboration-v1`。根必须是绝对、受信任的本地目录；DSH worker、MCP 和监控器必须使用同一根才能看到同一批 jobs。
- channel 身份严格为 `backend + exact cwd + session`，不改写为 Git 根、不改变原生持久会话身份。公共日志保留跨轮 jobs；旧 `trace` 仍是有界的最近一轮兼容摘要，不能还原过去的完整历史。
- 最终父 Agent 返回兼容的 runner 结果，加 `jobId/channelId/requestId/jobState`。raw runner 对象及错误详情仅走内存/父进程输出，不作为公共日志存储；公共存储先投影，不保存 thought/reasoning/raw 输入输出。文本凭据过滤是尽力防护，不是完整 DLP。
- `eventWarning/eventGap/traceWarning/monitorWarning` 表示观察不完整，不能隐去。公共 sink 将正在处理的批次计入 16384 条／8MiB 总预算，每批最多 256 条／256KiB，普通收尾最多 30 秒、取消宽限 2 秒；大于 trace 的公开消息正文不会按 1024 字符裁切。父进程仍保留原先 1MiB stdout 收集上限；超限报错，不宣称完整返回。
- activation 的取消只向该 job 发 CAS 取消请求及其 executor 的 AbortSignal，绝不改为 session-wide CLI cancel。`ABORTED/TIMEOUT` 本身不是取消确认；未确认状态为 `unknown`，不能显示“已取消成功”。`external_session cancel` 只查找 DSH 在指定项目、目标和会话下的唯一活动 ACP 任务。没有匹配项时返回 `NO_ACTIVE_JOB`。`cancellationRequested` 仅表示已请求取消，需核对任务终态。
- 仅用户明确同意且操作者已发放限时项目 `full` 授权时，DSH 才可传 `access:"full"`，由受信任入口生成内部 `approve-all`。该入口使用相同通道的持久准入、互斥和请求去重。协作记录为 `metadataOnly`：只记任务标识、状态等必要元数据，不写提示词、正文、工具活动或兼容 trace。重放不会重新执行，也不返回旧答案。原生后端自己的历史不属于该承诺。
- 断链或队列回执不明确时，任务进入 `unknown`，同通道禁止另发、改配置或关闭会话。配置与关闭只占用本通道。控制结果不确定、进程中断时保留占用，不靠 PID 或超时自动解锁。仅当 DSH 明确报告缺少可信 PowerShell 且尚未启动进程时，才按启动前拒绝处理这类启动错误。修复环境后可显式重试。
- `history` 从结构化会话中只取用户和助手的公开文字，不再使用 CLI 拼接的预览。新输出在进入 trace、事件队列和结果前跨分片过滤常见凭据格式。已存在的历史日志不改写，任意敏感自然语言不能保证完全过滤。

## Codex 首轮初始化和纠正

Antigravity 的 `delegate_to_codex` / `codex_send` 可在发送时携带模型／推理强度。新会话不再先执行独立 ensure 再 configure，而由受控适配层在同一连接内完成创建、确认配置和首轮发送。它沿用原生日志写入与请求标识，创建前持有 scope 与预分配 record 的保护锁；不以自动重试、占位消息或模型降级解决初始化失败。

适配层只支持已校验的 acpx 0.23.0 源码及依赖组合。版本或摘要不匹配时拒绝执行，不修改全局安装、不自动降级。已有记录（包括空记录、关闭记录和未完成记录）不会被当作新会话重建；原有空会话的单独 configure 仍要求能够严格恢复。

首次初始化如果收到明确的参数拒绝，且没有任何已确认配置项、任何提示发送或历史，并已完成连接清理，可使用**同一会话名、新请求 ID、显式修正被拒字段**进行纠正。保留原 acpx 记录标识，并说明空线程原生 ID 的变化；原请求重放不执行。历史会话、未确认结果和部分成功不适用。恢复已有会话时，按最初选定的身份及模型／强度检查配置和发送，发现变化即中止。`codex_status` 保留 `session` 名称并用 `sessionDetails` 单独返回配置。

如果首轮仅因沙箱权限没有确认而停在发送前，必须核实连接已退出、原生历史及日志均为空、记录和作用域两份失败证明一致。修复权限后用同名新请求继续，可沿用此前选择的模型及强度。权限按新请求重新确认。保留原记录 ID 并标明空线程原生 ID 的变化。已有历史的续聊遇到相同拒绝时，下一轮仍严格恢复原线程。

公共配置错误可附加 `{ causeCode, phase, acknowledged }` 三个有限字段，区分恢复、模型、强度、持久化与核验阶段；原始异常文本、堆栈、嵌套原因和路径不随这些字段落盘。旧历史没有记录的原因不补造。

详细验收要求见[首轮配置修复约束](<../../docs/first-turn-configuration-fix.md>)。离线模拟通过不等于真实模型或常驻 MCP 已更新，实际测试结果与加载状态以交付说明为准。

## 长任务监控

- 任务执行结果与实时记录是两个状态。若独立最终回复已保存而过程日志有缺口，面板优先展示结果，展开“技术详情”可查看原因、截断标记和已知的丢弃数量。`EVENT_SINK_TIMEOUT` 指事件写入未及时确认，不是模型执行超时；不要据此重发任务。旧记录中缺失的过程不会自动补回。
- 批量回调首次立即交付，随后短暂合并零散事件。1 秒慢回执不再停止采集，单批最多等待 7.5 秒，不重复提交在途批次。硬上限和真实故障仍会报告；接近容量阈值时会合并同一批中的相邻正文分片，相同工具的连续重复更新保留总次数。
- **升级需同步进行**：等待当前协作任务安全结束，更新并重启共用任务库的 DSH 和 Antigravity MCP，再启动新任务。旧校验器不认识新工具计数字段，混用版本可能把新日志误判为损坏。不要因此删除日志或清理锁。

## 重连与安装边界

- UI 断开不自动取消任务；worker 存活时执行可继续。worker/Host 进程丢失后，核心会将无法确认的任务视为 unknown，禁止自动重发或伪造成功。unknown job 会阻塞同 channel，当前没有自动解锁／重建接口，应先核验原会话。
- 同一 `requestId`、同一请求重放返回已有 job，不再调用模型；已完成重放只返回保存的公开结果，并带 `replayed/publicResultOnly`，不会伪造未持久化的原生 metadata。新 activation 是新 requestId；人工重试前先检查旧 job。
- [package.json](<package.json>) 的 files 清单包含 worker、runtime 源码、文档与测试，但 **不把父目录的 core 自动变成独立 npm 依赖**。当前是本地工作区布局：worker 相对引用 [collab-core](<../../integrations/collab-core/index.mjs>)，安装/部署必须保留这个目录关系。不能仅拷贝此插件子目录就宣称可独立分发。
- 本轮仅修改工作区源码，未安装 bundle、未改配置。安装若报告 `restart-required`，必须按实际结果重启后验证，不能宣称已有桌面进程已热更新。真实侧栏展示与真实模型调用须单独验收。

## 发布副本的依赖与运行时路径

保留完整目录结构。从源码安装时在根目录执行 `npm ci --ignore-scripts`。精简 ZIP 已包含锁定的 `acpx@0.23.0` 与 `@agentclientprotocol/codex-acp@2.13.0`，无需再安装依赖。这两个版本约束针对协作依赖。Codex CLI 单独选择，版本仅用于诊断。安装依赖本身不代表登录、额度、生成或真实恢复已验证。

路径按需解析，不在导入 runner 时加载依赖，因此缺少 acpx 不影响纯 fixture 测试。ACPX 和适配器默认只查本仓库根 `node_modules` 的 package entry（支持包管理器符号链接），不查 cwd、父项目、PATH 或全局 npm。版本不符、缺少固定内部模块或缺少 binary 都明确失败；不会自动安装、下载、调用模型或切换全局版本。`@openclaw/fs-safe/file-lock` 从选定 acpx package 解析，兼容 npm hoist，不假设嵌套路径。

| 环境变量 | 含义 |
| --- | --- |
| `DSH_INSTALL_DIR` | 安装版隔离检查使用的 CLI 包绝对目录。桌面组件直接使用宿主的 `profileContext.installAnchor`。 |
| `DSH_NODE_EXECUTABLE` | DSH 提供的运行时可执行文件。Desktop 可为 Electron；worker 显式设置 `ELECTRON_RUN_AS_NODE=1`。非 DSH 启动入口应明确提供合适 Node 运行时，不能依赖固定系统目录。 |
| `DSH_ACPX_PACKAGE_DIR` | 可选：指定完整 `acpx@0.23.0` package 绝对目录（含 manifest、dist 与可解析依赖）；设置但无效时立即失败，不回退。 |
| `DSH_CODEX_ACP_PACKAGE_DIR` | 可选：指定 `@agentclientprotocol/codex-acp@2.13.0` package 绝对目录。 |
| `CODEX_PATH` | 优先使用指定的原生可执行文件绝对路径。显式路径失效时停止。 |
| `DSH_CODEX_PACKAGE_DIR` | 其次使用指定的官方 npm 包 `@openai/codex` 的绝对目录（含 package.json）。Windows 未指定时使用 `%APPDATA%/npm/node_modules/@openai/codex`。非 Windows 或自定义安装位置请设置其中一项。 |
| `AGY_EXECUTABLE` | 一次性路由所用的 Antigravity 可执行文件绝对路径，也可用该组件的 `antigravity` 配置。 |

健康检查和启动应继承相同的宿主设置。每次启动从选定包内解析平台依赖或旧版内置 vendor，随原地升级更新。缺失时不会改用适配器附带的 CLI 或旧副本。

一次性路由的 `codexArgs` 留空时使用仓库内 [codex-launch.mjs](<../../integrations/acpx/codex-launch.mjs>)，参数按独立 argv 传递。两个后端默认拒绝审批请求。缺少 Antigravity 可执行文件路径会阻止一次性路由组件激活，其他组件独立加载。持久 runner 仍要求显式配置 acpx 的共享 launcher，详见 [Agent 协作](../agent-collaboration/README.md)。

## 隔离验证

回归命令（工作区根运行）：

```powershell
node --test plugins/persistent-agents/send-model-choice.test.mjs plugins/persistent-agents/collaboration-worker.test.mjs plugins/persistent-agents/shared-send.test.mjs plugins/persistent-agents/runner.test.mjs plugins/persistent-agents/trace-store.test.mjs integrations/acpx/codex-launch.test.mjs integrations/collab-core/service.test.mjs
```

截至 worker 接入回归：78 tests／78 pass；新增测试后以实际运行结果为准。worker 测试使用临时根和 injected executor/lock，runner 测试注入 runtime/store/process，不调用真实模型、不写真实 HOME trace。核心测试含合成子进程与临时 journal。以上不能替代 Codex/Antigravity 三轮恢复、宿主侧栏显示或端到端延迟验收。
