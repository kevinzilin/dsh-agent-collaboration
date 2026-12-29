# 原生 ACP 同 Host 权限控制扩展

这是**私有控制扩展，不是 ACP 标准权限接口，也不是要安装到 Desktop 的插件**。原生 ACP 的 stdin/stdout 不变；控制请求通过同一子进程继承的私有 fd 3 传输。不打开网络端口，不传 bearer，不直接编辑会话日志，不调用模型。

## 启动与使用

可信启动器仅对此次 ACP 启动增加 `--patch <本目录 cordis.patch.yml 的绝对路径>`，并配置：

- `DSH_ACP_CONTROL_FD=3`
- `DSH_ACP_ALLOWED_PERMISSION_MODES=["read-only","workspace-write"]`：必填 JSON 允许列表，不默认授予完全访问。
- 仅从 Codex 发起的独立子进程设置 `DSH_ACP_TOOL_GUARD=codex`。每次 `bind`（含 resume 后的新 Agent）在该 Agent 作用域限制委派入口，并用同步 `tools.guard` 拒绝不在常用文件、搜索、shell、Web、技能和作业查询等白名单内的工具，含动态 MCP、子代理、工作流、定时委派和显式沙箱提权。仅该模式的成功响应附带 `toolGuard: 'codex'`；缺少回执时父端拒绝继续。此为工具层保护，不隔离 shell 内任意命令、网络或受信任插件本身。
- 工具可省略 `sandbox_permissions`。显式值必须在启动授权内，且与会话当前预设、计入父调用限制后的原生有效模式一致。文件访问仍由 DSH 原生沙箱裁决。
- Windows 的 `spawn` 必须使用 `stdio[3]='overlapped'`；其他系统使用 `'pipe'`。实测 Windows 普通 pipe 的同句柄双向读写会阻塞响应，不能只凭握手最终退出时收到数据判断成功。

仅接受 `profileContext.name === 'acp'`。启动补丁让原生 ACP 等待控制服务准备完成。不要把此补丁安装到 Desktop；它不写 Desktop 的配置。正常 DSH CLI 启动本身仍可能物化/重写其 ACP profile，所以测试必须用独立临时 home。

父启动器是 ACP 连接的唯一所有者。按 session 串行化 new/resume/close/prompt 和权限控制；上一条 prompt 的**完整响应已收到**后才能 configure。服务端 `idle` 无法观察原生 ACP 私有的 prompt admission/output drain 阶段，不能替代父端互斥。

## 私有协议

UTF-8 NDJSON，每帧最多 16 KiB，最多排队 64 帧，没有 ready 消息：

```json
{"jsonrpc":"2.0","id":1,"method":"bind","params":{"sessionId":"native-ACP-id","cwd":"C:\\project"}}
{"jsonrpc":"2.0","id":2,"method":"get","params":{"sessionId":"native-ACP-id","cwd":"C:\\project"}}
{"jsonrpc":"2.0","id":3,"method":"configure","params":{"sessionId":"native-ACP-id","cwd":"C:\\project","permissionMode":"read-only"}}
```

成功响应：

```text
{jsonrpc:'2.0',id,result:{sessionId,cwd,permissionMode,sandboxMode,approvalPolicy}}
```

这些字段从原生会话及策略服务回读，不是请求回显。`cwd` 保留原生记录的拼写，匹配使用物理目录。`get` 不证明会话空闲。绑定时可如实返回不在当前授权列表的既有权限；父端必须配置并核实本任务授权后才能 prompt。

只允许父端绑定其原生 `session/new`/`session/resume` 返回的 ID。私有管道是信任边界；原生 ACP 没有公开自己的 ownership registry，因此插件不能仅凭任意 UUID 独立证明该 root 是 ACP 所有。不得把 bind 暴露给模型工具。显式重新 bind 支持 close/resume 后 Agent 对象替换，但不能改变会话工作区。

错误：`{jsonrpc:'2.0',id,error:{code,message}}`。

| 错误码后缀（统一前缀 `DSH_ACP_CONTROL_`） | 意义 |
|---|---|
| `INVALID` | 请求错误或必需原生能力缺失 |
| `MISMATCH` | 未绑定、对象替换、目录无法核实或不符 |
| `DENIED` | 不在启动授权列表，或原生同名预设含义已改变 |
| `BUSY` | 正在运行、排队输入、维护占用、驻留/未知/外部子代理、后台任务尚未释放 |
| `UNKNOWN` | 原生状态不可确认、连接已关闭，或修改/持久化/回读结果不确定 |

