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
- 任务及事件页可带只读 `observationDetails:{schemaVersion:1,sourceGap,reasons:[{code,droppedEvents,deliveryUncertain}],reasonUnknown,final:{availability,sourceTruncated,characters},snapshotRetention}`。原因最多八项、code 白名单、数量为非负安全整数或 null；result 的 structured gap 与重复 event/warning 不叠加计数。摘要基于已经读到的 snapshot，无额外 result IO、无每 poll 50 页扫描。界面显示具体原因代码、记录丢弃数量及交付不确定；缺少原因明确显示“具体原因未记录，不表示任务失败”。不展示原始 warning 文本。
- “最终回复已独立保存”只根据实际持久 result.answer，而非 completed 状态或对话拼接；仅该权威 result 可注明“源结果未标记截断”。截断为 true 时明确标记，未知时不猜；字符数为 UTF-16 字符单元，未标记截断不保证语义完整。桌面 snapshot 没有独立 result 权威，保持 unknown。
- 源事件缺口、存储快照窗口（snapshotRetention）、界面 500 事件保留分别说明；新摘要不会清除旧 gap，也不会恢复或修改历史。
- 仅渲染公开、已知 kind。用户 prompt 为 `message.completed`；助手 `message.delta` 相邻片段合并，最终 canonical `jobId:answer` 覆盖此前临时输出，避免重复拼接。
- 工具活动仅显示 `toolKind/status/exitCode`，状态活动显示公开 `reason/state`；从不展开任意 payload、raw ACP、参数、栈或私有推理。
- 所有用户/助手/宿主错误文本都经 `textContent`，没有 HTML/Markdown 执行与可点击外部链接。

## 交互与限制

默认中文。任务选择、全部/对话/执行活动筛选、连接状态、上次同步、错误、未知与缺口提示、手动刷新、自动刷新暂停、跟随宿主/浅色/深色主题。主题持久化存储不可用时不影响运行。

### 任务选择与范围

默认 **自动跟随最新任务**。无宿主指定时，首次从当前可读目录选有效 `createdAt` 最新项（没有有效时间则用目录首项，并说明范围不完整）；随后范围固定为所选任务的项目、明确来源和后端。不是持续全 catalog 抢最新。宿主 `tool-input.jobId` 是新的明确定位意图：先选确切 job、建立其范围，下一次快照开始按自动规则跟进，不会永久固定旧失败任务。宿主指定任务尚未出现时等待，不回退到其他项目；用户阅读时新宿主意图也等待“恢复自动跟随”。

仅当前 job 已完成/失败/取消，且有 **项目路径词法相同、sourceBackend 与 backend 均明确且严格相同**、有效 `createdAt` 严格更晚的任务，才自动切换。只对 Windows 盘符绝对路径的比较统一斜杠/大小写；Unix、UNC、相对路径精确比较，不解析真实路径或别名。来源、时间或项目缺失不猜测关联；running/unknown 不被新任务抢走。目录部分缺失时可使用最近一次观察到的所选 job 终态及范围，仍保留目录警告。这里是显示分组而非身份/授权；每个 jobId 独立清 cursor/事件，不按 session 合并，不把旧失败改 running，也不推断重试或接续。

点击历史任务卡或“固定查看历史”进入 **fixed**；任意新快照都保留所选 job，即使暂时不在目录里。“恢复自动跟随”才解除固定/阅读暂停。相同 jobId 的重复 host 通知不覆盖手选；不同值或空值后重新传入才算新意图（协议没有调用身份）。任务卡包含状态、创建时间、两行截断 session 与方向/短 ID；搜索支持 session/项目/任务 ID/状态/方向，运行中/全部过滤只影响列表，不改变所选任务。完整 ID/cwd/连接信息放在默认折叠详情里。窄栏改纵向紧凑列表，桌面宽面板左右分区；不加载第三方脚本。

