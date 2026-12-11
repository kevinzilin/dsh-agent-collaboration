# 协作监控 MCP App（只读）

零 npm 依赖、零网络请求、无替代服务器。`resources/read` 真正返回一个 CSS/JS 全内联的 HTML MCP App，不是独立 mock 页面。普通浏览器直接打开时明确提示必须由 MCP Apps 宿主打开，不会伪造任务或连接成功。

## 主服务接入

`resources.mjs` 导出：

- `resources`：直接用于 `resources/list` 的资源数组。
- `readResource(uri)`：异步返回 `{contents:[{uri,mimeType,text,_meta}]}`。只接受 `ui://collab/monitor.html`，其他 URI 抛 `code:-32602`。
- `monitorToolMeta`：赋给打开面板的**工具** `_meta`；`ui.resourceUri` 指向上述资源，`com.google.antigravity/ui.entrypoints` 为 `[{type:'aux_pane',title:'协作监控'}]`。
- `RESOURCE_URI`、`RESOURCE_MIME_TYPE`、`resourceMeta`、`renderHtml()`。

```js
import { resources, readResource, monitorToolMeta } from '../collab-monitor-ui/resources.mjs';
// resources/list => { resources }
// resources/read => await readResource(params.uri)
// opener tool => { name: 'collab_open_monitor', ..., _meta: monitorToolMeta }
```

资源元数据在 list 和 read content 中都提供 `ui.prefersBorder:false` 与空 `connectDomains/resourceDomains/frameDomains`。UI 不需要额外权限或外部字体、脚本、图片。仅加载此目录的固定源文件；没有任意文件路径入口。

`renderHtml()` 将 `runtime.mjs` 与 `app.mjs` 内联到 `template.html`，去掉两者固定的模块声明。无需编译、依赖安装或构建监听。模板和源模块便于单元测试，**传给宿主的仍是单个自包含 HTML**。

### 只读数据工具

宿主必须声明 `hostCapabilities.serverTools` 并转发：

- `collab_app_snapshot {}` → `{jobs:[{jobId,channelId,requestId,state,version,backend,session,...}],hasMore?}`。
- `collab_app_events {jobId,afterSeq,limit:100}` → `{events,nextSeq,hasMore,gap,reset?}`。`reset` 表示完整替换显示窗口，不等于事实缺失。
- 任务可带 `sourceBackend` 与 `transport`：已知时展示“Antigravity → DSH · 桌面桥接”；来源未记录时明确说明，不从 `agy-` 前缀或服务注册名推断。没有 channelId 时不再用“频道未知”暗示执行方未知。

标准 MCP CallToolResult 优先读取 `structuredContent`；兼容完整 JSON 的 text content。不从带自然语言前缀的字符串猜测截取 JSON。`isError:true` 与 JSON-RPC error 均显示错误。

桥的工具白名单仅以上两项。不会发送、审批、取消、重新提交任务，不使用 `ui/message` / sampling / 外部 fetch。主服务仍应限制 app 工具可见性和权限，UI 白名单不能代替服务端鉴权。

## 经过查阅的协议依据

2026-12-10 查阅官方实现（协议版本 **2026-01-26**）：

