# 外部代理持久会话

## 目标

持久会话是默认行为。DSH 调用 Codex/Antigravity 时，优先使用
`external_subagent_send`（`external_session_send` 是兼容别名）；一次性 `subagent_codex` / `subagent_antigravity` 仍保留，
但只有在明确需要“一次任务、不要保留上下文”时才使用。

## DSH 用法

直接说：

> 让 Codex 检查当前项目的登录模块。
> 继续刚才的审查，修复发现的问题。
> 查看这个会话的状态和历史。

推荐使用 `external_subagent_send`（`external_session_send` 保留为兼容别名）。它会按 backend + session + 精确 cwd 找到或创建会话，
随后继续同一上下文。模型和推理强度如需指定，应在首轮前通过
`external_session` 的 `configure` 设置；已有历史不会被重新绑定到另一个模型。

## Antigravity 桌面端用法

本机已注册 `antigravity-codex` stdio MCP 服务。Antigravity 桌面聊天可以直接
调用 Codex，不需要手写终端命令：

> Ask Codex to inspect the authentication flow.
> Ask Codex to continue the previous review and fix the race condition.

MCP 的 `delegate_to_codex` 默认持久化（`codex_send` 为兼容别名）；省略 session 时使用 `default`，会话按精确项目
目录隔离。`codex_exec` 是显式的一次性例外。服务记录使用 `agy-` 前缀，默认不与
DSH 的会话名共享，避免两个主控互相抢占。

MCP 服务文件：[integrations/antigravity-codex-mcp/server.mjs](../../integrations/antigravity-codex-mcp/server.mjs)

## 实现与安全边界

DSH send activation → [collaboration-worker](<collaboration-worker.mjs>) → 公共 job 服务 → [runner](<runner.mjs>) → acpx 0.23 shared runtime → `codex-acp` 或本机 `agy acp`。
控制动作（ensure/configure/status/history/trace/summary/cancel/close）仍直接走 runner/CLI；新增监控不改变已有默认 scope、模型或权限。

- 空闲 TTL 30 秒只回收进程，记录仍保留；下次 send 会恢复。
- `ensure` 仅在记录不存在时创建，不用于重置已有会话。
- 有历史的会话固定 native session ID；恢复失败报错，不自动新建替代、不自动重试。
- 同一 backend + cwd + session 使用 `~/.acpx/dsh-locks` 互斥锁。
- 默认 `approve-reads`；审批策略不是 OS 沙箱。
- 超时或断链后先检查 status/history，再决定是否重发。
- 发布副本从仓库本地依赖或明确环境变量解析运行时，不搜索全局 npm 或 PATH；不复制认证，也不修改原生 `CODEX_HOME`。

## 实时公共记录与取消

- 每次 DSH activation 在启动时只生成一次 `requestId`。worker 在执行前持久登记 `jobId/channelId`，运行期间将公开 assistant 增量和有限工具元数据写入公共 journal，而不是等待最终 trace。
- 根目录优先级：测试/内部显式 `deps.root` → 环境变量 `DSH_COLLAB_ROOT` → `~/.acpx/collaboration-v1`。根必须是绝对、受信任的本地目录；DSH worker、MCP 和监控器必须使用同一根才能看到同一批 jobs。
- channel 身份严格为 `backend + exact cwd + session`，不改写为 Git 根、不改变原生持久会话身份。公共日志保留跨轮 jobs；旧 `trace` 仍是有界的最近一轮兼容摘要，不能还原过去的完整历史。
- 最终父 Agent 返回兼容的 runner 结果，加 `jobId/channelId/requestId/jobState`。raw runner 对象及错误详情仅走内存/父进程输出，不作为公共日志存储；公共存储先投影，不保存 thought/reasoning/raw 输入输出。文本凭据过滤是尽力防护，不是完整 DLP。
- `eventWarning/eventGap/traceWarning/monitorWarning` 表示观察不完整，不能隐去。正常共享 sink 有 256 条／1MiB 队列及有界 drain；大于 trace 的公开消息正文不会按 1024 字符裁切。父进程仍保留原先 1MiB stdout 收集上限；超限报错，不宣称完整返回。
- activation 的取消只向该 job 发 CAS 取消请求及其 executor 的 AbortSignal，绝不改为 session-wide CLI cancel。`ABORTED/TIMEOUT` 本身不是取消确认；未确认状态为 `unknown`，不能显示“已取消成功”。显式控制工具 `external_session cancel` 仍是既有 session 级动作。
- `approve-all` 不受当前 core 支持：worker 显式走原 legacy runner，保留原审批策略，返回 `monitorUnavailable`，不悄悄降为 approve-reads，也不声称存在公共 job 监控。

## 重连与安装边界

