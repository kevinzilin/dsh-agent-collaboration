# Codex 与 Antigravity 双端独立运行

两端通过各自的 stdio MCP 调用本仓库锁定的 ACPX。无需安装 DeepSeek Harness、配置 DSH 供应商、注册桌面配对或准备 `~/.dsh`。保留完整仓库，包括 `plugins/persistent-agents` 中的共享 Node.js 执行器。

## 接入

使用 Node.js 22 以上版本、已登录的 Codex 与已登录且支持 `agy acp` 的 Antigravity。按[运行时路径](../plugins/persistent-agents/USAGE.md#发布副本的依赖与运行时路径)选择 Codex CLI。从源码安装时在仓库根目录执行 `npm ci --ignore-scripts`。精简 ZIP 已带依赖，完整解压后直接在解包根目录继续。在 Windows PowerShell 中执行以下命令可打印与本机路径匹配的三段配置。脚本只读取安装路径，不修改配置，不启动 Agent。

```powershell
node scripts/standalone-config.mjs (Get-Command agy -CommandType Application | Select-Object -First 1 -ExpandProperty Source)
```

其他平台可直接传入 `agy` 的绝对路径。按输出分别合并到用户级 ACPX、Codex 和 Antigravity 配置中，保留无关条目。

1. `~/.acpx/config.json` 的 `agents` 配置两个启动命令。Codex 使用与 MCP 相同的 Node.js 和仓库内 `integrations/acpx/codex-launch.mjs`。Antigravity 使用绝对路径的 `agy acp`。保留已有会话使用的受信任启动命令，包括已有的 `.local-runtime/codex-launch.mjs`。该入口应仅转交仓库启动器，避免覆盖宿主的 CLI 选择。更换命令或项目路径会改变 ACPX 会话身份。
2. Codex 注册 `codex-antigravity`，启动 `node /仓库绝对路径/integrations/codex-dsh-mcp/server.mjs --standalone`，委派用 `delegate_to_antigravity`。受托 Codex 禁用这个固定名称和原有的 `dsh`，防止反向委派。
3. Antigravity 注册 `antigravity-codex`，启动 `node /仓库绝对路径/integrations/antigravity-codex-mcp/server.mjs --standalone`，委派用 `delegate_to_codex`。受托 Antigravity 的子进程携带禁止回调协作 MCP 的标记。
4. 每个发起端只注册一个对应的协作服务。若已启用三端模式，直接使用现有入口也支持双端互调。需要只显示对端工具时，等现有协作结束后再切换启动参数，避免重复注册或中断在途工作。保留启动器、用户目录、任务目录和会话标签可继续查询对应的历史。独立模式只展示本端发往对端的任务。

## 权限和验收

默认按只读审批。独立模式不读取 DSH 的默认开发策略，也不继承原来存放于 DSH 目录的双端授权。需要编辑时由操作者为所需方向单独发放限时授权，发起方再显式请求 `access:"develop"`。例如以下命令涵盖两个方向，按需选用。

```powershell
node scripts/project-access.mjs list --standalone
node scripts/project-access.mjs grant --standalone --cwd 'D:\code\example' --from codex --to antigravity --scope develop --ttl-minutes 60
node scripts/project-access.mjs grant --standalone --cwd 'D:\code\example' --from antigravity --to codex --scope develop --ttl-minutes 60
```

三端模式保留已有策略和授权，使用不带 `--standalone` 的管理命令。独立模式的查询、授权及撤销都要在子命令后加 `--standalone`。

ACP 文件类审批不放开命令审批，也不提供目录隔离。Codex 另在每轮发送前确认原生沙箱，审查可在只读模式下使用本地读取命令。Antigravity 只读审查使用内建读工具。首次发送及续聊都使用相同规则。详见[权限和撤销](project-access.md)。

- `npm run test:standalone` 使用临时用户目录、真实 ACPX 和模拟 ACP 后端验证两个方向的首轮与续聊。覆盖默认派发、同时指定模型和强度、仅指定强度、开发与只读往返、同一会话续聊及撤销授权。无需真实账号和网络。
- 实际接入后用 `collab_access` 查看权限，用 `collab_check_workspace` 检查启动条件。参数为项目绝对路径 `cwd` 和对端 `backend`。返回 `unchecked` 表示尚无真实命令执行证据。通过 `collab_wait` 和 `collab_result` 查看同一任务，不重发结果未知的请求。
- 若收到 `CONFIGURATION_MISMATCH` 或 `EXTERNAL_LAUNCH_UNAVAILABLE`，先核对全局启动项、Node 路径、项目配置覆盖和固定依赖版本。不要改用另一执行器绕过拒绝。
