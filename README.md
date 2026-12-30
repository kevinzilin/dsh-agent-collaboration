# DSH Agent Collaboration

面向 **DeepSeek Harness (DSH) / Codex / Antigravity** 的本地持久协作集成，包含共享任务存储、三端公开活动监控，以及可选的原生 DSH ACP 和桌面授权桥接。

> 实验性源码发布，主要验证环境为 Windows（DSH 原生 ACP + 纯 Node.js 原生 ACP 持久层 + `@agentclientprotocol/codex-acp`）。不是 DSH 官方发行版，不包含 DSH 本体、第三方二进制、账号配置或凭据。请保留整个仓库布局；各插件存在跨目录引用，不可仅复制单个插件。插件不设置 `engines.dsh` 硬门禁，优先兼容不同 DSH 版本；版本差异导致的真实问题会以明确错误或诊断字段暴露，便于按版本修复。

## 双端独立运行

Codex 和 Antigravity 可以直接互调，不需要安装或启动 DSH。两个 MCP 都支持 `--standalone`，只公开对端委派、查询和任务工具。见[独立运行配置与验收](docs/standalone.md)。`npm run test:standalone` 使用内置原生 ACP 持久层和模拟后端验证双向多轮协作。

## 能做什么

- 自然语言委派 Codex / Antigravity，相关后续工作继续原持久会话。
- [Codex → DSH / Antigravity](<integrations/codex-dsh-mcp/README.md>)：同一 stdio MCP，独立的持久会话和项目历史，可选的 Codex 专属 DSH 桌面配对。
- 三端之间六个方向的持久委派均可在首轮指定模型和推理强度，或在原会话空闲时切换。取值以目标端的实际目录和授权为准；不自动换模型或重发。
- [项目权限、审查查询与迁移](docs/project-access.md)：`collab_access` 查当前方向能力，`collab_inspect` 查获批项目元数据。新版 MCP 新建原生 DSH 会话优先只读，工作区写入和 DSH 出站完整审批都需要独立的本机限时授权。
- [工作区健康与复验](docs/workspace-health.md)：Windows 安装版原生 DSH 写委派核验实际权限，受限 PowerShell 按需单独诊断；Codex、Antigravity 检查启动前提，不用它代替执行验证。可用 `collab_check_workspace` 主动检查。
- 异步任务返回 durable job ID；等待超时不等于任务取消。
- 三端事件驱动自动唤醒与静默心跳提醒：
  - **Codex**：派发后调用 `collab_notify`（`all`/`any`）通过 `codex queue --thread` 自动唤醒当前会话；默认 `timeoutMs = 0` 跟随任务直到终态或连接关闭，默认 `stallMs = 180000`（3 分钟无新增公开事件时发送 1 条固定脱敏提醒唤醒主控核查，绝不自动取消任务、不刷屏，新进展自动重置）。
  - **Antigravity**：派发后可后台运行共享只读等待器 `node integrations/collab-core/wait-jobs.mjs --mode all|any --job <jobId>`（可选 `--stall-ms`），退出即唤醒。
  - **DSH**：单任务支持原生结果回传，多任务支持 `external_subagent_batch`（`all`/`any`）并发汇聚唤醒。
- DSH 侧栏与 Antigravity MCP 面板查看同一份已授权公开活动。
- 原生 DSH ACP：显式项目目录、空闲时选择模型/强度/原生权限，重启后恢复原会话。
- 可选桌面桥接：仅访问人工配对或创建授权的 DSH 桌面会话。
- busy / unknown / 部分配置失败时阻止静默重试、替代会话和自动降级。

## 会话选择、请求保护与隐私