- [官方 App.connect](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/app.ts)：`ui/initialize` 请求参数 `appInfo/appCapabilities/protocolVersion`；成功响应后发送 `ui/notifications/initialized`；之后才 `tools/call`。
- [官方 PostMessageTransport](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/message-transport.ts)：裸 JSON-RPC 2.0 对象，`parent.postMessage(message,'*')`，以 `event.source === parent` 拒绝其他窗口消息。沙盒可能是不透明 origin，所以不猜测固定 origin。`*` 是对指定 parent 发送，不是向任意窗口广播。
- [官方协议类型](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/spec.types.ts)：`serverTools` capability、`ui/notifications/host-context-changed`、`ui/notifications/tool-input`、`ui/resource-teardown`、`ui/notifications/size-changed`。
- [官方资源常量](https://github.com/modelcontextprotocol/ext-apps/blob/main/src/constants.ts)：`text/html;profile=mcp-app` 与 `_meta.ui.resourceUri`。
- [固定参考 c9801bf263fd4956264d436d54c8e6b86eb3230b](https://github.com/poliucode/antigravity-codex-mcp/blob/c9801bf263fd4956264d436d54c8e6b86eb3230b/run_server.py)：Antigravity `aux_pane` entrypoint 位于打开面板的 **TOOLS `_meta`**，不在 `RESOURCES`。不移植参考 UI 的动画或外观。

原生桥刻意仅实现这几个必要方法，并非完整 SDK。握手未知协议版本或缺少 `serverTools` 时失败关闭，不猜兼容。支持 ping、host context、tool input、teardown（回应后清理监听器/未完成请求），不支持的 host request 返回 -32601。请求默认超时 12 秒，关联 id 防乱序和迟到响应。

若以后需要全量协议能力/多版本协商，官方 SDK 更易维护，但需要明确批准引入 `@modelcontextprotocol/ext-apps`、匹配的 MCP SDK 依赖以及打包工具，最终仍打包为单 HTML；此次未安装任何依赖。

## 与 collab-core 确认的事件协议

事件字段：`{schemaVersion:1,channelId,jobId,requestId,seq,occurredAt,kind,actor:{backend,role},visibility:'public',payload,messageId?,toolCallId?}`。

- 状态：`accepted/running/cancelling/completed/failed/cancelled/unknown`；其他值显示“未知”，不推断成功。
- `seq` 每 job 单调，从 1 开始；切换 job 清空 cursor，旧响应用 generation guard 丢弃。
- `nextSeq` 为返回页最后 seq 或原 afterSeq；`hasMore` 补读；普通增量游标不前进/逆行/事件超出页游标则拒绝。显式 `reset:true` 可重置游标并替换旧事件窗口，不能混入已撤回的旧记录。
- `gap` sticky：持续展示观测缺口，而非宣称完整记录。
- 仅渲染公开、已知 kind。用户 prompt 为 `message.completed`；助手 `message.delta` 相邻片段合并，最终 canonical `jobId:answer` 覆盖此前临时输出，避免重复拼接。
- 工具活动仅显示 `toolKind/status/exitCode`，状态活动显示公开 `reason/state`；从不展开任意 payload、raw ACP、参数、栈或私有推理。
- 所有用户/助手/宿主错误文本都经 `textContent`，没有 HTML/Markdown 执行与可点击外部链接。

## 交互与限制

默认中文。任务选择、全部/对话/执行活动筛选、连接状态、上次同步、错误、未知与缺口提示、手动刷新、自动刷新暂停、跟随宿主/浅色/深色主题。主题持久化存储不可用时不影响运行。

活动任务每 1 秒读；空闲/未知每 3.5 秒；有更多页 50ms 串行补读。页面隐藏暂停后续请求（不会取消已经发出的只读请求），恢复可见立即刷新；人工暂停时手动刷新仍可读一页。一次最多一个刷新链，避免重叠；切换任务丢弃旧事件响应。

阅读旧消息时不自动跳底、不抢焦点；显示“新活动 · 查看最新”按钮。靠近底部才自动跟随。内部最多保留 500 条原始事件，超过时说明显示上限。任务目录使用服务默认限制；这不是无限历史浏览器。原生 select/button 可键盘操作，时间线可聚焦滚动，状态颜色配文字，禁用动画/平滑滚动。设计查询参考 `ui-ux-pro-max` 的实时状态、低密度干扰与状态提示建议；未引入推荐外部字体和玻璃效果。

## 测试与未验证项

```powershell
node --test integrations/collab-monitor-ui/runtime.test.mjs
```

Node 测试覆盖握手顺序/格式、源窗口校验、响应 id、能力/版本拒绝、只读白名单、超时与迟到响应、通知/teardown、错误/JSON fallback、状态与数据验证、轮询节奏、事件合并与去重、缺口、保留上限、滚动纯函数、公共字段投影、资源元数据、最终内联脚本语法。测试使用协议 fixture，不启动模型、服务或浏览器。

**未验证：真实 Antigravity 2.39.0 的 aux_pane 发现/挂载、iframe 握手、CSP、实际视觉布局、滚动、键盘与无障碍行为。** 上游确认读取过本机 `mcpAppViews.js` 支持 MCP App iframe，但这不等于 aux_pane 已实际渲染。此实现没有创建替代服务器来绕开验证。

交接后应在原 Antigravity 宿主：重载 MCP → 发现 opener → 打开 aux_pane → 检查实际 `resources/read` → 检查握手/两只读调用 → 用真实或隔离测试 job 检查长文本、事件缺口、错误、切换、滚动、隐藏恢复、主题与键盘；在完成前不要宣称界面已验收。