- UI 断开不自动取消任务；worker 存活时执行可继续。worker/Host 进程丢失后，核心会将无法确认的任务视为 unknown，禁止自动重发或伪造成功。unknown job 会阻塞同 channel，当前没有自动解锁／重建接口，应先核验原会话。
- 同一 `requestId`、同一请求重放返回已有 job，不再调用模型；已完成重放只返回保存的公开结果，并带 `replayed/publicResultOnly`，不会伪造未持久化的原生 metadata。新 activation 是新 requestId；人工重试前先检查旧 job。
- [package.json](<package.json>) 的 files 清单包含 worker、runtime 源码、文档与测试，但 **不把父目录的 core 自动变成独立 npm 依赖**。当前是本地工作区布局：worker 相对引用 [collab-core](<../../integrations/collab-core/index.mjs>)，安装/部署必须保留这个目录关系。不能仅拷贝此插件子目录就宣称可独立分发。
- 本轮仅修改工作区源码，未安装 bundle、未改配置。安装若报告 `restart-required`，必须按实际结果重启后验证，不能宣称已有桌面进程已热更新。真实侧栏展示与真实模型调用须单独验收。

## 发布副本的依赖与运行时路径

必须保留整个仓库目录关系，在仓库根安装锁定依赖：`acpx@0.23.0` 与 `@agentclientprotocol/codex-acp@2.13.0`。后者依赖 `@openai/codex`，无需重复安装到根；运行 Codex 仍需适合当前平台的 optional binary package，安装后必须检查二进制文件是否存在。安装依赖本身不代表登录、额度、生成或真实恢复已验证。

路径按需解析，不在导入 runner 时加载依赖，因此缺少 acpx 不影响纯 fixture 测试。默认只查本仓库根 `node_modules` 的 package entry（支持包管理器符号链接），不查 cwd、父项目、PATH 或全局 npm。版本不符、缺少固定内部模块或缺少 binary 都明确失败；不会自动安装、下载、调用模型或切换全局版本。`@openclaw/fs-safe/file-lock` 从选定 acpx package 解析，兼容 npm hoist，不假设嵌套路径。

| 环境变量 | 含义 |
| --- | --- |
| `DSH_INSTALL_DIR` | DSH 提供的运行中 CLI package 绝对目录；三个 Host bundle 的 `runtimeDir` 通过 `!!js process.env.DSH_INSTALL_DIR` 读取，不拼接个人安装目录。 |
| `DSH_NODE_EXECUTABLE` | DSH 提供的运行时可执行文件。Desktop 可为 Electron；worker 显式设置 `ELECTRON_RUN_AS_NODE=1`。非 DSH 启动入口应明确提供合适 Node 运行时，不能依赖固定系统目录。 |
| `DSH_ACPX_PACKAGE_DIR` | 可选：指定完整 `acpx@0.23.0` package 绝对目录（含 manifest、dist 与可解析依赖）；设置但无效时立即失败，不回退。 |
| `DSH_CODEX_ACP_PACKAGE_DIR` | 可选：指定 `@agentclientprotocol/codex-acp@2.13.0` package 绝对目录。 |
| `CODEX_PATH` | 可选：指定 Codex 原生 executable 的绝对文件路径；保留明确选择。未设置时从 codex-acp 的 `@openai/codex` 依赖解析平台包，支持 Linux/macOS/Windows x64/arm64；没有受支持 binary 时明确报错。 |
| `AGY_EXECUTABLE` | 使用 `external-agent-routing` 时必填：本机 Antigravity `agy` executable 的绝对路径。配置不扫描用户目录、不猜 PATH。 |

一次性路由 bundle 的 Codex `args: []` 表示使用仓库内 [codex-launch.mjs](<../../integrations/acpx/codex-launch.mjs>)；实际传参是独立 argv，不是 shell 字符串。其两个 backend 默认 `permission: reject`，不默认授予 Antigravity unrestricted approval。配置可明确覆盖 command/args，但必须是绝对命令路径和字符串参数数组。缺少 `AGY_EXECUTABLE` 会阻止该双 backend bundle 激活，先设置环境变量再安装/启用。持久 runner 仍要求 acpx 的共享 launcher 显式配置；本改动不会替用户写全局 acpx 配置或迁移已有 session 身份。

## 隔离验证

回归命令（工作区根运行）：

```powershell
node --test plugins/persistent-agents/collaboration-worker.test.mjs plugins/persistent-agents/shared-send.test.mjs plugins/persistent-agents/runner.test.mjs plugins/persistent-agents/trace-store.test.mjs integrations/acpx/codex-launch.test.mjs integrations/collab-core/service.test.mjs
```

截至 worker 接入回归：78 tests／78 pass；新增测试后以实际运行结果为准。worker 测试使用临时根和 injected executor/lock，runner 测试注入 runtime/store/process，不调用真实模型、不写真实 HOME trace。核心测试含合成子进程与临时 journal。以上不能替代 Codex/Antigravity 三轮恢复、宿主侧栏显示或端到端延迟验收。