- 新 Codex 会话可以在首次委派时指定模型和推理强度，无需更改桌面默认模型。配置、核验和首条消息共用连接，重连后检查原生会话身份与选择。详见[持久会话用法](<plugins/persistent-agents/USAGE.md>)。
- 配置只占用对应通道。队列断链且结果不明确时禁止自动重发；明确授权的 DSH `approve-all` 也经过请求去重，协作日志只保存必要元数据。
- 历史预览只取结构化的公开文字，流式输出跨分片过滤常见凭据格式。过滤不能识别所有秘密，不会改写旧记录。
- 内置纯 Node.js 原生 ACP 客户端与独立持久会话存储（`~/.dsh-collab/acp-v1/`），不再依赖第三方 `acpx` 或运行时热补丁。升级时请在任务结束后一起更新共享同一存储的各端，再重启或重连对应服务，避免混用旧的准入规则。

## 监控与采集

- [共享监控界面](integrations/collab-monitor-ui/README.md) 提供并排监控、任务总览和专注阅读。对话中发起方在右、回复方在左，支持 Markdown 表格、代码块、原文、执行和结果。每端只显示其获准读取的任务。
- [三端监控验收](integrations/collab-monitor-ui/UX-ACCEPTANCE.md) 说明如何用一条命令跑离线回归、检查浏览器交互并导出截图。
- Antigravity 辅助面板、Codex 全局应用和会话入口使用 `collab_open_monitor`。支持这些入口的 Codex 可将「协作监控」固定到侧边栏，无需另起网页服务。使用 Codex 工具白名单时需同时放行该入口、`collab_app_snapshot` 和 `collab_app_events`。详见 [Codex 接入](integrations/codex-dsh-mcp/README.md)。
- DSH 对话与执行活动分别分页并保留阅读位置；对话读取跳过工具事件，已完成的原生任务可直接查看独立保存的最终回复。
- DSH 监控仅列出 DSH 发往 Codex 和 Antigravity 的 ACP 任务。独立只读进程在分页前按发起方筛选，按 ID 读取时也检查同一范围。更新读取逻辑后需重载「Agent 协作」的监控组件。
- 公开事件按有界批次持久化，减少逐事件重读日志和磁盘同步；回调停滞、正常积压收尾和取消宽限分别处理。
- 三端展示实际缺口原因、记录的丢弃数量及独立最终回复的保存/截断证据。旧历史缺口不会被清除或伪造补回。
- 新的持久任务在确认正常结束但没有公开回复时记录失败，按证据区分审批被拒、审批取消、工具失败和空答。中间工具失败、最终仍提供报告时保留成功状态。

**加载边界：**DSH 后续协作执行进程会读取新版代码；监控更新后刷新页面。Antigravity 和 Codex 常驻 MCP 需在当前工作安全结束后重连，单独重开面板不代表执行器已更新。不要将 unknown 当作空闲，不要为了升级重发任务或创建替代会话。

批处理仍有条数、字节和时间上限，并非无限速率下的无损保证。底层流式事件不提供端到端背压；文件锁采用协作式竞争窗口，不保证跨进程 FIFO。详见[存储与事件契约](<integrations/collab-core/API.md>)。

## 安装依赖与测试

需要 Node.js 22+ 及所用 Agent 的登录环境。仅涉及 DSH 的方向需要 DSH。

**已有 Windows x64 精简 ZIP 时**，完整解压到独立目录，保留目录结构和随附的 `node_modules`。跳过下方源码安装与构建步骤，直接按所用宿主的说明接入。

**从源码安装**需要 Git。在新目录执行以下命令。

```sh
git clone https://github.com/kevinzilin/dsh-agent-collaboration.git
cd dsh-agent-collaboration
npm ci --ignore-scripts
npm test
```

默认测试使用本地 fixture，不向真实模型发送请求。真实安装控制面 smoke 是手动 opt-in，见各组件说明；真实模型调用、跨平台沙箱或浏览器界面不由 fixture 通过结果担保。

外部 Codex ACP 适配器依赖 `@agentclientprotocol/codex-acp`（`^2.13.0`，按主版本兼容），已移除 `acpx` 依赖。运行时路径说明见[持久 Agent 使用说明](<plugins/persistent-agents/USAGE.md>)。

