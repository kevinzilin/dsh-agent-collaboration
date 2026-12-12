# DSH Agent Collaboration

面向 **DeepSeek Harness (DSH) / Codex / Antigravity** 的本地持久协作集成，包含共享任务存储、双端公开活动监控，以及可选的原生 DSH ACP 和桌面授权桥接。

> 实验性源码发布，主要验证环境为 Windows、DSH `0.2.2-rc.5`、acpx `0.23.0`。不是 DSH 官方发行版，不包含 DSH 本体、第三方二进制、账号配置或凭据。请保留整个仓库布局；各插件存在跨目录引用，不可仅复制单个插件。

## 能做什么

- 自然语言委派 Codex / Antigravity，相关后续工作继续原持久会话。
- 异步任务返回 durable job ID；等待超时不等于任务取消。
- DSH 侧栏与 Antigravity MCP 面板查看同一份已授权公开活动。
- 原生 DSH ACP：显式项目目录、空闲时选择模型/强度/原生权限，重启后恢复原会话。
- 可选桌面桥接：仅访问人工配对或创建授权的 DSH 桌面会话。
- busy / unknown / 部分配置失败时阻止静默重试、替代会话和自动降级。

## 会话选择、请求保护与隐私

- 新 Codex 会话可以在首次委派时指定模型和推理强度，无需更改桌面默认模型。配置、核验和首条消息共用连接，重连后检查原生会话身份与选择。详见[持久会话用法](<plugins/persistent-agents/USAGE.md>)。
- 配置只占用对应通道。队列断链且结果不明确时禁止自动重发；明确授权的 DSH `approve-all` 也经过请求去重，协作日志只保存必要元数据。
- 历史预览只取结构化的公开文字，流式输出跨分片过滤常见凭据格式。过滤不能识别所有秘密，不会改写旧记录。
- 首轮配置适配层依赖锁定的 acpx 版本和文件摘要。不匹配时停止，不修改全局依赖。升级时请在任务结束后一起更新共享同一存储的各端，再重启或重连对应服务，避免混用旧的准入规则。

## 监控与采集

- DSH 对话与执行活动分别分页并保留阅读位置；对话读取跳过工具事件，已完成的原生任务可直接查看独立保存的最终回复。
- DSH 监控通过独立只读进程加载当前读取逻辑，避免宿主长期缓存旧依赖；部分损坏记录不会隐藏其余健康任务。
- Antigravity 面板采用可搜索任务列表，区分自动跟随与固定历史阅读，轮询不强制移动阅读位置。
- 公开事件按有界批次持久化，减少逐事件重读日志和磁盘同步；回调停滞、正常积压收尾和取消宽限分别处理。
- 两端展示实际缺口原因、记录的丢弃数量及独立最终回复的保存/截断证据。旧历史缺口不会被清除或伪造补回。

**加载边界：**DSH 后续协作执行进程会读取新版代码；监控更新后刷新页面。Antigravity 常驻 MCP 需在当前工作安全结束后重连，单独重开面板不代表执行器已更新。不要将 unknown 当作空闲，不要为了升级重发任务或创建替代会话。

批处理仍有条数、字节和时间上限，并非无限速率下的无损保证。acpx 内部队列不提供端到端背压；文件锁采用协作式竞争窗口，不保证跨进程 FIFO。详见[存储与事件契约](<integrations/collab-core/API.md>)。

## 安装依赖与测试

需要 Node.js 22+、Git，以及你自行安装和认证的外部 Agent/DSH。

```sh
git clone https://github.com/kevinzilin/dsh-agent-collaboration.git
cd dsh-agent-collaboration
npm ci --ignore-scripts
npm test
```

默认测试使用本地 fixture，不向真实模型发送请求。真实安装控制面 smoke 是手动 opt-in，见各组件说明；真实模型调用、跨平台沙箱或浏览器界面不由 fixture 通过结果担保。

acpx 固定为 `0.23.0`，部分会话空闲检查依赖该版本的内部模块；不要只改版本号后直接运行。`@agentclientprotocol/codex-acp` 固定为 `2.13.0`。运行时路径说明见[持久 Agent 使用说明](<plugins/persistent-agents/USAGE.md>)。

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

## 接入 DSH

通过 DSH 的插件管理器安装本仓库内的本地 bundle（各目录含 package manifest 与 Cordis patch），保留仓库位置不变：

1. [external-agent-routing](<plugins/external-agent-routing/USAGE.md>)：一次性委派及外部模型目录查询。
2. [persistent-agents](<plugins/persistent-agents/USAGE.md>)：持久外部会话工具。
3. [collaboration-monitor](<plugins/collaboration-monitor/README.md>)：侧栏公开活动监控。
4. [desktop-collaboration-bridge](<plugins/desktop-collaboration-bridge/README.md>)：可选，人工授权桌面会话桥接。

`native-acp-control` **不安装到桌面 profile**；仅由 ACP 启动器临时加载。宿主 API 从已安装 DSH 加载，项目不 vendoring DSH 包。具体运行路径与环境参数以各组件文档为准。

## 目录

| 路径 | 用途 |
|---|---|
| [collab-core](<integrations/collab-core/API.md>) | 共享任务、原子准入与持久状态 |
| [collab-monitor-reader](<integrations/collab-monitor-reader/API.md>) | 已授权任务聚合读取 |
| [collab-monitor-ui](<integrations/collab-monitor-ui/README.md>) | Antigravity MCP UI |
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