活动任务每 1 秒读；空闲/未知每 3.5 秒；有更多页 50ms 串行补读。页面隐藏暂停后续请求（不会取消已经发出的只读请求），恢复可见立即刷新；人工暂停时手动刷新仍可读一页。一次最多一个刷新链，避免重叠；切换任务丢弃旧事件响应。

### 阅读稳定性与保留上限

任务自动选择与消息滚动跟随是两个状态。向上滚轮、向上键盘/滚动条滚动、文本选择、时间线 summary 焦点均暂停任务自动选择；暂停提示和新任务提示保留，“恢复自动跟随”才恢复任务选择。消息上滚暂停也是 sticky，48px 近底部容差不会将上滚误判为恢复；“回到/查看最新活动”只恢复消息显示，不解除任务模式的暂停。

同内容快照/空事件页通过完整可见投影签名判断 **no-op**，不进入 timeline DOM 协调。变化使用 jobId + seq/toolCallId keyed 增量更新，原有卡片、details/summary、未变文本节点保留，不用 replaceChildren 重建、重置焦点或 selection。运行中自动跟底；阅读中冻结当前显示窗口，后台仍持续读取并将实时原始数据窗口裁剪为最近 500 条。被冻结的显示窗口也是原有最多 500 事件的投影，不无限追加；因此裁剪不会删除用户正在看的 anchor、最终消息/重置也不会突然替换选中文本。点击“查看最新活动”时一次应用实时窗口与裁剪；记录窗口更新不等于事实缺失。显式筛选使用第一可见卡片位置 anchor 尽量保留位置；它是用户明确操作，不是轮询。

工具详情计数只表示已保留公开事件；不可恢复完整历史的限制仍然展示。同步按钮不再每秒禁用/改变文案，只设置 aria-busy；窄栏模式状态区固定高度并可滚动，错误提示和保留上限提示预留高度，避免异步文案挤动时间线。所有按钮、搜索、筛选原生可键盘操作，未引入动画/平滑滚动。

## 测试与未验证项

```powershell
node --test integrations/collab-monitor-ui/*.test.mjs
```

Node 测试覆盖握手顺序/格式、源窗口校验、响应 id、能力/版本拒绝、只读白名单、超时与迟到响应、通知/teardown、错误/JSON fallback、状态与数据验证、轮询节奏、事件合并与去重、缺口、保留上限、滚动纯函数、公共字段投影、资源元数据、最终内联脚本语法。新增 selection-render.test.mjs 用纯状态 fixture 覆盖 default-auto/fixed、首次全目录与 host 范围、上滚暂停/显式恢复、独立 job ID、缺失来源/终态、搜索过滤、同投影 no-op 分支、500 trim/重置阅读冻结、消息与任务跟随分离，并做源码结构约束检查。不创建假 DOM；这些断言不等同真实浏览器 DOM/滚动测量。测试使用协议 fixture，不启动模型、服务或浏览器。

**未验证：真实 Antigravity 2.39.0 的 aux_pane 发现/挂载、iframe 握手、CSP、实际视觉布局、滚动、键盘与无障碍行为。** 上游确认读取过本机 `mcpAppViews.js` 支持 MCP App iframe，但这不等于 aux_pane 已实际渲染。此实现没有创建替代服务器来绕开验证。

交接后应在原 Antigravity 宿主：关闭并重新打开协作面板 → 检查实际 `resources/read` 与握手/两只读调用 → 用真实或隔离测试 job 检查长文本、事件缺口、错误、切换、滚动、隐藏恢复、主题与键盘。资源读取每次加载这三份 UI 源码；但新增 observationDetails 的 core/reader 是长驻 MCP 进程的 ESM 模块缓存，**仅关闭重开面板不保证加载新 metadata**。需等待所有相关任务空闲后，由已授权部署流程重启或重连该 MCP 服务，再重新打开面板；不要在活动任务期间为 UI 更新重启服务。本次源码修改未执行重载，也不宣称界面已验收。
