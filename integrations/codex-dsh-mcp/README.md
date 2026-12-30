# 从本机 Codex 调用 DSH 或 Antigravity

在 Codex 中说“让 DSH 只读审查当前项目”“让刚才的 DSH 继续检查”或“换成已授权的 Qwen 模型复核”。普通任务不需要桌面配对。指定真实 DSH 桌面会话时才用独立授权。

只需 Codex 与 Antigravity 互调时，直接按[双端独立运行](../../docs/standalone.md)配置 `--standalone`，无需 DSH 安装、策略或桌面账号。

## 三端安装与检查

1. 保留整个项目目录，使用 Node.js 24 与已安装的 DSH。按 [ACP 设置](../dsh-acp/SETUP.md) 确认本机 v2 `installed` 策略、目录授权、模型与权限。必须已经允许 `read-only`；Codex 不能修改策略、启动参数或供应商路由。Windows 默认发现标准桌面安装；自定义安装应成对指定 `DSH_NODE_EXECUTABLE`、`DSH_INSTALL_DIR`。
2. 在 [Codex MCP 配置](https://learn.chatgpt.com/docs/extend/mcp) 中注册唯一的 `dsh`。将示例路径换成自己的绝对路径，若已有同名服务先解决冲突，不覆盖。不要将整个 Antigravity 服务注册给 Codex。受托 Codex 的防环配置使用这个固定名字。

```toml
[mcp_servers.dsh]
command = 'C:\Program Files\nodejs\node.exe'
args = ['D:\path\to\repository\integrations\codex-dsh-mcp\server.mjs']
cwd = 'D:\path\to\repository\integrations\codex-dsh-mcp'
enabled = true
startup_timeout_sec = 15
tool_timeout_sec = 90
default_tools_approval_mode = "writes"
env_vars = ["SUB_API_KEY", "STRATA_LOCAL_API_KEY"]
enabled_tools = [
  "collab_access", "collab_inspect", "collab_check_workspace",
  "collab_open_monitor", "collab_app_snapshot", "collab_app_events",
  "delegate_to_dsh", "dsh_session", "delegate_to_antigravity", "antigravity_session",
  "collab_status", "collab_events", "collab_wait", "collab_notify", "collab_result", "collab_cancel",
  "dsh_desktop_send", "dsh_desktop_status", "dsh_desktop_events", "dsh_desktop_result",
  "dsh_desktop_create_session", "dsh_desktop_creation_status", "dsh_desktop_list_created", "dsh_desktop_get_model", "dsh_desktop_set_model"
]
```

3. 仅转发使用中的供应商变量名。`env_vars` 不会创建变量，也不会复制桌面端的密钥。使用供操作者自行管理的启动环境提供真实值；不要在仓库、聊天、命令行或 TOML 写明文。完全退出并从该环境重新启动 Codex。工作区 `cwd` 必须每次显式传入，不采用 MCP 启动目录。
4. 将 [SKILL.md](SKILL.md) 安装到 `~/.codex/skills/dsh-collaboration/SKILL.md`，不要覆盖已有的自定义技能。先用 `codex mcp get dsh` 核对注册，再从 Codex 让 DSH “只查询当前项目的模型和权限，不发任务”。`dsh_session config` 可创建或恢复原生会话，但不发模型请求。`DSH_ACP_CONFIG_UNAVAILABLE` 时先核对默认模型及强度是否在 ACP 目录，检查 Codex 启动环境的供应商变量，修复后检查原会话并按需 `configure`；不要新开会话绕过。可见目录不验证真实额度。

## 只读协作监控

从会话打开时默认跟随当前线程最近一次受理的 ACP 派发目录。按宿主传入的 `threadId` 匹配，缺失时读取本轮元数据的 `thread_id`。全局入口可能使用独立线程，无法匹配派发时沿用宿主工作区或手选项目。显式传入 `cwd` 或 `jobId` 可直接定位。

更新后重连 `dsh` MCP 或重新打开 Codex，使客户端重新发现工具。支持原生应用入口的 Codex 可在全局应用列表和会话工具中找到 **协作监控**。如果希望常驻，首次打开后使用 Codex 的「固定到侧边栏」。固定状态由客户端保存。也可以直接说“打开协作监控”。

常规和独立模式的 `collab_open_monitor` 都声明全局和会话入口，共用 `ui://collab/monitor.html`。页面由现有 MCP 连接提供，不需要单独启动 HTTP 服务。使用 `enabled_tools` 时保留上面三个监控工具。面板通过仅 App 可见的 `collab_app_snapshot`、`collab_app_events` 读取可见任务和公开事件。入口显示、固定和页面展开取决于宿主。验收时应从客户端打开并切换任务，不能只看工具列表。

也可以说“打开刚才那项任务的监控”。`collab_open_monitor` 和 `collab_app_snapshot` 可带 `jobId`，单独复核并返回该任务，不受最近 100 项的限制。未指定时继续返回常规目录。每次定向读取和事件读取都会核对调用方、任务来源和当前项目权限。已撤权或不可见时返回 `JOB_NOT_FOUND`，读取暂时失败时返回 `MONITOR_UNAVAILABLE`。

常规模式只列出本端 Codex 发往原生 DSH 和 Antigravity 的 ACP 任务，独立模式仅含发往 Antigravity 的任务。每次读取都会核对来源、目标、会话命名空间和当前项目可访问性。原生 DSH 需要通过当前策略，Antigravity 的项目目录必须仍然存在。桌面配对任务继续使用原配对的专用查询工具。监控不会重发任务、探测工作区、创建会话或修复日志。资源及只读协议可用 `node --test integrations/codex-dsh-mcp/server.test.mjs` 离线验证，真实宿主显示需另行验收。

## 使用和边界

按[三端持久委派约定](../../README.md#三端持久委派约定)发送。例如，已确认项目可读时，可用以下参数调用 `delegate_to_antigravity`，其中 `requestId` 仅用于本例。

```json
{"cwd":"D:/work/demo","session":"label-check","requestId":"label-check-1","access":"read","prompt":"读取 LABEL。\nfile_path=\"D:/work/demo/fixtures/带 空格.py\"\n返回实际值或读取失败原因。"}
```

- 旧 `enabled_tools` 白名单需显式加入两个只读查询和 `collab_check_workspace`，重连后才可见。主动检查不等于只读查询；原生 DSH 写沙箱首次初始化有持久权限副作用，见[健康检查](../../docs/workspace-health.md)。普通委派仍核验授权，不自动运行命令探针。参见[权限与迁移](../../docs/project-access.md)。原生写入需要本方向 `develop` 授权，模型授权不能代替项目授权。纯审查优先内建读、搜、列目录，拒绝时给出已核实内容和缺口，不尝试绕行。

- 让 Codex “用 Antigravity 的 Gemini Neon、medium 强度审查当前项目”，再说“在刚才的会话切到 Gemini Carbon，强度改为 high，继续复核”。`antigravity_session catalog` 在临时会话查询原生 ID；指定 `model` 后读取该模型的强度。`delegate_to_antigravity` 首轮及空闲续聊可传 `model`、`reasoning_effort`，只切换用 `antigravity_session configure`。`history / status / close` 分别查询项目历史、检查已存会话、永久停用。原生进程可能需约 30 秒释放占用；空线程无法保证原 ID 恢复时拒绝替换。
- Antigravity 不依赖 DSH 的 ACP 策略。使用内置纯 Node.js 原生 ACP 持久层与全局绝对路径 `agy acp` 启动项及已登录的 Antigravity。拒绝项目启动覆盖和自定义认证/审批策略，不注入外部 MCP，不转发 DSH 密钥；专用环境标记会使继承它的两个协作 MCP 拒绝回调。不假定第三方启动器一定继承标记。直接审批参数支持 `approve-reads` 和 `deny-all`。有项目授权时可传 `access:"develop"` 请求文件类审批，不提供操作系统沙箱。
- 以 DSH 为目标，首轮或续聊在 `delegate_to_dsh` 传 `model`、`reasoningEffort`，单独切换用 `dsh_session configure`。从 `config` 的 `allowedSelections` 取原值，切换到提供强度的新模型需同时给出强度；仅改当前强度可省略模型。两个目标均不自动回退，后续沿用各自已确认的选择。
- `delegate_to_dsh` 返回任务回执。每轮新 `requestId`，同一请求只对完全相同输入返回原回执。`dsh_session` 支持 `status / history / ensure / config / configure / close`，`history` 返回当前项目最近 50 个可见任务，可按会话过滤。普通续聊使用原标签；`close` 永久停用该标签。原生以规范化 cwd、`codex` 命名空间和 `cdx-` 内部标签隔离；对外用不含内部前缀的标签。
- `collab_status / events / wait / notify / result / cancel` 只接受来源、目标、通道与当前目录策略均匹配的任务。`collab_notify` 默认 `timeoutMs = 0`（跟随任务生命周期直到终态或连接关闭）且默认 `stallMs = 180000`（连续 3 分钟无新增公开事件时发送 1 条固定脱敏提醒唤醒主控核查，绝不取消任务、不刷屏，有新进展自动重置）。取消须使用最新版本；观察超时不取消。MCP 关闭不保证后台继续，结果不明确先查原任务，不能当作完成。Codex 发出的任务在 Codex 的协作监控查看。旧版 Antigravity MCP 须重连以加载新的可见性规则。
- 新会话只读；切换模型、强度、权限需要空闲且受原授权限制。不指定权限时延续已有模式，审查请显式选 `read-only`。原生工具守卫限制委派和显式提权；受托 Codex 默认禁用反向 `dsh`。这些工具限制不是任意 shell、同一操作系统账户或第三方程序的隔离边界。MCP 不是 Codex 沙箱权限的自动镜像。
- 显式桌面调用：DSH 右侧“桌面配对”选 **Codex**，授权当前会话或创建会话，提交前核对权限和有效期。只提供非秘密配对 ID。创建模式需要等 `ready` 后使用返回的子会话句柄。凭据不扫描、不复用 Antigravity 配对。授权到期、撤销或 Host 重启后不自动续期。详见[桌面桥接](../../plugins/desktop-collaboration-bridge/README.md)。

## 验证和移除

- `node integrations/codex-dsh-mcp/offline-smoke.mjs` 用临时 HOME、内置原生 ACP 持久层和模拟 ACP 后端验证首轮、切换、续聊，不调用在线模型。
- 仓库根目录运行 `node scripts/test.mjs`。可选 `node integrations/codex-dsh-mcp/installed-smoke.mjs <Codex可执行文件绝对路径>`（临时 Codex Home、无模型生成）和 `node plugins/native-acp-control/installed-smoke.mjs <DSH可执行文件> <DSH安装目录> --codex`（临时 DSH Home、无模型生成）。
- 卸载前先检查在途任务并撤销不再使用的桌面授权，再 `codex mcp remove dsh`，移除本技能并重启 Codex。不要删除共享历史或清理会话锁。
