# Agent 协作

DSH Desktop 只需链接本目录。包名为 `@local/agent-collaboration`，运行时依赖同一仓库中的其他模块与根依赖。从源码安装时先在仓库根目录执行 `npm ci --ignore-scripts`。使用精简 ZIP 时完整解压，直接链接解包目录中的 `plugins/agent-collaboration`，无需再次安装依赖。在插件管理器中选择本地目录安装，保持目录链接，避免将子目录单独打包。

## 组件与权限

一个 Cordis 补丁注册四个组件。每个组件独立声明服务依赖，启动异常可在插件详情中定位。仅包根声明 Web 客户端，两个侧栏标签各自管理语言、界面和请求。

| 组件 ID | 用途 | 配置 |
| --- | --- | --- |
| `agent-collaboration` | [协作监控](../collaboration-monitor/README.md)，只读 DSH 派发的任务 | `root` 可指定协作存储绝对路径 |
| `agent-collaboration-routing` | [一次性委派和模型目录](../external-agent-routing/USAGE.md) | `antigravity`、`node`、`codexArgs`、`runTimeoutMs` |
| `agent-collaboration-persistent` | [持久会话](../persistent-agents/USAGE.md)，含权限查询与工作区检查 | `node` |
| `agent-collaboration-bridge` | [桌面配对](../desktop-collaboration-bridge/README.md)，需用户单独授权 | `jobsRoot`、`creationsRoot`、`port` |

宿主依赖从 DSH 自己的 `profileContext.installAnchor` 解析。Node 使用组件配置中的绝对路径、`DSH_NODE_EXECUTABLE` 或当前宿主可执行文件。一次性委派需为 DSH 进程设置 `AGY_EXECUTABLE`，也可在桌面 profile 的 `cordis.patch.yml` 中按组件 ID 配置。例如：

```yaml
- id: agent-collaboration-routing
  name: '@local/agent-collaboration/routing'
  config:
    antigravity: '/absolute/path/to/agy'
```

一次性委派默认拒绝 ACP 审批请求。仅当操作员明确选择 `antigravityPermission: allow` 时，该路由自动接受 Antigravity 审批请求。持久会话仍按项目授权检查。重启会使桌面配对失效，历史任务和会话仍保留。

## 验证

在仓库根目录运行 `node scripts/build-monitor-client.mjs --check` 和 `node scripts/test.mjs`。修改任一侧栏源码后，运行 `node scripts/build-monitor-client.mjs` 生成统一的 `client.js`。

安装版隔离检查使用 DSH 的 Electron 设置 `ELECTRON_RUN_AS_NODE=1`，将 `DSH_INSTALL_DIR` 指向其 `@deepseek-ai/dsh` 目录并执行本目录的 `runtime-smoke.mjs`。它使用临时目录、真实 Cordis 和宿主接口，检查工具、提供方、鉴权、路由和卸载，不发送模型任务。

在 DSH 插件详情确认四个组件均运行。在会话右侧栏中分别打开「协作」和「桌面配对」。查看配对状态无需签发授权。