### Windows x64 精简部署

开发和完整部署沿用上面的 `npm ci --ignore-scripts`。需要较小的分发副本时，在干净的 Git 工作树根目录完成同样的安装，再运行：

```sh
node scripts/build-slim.mjs ../dsh-collab-release
```

指定仓库外尚不存在的目录，父目录需已存在。脚本复制 Git 跟踪的文件和本平台依赖，保留根锁文件，省去 Codex 包装器声明的本平台可选二进制和 npm 隐藏索引。原安装树不变，首次下载和安装体积不变。

精简副本使用[正常安装的 Codex 或显式指定的可执行文件](<plugins/persistent-agents/USAGE.md#发布副本的依赖与运行时路径>)。不要在副本里运行安装命令，也不要直接调用项目内的 `node_modules/.bin/codex`。需要该命令或依赖布局不匹配时，请用完整部署。

## 接入 Antigravity

在 Antigravity 的 MCP 配置中添加一个 stdio 服务，绝对路径由你自己的安装位置替换：

```json
{
  "mcpServers": {
    "antigravity-codex": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/dsh-agent-collaboration/integrations/antigravity-codex-mcp/server.mjs"]
    }
  }
}
```

Windows 使用 `node.exe` 的实际路径，并按 JSON 规则转义反斜杠。不要在配置中粘贴密钥。配置完成、当前任务结束后重连 MCP。

- Codex/Antigravity 的原生认证与启动路由需在本机正确配置；本项目不自动登录。
- 原生 DSH 需额外批准本地策略，未配置时拒绝执行而非退回桌面。详见[ACP 启用指南](<integrations/dsh-acp/SETUP.md>)。
- 桌面桥接需人工配对；普通 DSH ACP 委派不需要配对。

日常可说：“使用 Codex 审查当前项目”“使用 DSH 修改登录功能”“继续刚才的会话，把模型改为……”。Agent 管理内部标识；每次必须提供实际项目绝对目录。

## 三端持久委派约定

用户说明目标、工作范围和验收要求。发起端负责组装请求，续聊时沿用同一目标、项目绝对路径 `cwd` 和公开标签 `session`。内部前缀和原生会话 ID 由适配器管理。

| 发起端 | 持久发送工具 | 每个新逻辑轮的 `requestId` |
| --- | --- | --- |
| DSH | `external_subagent_send` 用 `backend` 选 `codex` 或 `antigravity`，另传简短的 `description` | 宿主生成，不传给工具 |
| Codex | `delegate_to_dsh`、`delegate_to_antigravity` | 发起端生成并传入 |
| Antigravity | `delegate_to_codex`、`delegate_to_dsh` | 发起端生成并传入，前者省略时由适配器生成 |

同一逻辑请求保持原 ID 和输入。遇到超时、断连或结果未知，按原任务回执查证，不换 ID 重发。

- 先用 `collab_access` 核对方向和项目。每轮明确传 `access`，读取用 `read`，审查用 `review`，获准修改才用 `develop`，写后复核切回只读。不要与 `permissionMode` 或 `permissions` 混用。DSH 和 Codex 确认原生 `read-only` 或 `workspace-write`，Codex 另有 ACP 审批。Antigravity 使用 ACP 读或文件类审批，不提供路径级沙箱。详见[权限说明](docs/project-access.md)。
- 有选模要求时按目标端目录传 `model` 和支持的强度。目标为 DSH 用 `reasoningEffort`，目标为 Codex 或 Antigravity 用 `reasoning_effort`。省略时沿用会话选择，新会话使用目标端配置的默认值。监控中未请求的值留空，实际选择看 `reported`。
- 发起端根据实际 `cwd` 将任务中的相对路径解析为已授权工作区内的绝对路径。在 `prompt` 里写清目标和验收要求，每个 `file_path` 单独一行，路径加双引号，行尾不加标点。目标端调用文件工具时使用完整路径，不截成相对路径。`file_path` 只是正文，不增加工具字段或权限。

例如 Windows 项目 `cwd` 为 `D:/work/demo` 时，发送以下正文。

```text
只读，读取以下文件中的 LABEL。
file_path="D:/work/demo/fixtures/带 空格.py"
返回 LABEL 的实际值。读取失败时报告原因，不修改文件。
```

若 POSIX 项目的 `cwd` 为 `/work/demo`，将路径行替换为

```text
file_path="/work/demo/fixtures/带 空格.py"
```

协议能传递原文，模型仍可能用错路径。验收时核对实际工具参数、文件结果和任务终态，不能只看 `completed`。

## 启动环境约定

Windows 启动时，各入口只从原有可信来源选取允许的变量，再按消费者读取的键名传递。例如 `Path` 统一为 `PATH`，`SYSTEMROOT` 统一为 `SystemRoot`，值保持原样。Node.js 主线程可以忽略大小写读取环境变量，Worker 需要精确拼写。缺少系统根时不推测安装位置。显式部署配置按原有权限覆盖继承值，凭证、审批和保护标志仍由各自入口管理。其他平台保留原键名。

## 接入 DSH

在 DSH 插件管理器中以本地目录链接安装 [Agent 协作](plugins/agent-collaboration/README.md)（`plugins/agent-collaboration`），保留仓库位置不变。桌面端只需这一个插件，详情页显示四个独立组件。

- [一次性委派和模型选择](plugins/external-agent-routing/USAGE.md) 与 [持久会话](plugins/persistent-agents/USAGE.md) 提供对外委派工具。
- 右侧栏的 [协作](plugins/collaboration-monitor/README.md) 只读展示 DSH 发出的任务。[桌面配对](plugins/desktop-collaboration-bridge/README.md) 单独授权，安装插件不会创建配对。

`native-acp-control` **不安装到桌面 profile**；仅由 ACP 启动器临时加载。宿主 API 从已安装 DSH 加载，项目不 vendoring DSH 包。具体运行路径与环境参数以各组件文档为准。

## 目录

| 路径 | 用途 |
|---|---|
| [collab-core](<integrations/collab-core/API.md>) | 共享任务、原子准入与持久状态 |
| [collab-monitor-reader](<integrations/collab-monitor-reader/API.md>) | 已授权任务聚合读取 |
| [collab-monitor-ui](<integrations/collab-monitor-ui/README.md>) | 三端共享监控界面及 MCP App |
| [antigravity-codex-mcp](<integrations/antigravity-codex-mcp/README.md>) | stdio MCP 入口 |
| [dsh-acp](<integrations/dsh-acp/README.md>) | 原生 DSH ACP 客户端与策略 |
| [native-acp-control](<plugins/native-acp-control/README.md>) | 私有同 Host 权限扩展 |

## 安全与局限

请阅读[安全说明](<SECURITY.md>)。仓库不包含个人生产策略、供应商地址/凭据引用、运行证据、会话记录或 pairing token。状态应存放在仓库外。模板 `approved:false` 不是已授权配置。

- 同 Host 权限控制不是标准 ACP permissions API，也不能保证任意第三方执行器的主机或沙箱能力。
- Windows 原生隔离为 partial；MCP、自定义插件、既有进程、外部 Agent 不因该扩展自动受限。
- 模型目录出现某模型不证明认证、额度或模型调用有效。
- MCP 进程退出可能中断其拥有的执行，没有独立常驻守护进程保证。

## 许可

首版未对整个仓库授予统一开源许可证（根 manifest 为 `UNLICENSED`）；公开可见不等于任意再分发许可。已有子目录 LICENSE 保持其原有适用范围，第三方依赖依各自许可证。详见[许可说明](<NOTICE.md>)。