断线和超时也属于未知结果，**禁止自动重做权限修改**。原生 setter 会追加多条事件，不提供事务回滚；修改开始后的失败一律 UNKNOWN，不伪装成“未改”。成功前执行原生 `sessions.flush` 并再次回读。

## 实际权限落点

每次检查原生目录和预设映射，不能仅信任名字：

| 原生预设 | sandbox | approval |
|---|---|---|
| `read-only` | `read-only` | `ask` |
| `workspace-write` | `workspace-write` | `ask` |
| `danger-full-access` | `danger-full-access` | `never` |

完全访问仅在可信启动器明确加入允许列表时可设。`ask` 不代表批准任何操作；ACP 的单次审批仍是独立通道，不可擅自批准扩大权限的重试。

修改在 `agent.runMaintenance` 独占真空闲阶段执行，检查 exact Agent/Session、两条 inbox、原生 header/执行策略工作区、子代理和 jobs，再调用 `permissionPresets.set(session,preset)`，flush 后回读 `permissionPresets.current`、`sandboxPolicy.resolve`、`approval.overrideOf`。有历史的 idle 会话可以改。保守拒绝仍驻留的子代理，因为其权限独立固定；failed jobs 也拒绝，因为终态记录不必然证明资源释放。

## 硬边界

- 约束未来原生 sandbox-enforced 操作，不撤销已经启动的进程，不覆盖第三方 MCP、任意插件代码或外部 Agent。
- Windows 原生进程执行报告 **partial** 隔离；硬链接和读取能力有已知限制。文件工具是可信应用内路径检查，不是内核安全边界。没有网络或凭据读取隔离承诺。
- workspace-write 可能还包括临时目录与部署增加的可写根；响应 cwd 不代表只有这一个可写路径。
- 插件核实的是同 Host 的原生策略，不是任意自定义 composition 的执行主机证明。更换 shell/fs/sandbox provider 的配置属于可信部署，不能仅凭同名目录断言仍是本机受限执行器。
- 原生 rc.5 ACP 仅支持 model/reasoning_effort 配置，不支持 permissions/sandbox/mode。resume 必须匹配原 workspace，不能换 cwd。
- 共享 `DSH_HOME` 可复用原生凭据，不复制 key；但 ACP 的实际模型目录必须已配置对应 provider。`DSH_AGENTS_HOME` 可独立设置，却不会隐藏 DSH-home 下的全局指令文件。

## 验证

个人实机记录不随源码发布；请用下面的脚本在自己的部署上复核。

- `node --test plugins/native-acp-control/runtime.test.mjs`：隔离 fixture 测试，包括越权、busy、子/后台任务、对象替换、持久化未知和回读。
- `node plugins/native-acp-control/installed-smoke.mjs <Electron exe> <已安装 CLI 目录>`：显式 opt-in。独立临时 DSH_HOME/DSH_AGENTS_HOME/HOME/USERPROFILE/APPDATA，不读取真实凭据，不发送 session/prompt。
- `node plugins/native-acp-control/installed-tools-smoke.mjs` 在临时目录加载安装版 DSH 原生工具和文件沙箱，验证同一会话只读 → 开发 → 只读的实际读写、同级声明、越界和提权拒绝。无需模型或桌面进程。
- 追加 `--codex` 时还检查原生 guard 的首次绑定和重启恢复回执，不会运行模型或命令工具。
- 真实 0.3.0-rc.1 + Electron 44.7.0 控制面 smoke 已验证同 ID 下 read-only → workspace-write → read-only、未授权完全访问被拒、close/进程重启/resume 恢复原权限、已有历史再配置。此项不等于文件/进程执行攻击面测试，也不等于生产 profile 已挂载。

## 安装版源码依据

源码位于安装包 `resources/app.asar/dsh/node_modules/@deepseek-ai/`：

- `dsh-acp/src/index.ts:199–290,333–345,378–392,509–528`：原生会话/工作区/接口注册。
- `dsh-acp/src/model-control.ts:60–89`：只接受 model/reasoning_effort。
- `dsh-agent/src/index.ts:575–589`：Agent/Session 共享 ID。
- `dsh-agent/src/runtime-types.ts:75–79,223–232`：inbox 与独占 idle maintenance。
- `dsh-permission-presets/src/index.ts:398–456`：原生事件写入与新会话固定权限。
- `dsh-sandbox-policy/src/index.ts:196–238`：操作级策略、原 workspace 与已有进程边界。
- `dsh-user-approval/src/index.ts:270–280`：approval 原生回读。
- `dsh-subagent/src/list-children.ts:119–123`：activity 标记仅表示 live session。
- `dsh-app-boot/src/index.ts:548–571`：本次启动 overlay 的路径解析。
