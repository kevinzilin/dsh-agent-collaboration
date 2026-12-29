# 三端协作监控（只读）

Antigravity、Codex 的 MCP App 和 DSH 侧栏共用布局、消息渲染、选择和分页逻辑。界面不加载外部资源，无需额外 npm 依赖。`resources/read` 真正返回一个 CSS/JS 全内联的 HTML MCP App，不是独立 mock 页面。普通浏览器直接打开时明确提示必须由 MCP Apps 宿主打开，不会伪造任务或连接成功。

## 主服务接入

`resources.mjs` 导出：

- `resources`：直接用于 `resources/list` 的资源数组。
- `readResource(uri)`：异步返回 `{contents:[{uri,mimeType,text,_meta}]}`。只接受 `ui://collab/monitor.html`，其他 URI 抛 `code:-32602`。
- `monitorToolMeta`：赋给打开面板的**工具** `_meta`；`ui.resourceUri` 指向上述资源，`com.google.antigravity/ui.entrypoints` 为 `[{type:'aux_pane',title:'协作监控'}]`。
- `codexMonitorPresentation` 只用于 Codex 的打开工具。它声明中文名称、内嵌图标和 `_meta["openai/ui"].entrypoints` 下的 `global` 与 `thread` 两个入口。通过对话调用时，`preferredModelDisplayMode` 请求展开显示。
- `RESOURCE_URI`、`RESOURCE_MIME_TYPE`、`resourceMeta`、`renderHtml()`。

```js
import { resources, readResource, monitorToolMeta } from '../collab-monitor-ui/resources.mjs';
// resources/list => { resources }
// resources/read => await readResource(params.uri)
// opener tool => { name: 'collab_open_monitor', ..., _meta: monitorToolMeta }
```

资源元数据在 list 和 read content 中都提供 `ui.prefersBorder:false` 与空 `connectDomains/resourceDomains/frameDomains`。UI 不需要额外权限或外部字体、脚本、图片。仅加载此目录的固定源文件；没有任意文件路径入口。

Antigravity 使用上述辅助面板入口。Codex 从工具目录发现全局应用和会话入口，首次固定由宿主侧栏管理。两端直接通过 MCP 读取同一页面，均无需本地 HTTP 服务。Codex 工具白名单需包含下述两个读取工具和 `collab_open_monitor`。Codex 只看自己发起且当前仍有权访问的 ACP 任务，独立模式只看 Codex 发往 Antigravity 的任务。各端权限独立，显示范围可能不同。

正文、任务列表、搜索结果和弹窗隐藏滚动条，保留原生滚动。正文栏可单独聚焦后用方向键、Page Up 和 Page Down 阅读。宽表格和代码块保留横向滚动条。

任务总览、搜索结果、消息和执行活动按查看设备的本地时区显示 `YYYY-MM-DD HH:mm`。悬停可查看秒数、原始时间和时区。DSH 面板只读取 DSH 发给 Codex 和 Antigravity 的 ACP 任务。

构建脚本读取固定源文件清单，将共享代码、样式与 `mcp.mjs` 桥内联到 `template.html`。该文件为生成产物，`renderHtml()` 一次读取完整成品。DSH 用 [client-entry.js](../../plugins/collaboration-monitor/client-entry.js) 在 Shadow DOM 挂载同一个 `mountMonitor`，通过 owner RPC 读取。修改共享代码、CSS 或 DSH 适配器后，请在仓库根目录运行 `node scripts/build-monitor-client.mjs` 并用 `node scripts/build-monitor-client.mjs --check` 检查。构建不安装插件，不重启服务。

### 只读数据工具

打开工具 `collab_open_monitor` 可选传项目绝对路径 `cwd` 或具体轮次 `jobId`。宿主通过 `ui/notifications/tool-input` 将定位意图交给面板。精确定位使用与目录相同的授权规则，即使目标早于最近 100 项也能单独读取。宿主需声明 `hostCapabilities.serverTools` 并转发下列只读请求。

- `collab_app_snapshot {limit:100,cwd?}` → `{jobs:[{jobId,channelId,requestId,state,version,backend,session,...}],hasMore?,dispatchProject?,hostProject?,hostProjectUnavailable?}`。项目条件在分页前应用，只缩小已授权范围。桌面桥接没有可用的项目根，仅在全部项目中列出。
- `collab_app_snapshot {projectsOnly:true}` 和 DSH 的同参数 `list` 在打开项目选择器时查询全部已授权 ACP 历史，返回去重后的 `{projects:string[],partial?}`。普通轮询仍按最近 100 轮展示。
- `collab_app_snapshot {jobId}` 单独复核指定任务，成功只返回该任务的公开摘要。明确不可见返回 `JOB_NOT_FOUND`，暂时读取失败返回 `MONITOR_UNAVAILABLE`。
- `collab_app_events {jobId,afterSeq,limit:50}` → `{events,nextSeq,hasMore,gap,reset?}`。`reset` 表示完整替换显示窗口，不等于事实缺失。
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
- 失败和执行结果未知的任务只使用 [公开错误字段](../collab-core/error-codes.mjs) 解释原因。总览“最新记录”显示短原因，对话、执行和结果共享诊断摘要与下一步建议，展开可看 `observationDetails.failureCode` 和已保存的 `failureCauseCode`。没有可靠阶段就不推断，`EXECUTION_FAILED` 明示具体失败原因未保存。监控不会重发任务或重新加载服务。
- 模型在任务执行时被拒绝（顶层 `MODEL_UNSUPPORTED`）显示“任务执行”。配置错误按 `failurePhase` 显示实际阶段。即使原因同为指定模型不受支持，配置时的 `configure_model` 仍显示“设置模型”。
- `SESSION_OUTCOME_UNKNOWN` 可以说明需要登录、输出达到限制等已保存的原因，仍保留“执行结果未知”，先提示核对原任务、避免重复派发。`TURN_CANCELLED_AFTER_DENIAL` 可说明 Windows 拒绝的具体操作，同时提醒执行端已中止本轮，之前的修改可能保留。
- DSH 沙箱工作区授权受阻时，`commandNotStarted` 表示至少一条命令未启动。已完成任务的总览和详情仍显示警示，窄栏也保留原因。任务状态和审查结论不变。
- 任务执行状态与审查结论分开显示。`completed` 仍可在“已完成”中查找。只有独立保存且未截断的最终答复末行带有约定标记时，才按 [reviewVerdict](../collab-core/API.md#read-only-review-verdicts) 显示“审查通过”“发现问题”或“证据不足”。后两种同时进入“需关注”，标为已读后保留警示色和原结论。普通回复、请求文本和过程消息不推断审查通过。
- `seq` 每 job 单调，从 1 开始；按任务保留独立 cursor。切换时取消本地读取，按请求 ID 丢弃迟到响应。
- `nextSeq` 为返回页最后 seq 或原 afterSeq；`hasMore` 补读；普通增量游标不前进/逆行/事件超出页游标则拒绝。显式 `reset:true` 可重置游标并替换旧事件窗口，不能混入已撤回的旧记录。
- `gap` sticky：持续展示观测缺口，而非宣称完整记录。
- 任务及事件页可带只读 `observationDetails:{schemaVersion:1,sourceGap,reasons:[{code,droppedEvents,deliveryUncertain}],reasonUnknown,final:{availability,sourceTruncated,characters},snapshotRetention}`。原因最多八项、code 白名单、数量为非负安全整数或 null；result 的 structured gap 与重复 event/warning 不叠加计数。摘要基于已经读到的 snapshot，无额外 result IO、无每 poll 50 页扫描。界面显示具体原因代码、记录丢弃数量及交付不确定；缺少原因明确显示“具体原因未记录，不表示任务失败”。不展示原始 warning 文本。
- “最终回复已独立保存”只根据实际持久 result.answer，而非 completed 状态或对话拼接；仅该权威 result 可注明“源结果未标记截断”。截断为 true 时明确标记，未知时不猜；字符数为 UTF-16 字符单元，未标记截断不保证语义完整。桌面 snapshot 没有独立 result 权威，保持 unknown。
- 源事件缺口、存储快照窗口（snapshotRetention）、界面 500 事件保留分别说明；新摘要不会清除旧 gap，也不会恢复或修改历史。
- 仅渲染公开、已知 kind。用户 prompt 为 `message.completed`；助手 `message.delta` 相邻片段合并，最终 canonical `jobId:answer` 覆盖此前临时输出，避免重复拼接。
- 工具活动仅显示 `toolKind/status/exitCode`，状态活动显示公开 `reason/state`；从不展开任意 payload、raw ACP、参数、栈或私有推理。
- 消息只经 DOM 文本节点和固定标签构造，不执行 HTML，不加载外部链接与图片。

## 交互与限制

- 默认并排监控，宽度小于 720 像素时单栏，720 起双栏，930 起三栏。布局设置可减少栏数、切换主题和查看已加载的工作区检查。任务总览支持筛选、收起列表、拖动或用上下键调整高度。顶栏搜索也可用 `/` 打开。专注阅读可用 Esc 退出。
- 总览、搜索、并排均以会话为单位。最近 100 轮中，ACP 任务按来源、目标、项目路径和 channelId 归组，每组显示最新状态。搜索旧任务 ID、筛选历史异常时可以定位匹配轮次。轮次编号只表示当前可见目录内的顺序，精确定位使用 jobId。
- 对话按时间顺序显示选中轮及之前最多 7 轮，每栏每次最多补读 3 个历史页面。可加载更早对话或直接选择轮次。执行和结果只对应选中轮，各轮分别管理游标和全文读取。轮次只代表同一协作通道的派发记录，不能证明原生上下文一直连续。
- 左上角可切换项目。三端优先跟随当前发起会话最近受理的 ACP 派发目录，再按本端可见范围展示该项目的协作任务。其他会话的派发、重复请求和完成时间不会改变当前目录。没有会话标识或关联记录时，DSH 使用当前工作目录，MCP 面板使用宿主上下文或单一工作区。Antigravity 侧栏仅传会话 ID 时[按该 ID 只读查询工作区](../antigravity-codex-mcp/README.md#project-selection-from-the-side-panel)。
- 手动选择项目或指定任务后，重复轮询不会抢回焦点。自动跟随的目标发生变化时，切换项目会中止旧读取并重置固定栏、筛选和详情。旧任务缺少发起会话标识，不按目标会话名称或全局最近任务推断。
- 角色名旁显示本轮模型和推理强度。DSH 优先读取请求头，Codex 读取本轮 MCP 调用元数据。Antigravity 可启用[派发前钩子](../antigravity-codex-mcp/README.md#sender-hook)填入调用方参数，界面标为“自报”。执行端在派发后回报已确认的当轮配置，任务运行中即可刷新。共享会话按请求 ID 核实归属，其他轮次的状态不能覆盖本轮回报。只有请求参数时标为“指定”，尚未确认的字段显示待回报。缺失信息不推断，不回填旧任务。共享日志的读写端需一起更新，见 [字段约定](../collab-core/API.md)。
- 没有可用派发目录且根查询失败或挂起时，自动跟随的面板清空旧项目并提示重试，明确选定的项目和任务仍按原授权读取。普通列表轮询触发重试，恢复后重新应用宿主项目。项目选择器和指定任务查询均不触发根查询。
- 初次优先选择最近创建的进行中会话，宿主可按 jobId 定位单个历史任务。跨项目时先确认任务可见，再打开所属项目。宿主指定的轮次即使已在并排栏中，也以指定时已知的最新同范围任务为跟随起点。桌面桥接没有可靠的项目路径，需手动选任务，不会按占位目录自动切换。自动栏在同项目、同明确来源和执行端中跟随。先填空栏，再替换非活跃会话，包括状态未知的旧会话。同次刷新出现续轮和新会话时，按可跟随的续轮排序，保留入选会话的原栏位。未读异常留在“需关注”。活跃会话超过可用栏数时，优先保留较新的会话，空出位置后可重新显示仍在执行的较早会话。项目路径比较忽略绝对路径末尾的斜杠，Windows 盘符路径还统一大小写和分隔符，仅用于展示。只凭会话名不能合并。固定、上滚阅读和暂停保护当前栏，手动切换栏标题可另选任务。取消固定后恢复自动选任务。已暂停的栏位等恢复更新后才自动切换。
- 通过顶部提醒或异常列表进入时，详情定位到对应轮次的异常摘要。首次打开执行页也会定位摘要，回看活动后切换标签再返回则恢复原阅读位置。异常任务在对话、执行、结果标签右侧提供“标为已读”。“需关注”和顶部计数只统计尚未确认的异常会话。打开详情或自动展示不会清除提醒。任务总览的“已读提醒”可查看已确认的轮次并恢复提醒。“全部”和“检查故障”仍显示原始状态。确认只对当前轮次及异常版本生效。同一会话还有其他未读异常时，列表标明剩余提醒的轮次。若保留的详情属于另一轮，界面提示当前轮次未列出，列表不高亮其他轮次。
- 并排栏头、列表和搜索中的长会话名保留首尾。搜索默认限定在当前范围已加载的会话，主动选择“在全部项目中搜索”后将关键词带到总览，仍限于本端获准查看的目录窗口。窄栏也可直接编辑筛选词。删空或点击清除后可继续输入。调整分隔条时至少保留一行和操作柄，内容较多时在列表内部滚动。顶部提醒按筛选前的范围统计，分类计数按匹配结果统计。
- 阅读历史时，专注阅读、总览和并排之间切换及面板缩放按同一消息的可见段落定位，继续跟随的对话保持到底。从提醒进入后，后续分页保持异常摘要可见，主动回看时停止当前标签的自动定位。目录轮询保留当前轮次，各标签分别记住阅读位置。暂停自动换任务和固定任务分别提供文字操作。执行活动显示事件序号和秒，执行中的结果页提供返回对话的入口。
- 上滚回看或暂停时，目录回报的本轮模型、推理强度和任务状态继续更新，已读正文保持原位。仅补齐模型信息不会触发新消息提醒。结果页暂停期间若任务完成，会提示恢复更新后查看最终回复。
- 已读标记保存在当前宿主的本地存储中，只含任务 ID 和异常版本信息，不保存目录、会话名、对话或回复。宿主禁用存储时会提示仅在当前面板有效。不会写协作日志、变更执行状态或触发重试。
- 对话以角色确定左右位置，发起方在右侧气泡中，执行方在左侧。名称取自任务记录。支持标题、强调、列表、引用、表格、代码块和原文。超过 131072 个 UTF-16 单元或 4096 个渲染节点的正文按纯文本显示。工具调用归入执行视图，按任务和调用 ID 分组。三个端的对话在两段文字之间显示最近的公开工具活动，可点击进入执行视图。和执行视图一样，同一调用结束后的迟到更新不会覆盖终态。
- MCP 按公开事件页拆分消息与执行活动。结果只展示已完成任务中明确标识的 `jobId:answer`，标明来自公开对话。DSH 独立分页读取对话和活动，原生已完成任务直接读取单独保存的最终回复。桌面桥接任务在对话中查阅回复。详见 [DSH 读取上限](../../plugins/collaboration-monitor/README.md)。
- 三端的排版对话把连续输出合在同一段，按中间的公开活动分段。段间按调用 ID 汇总命令或工具次数，同一调用的更新不重复计数。早期活动已移出窗口时仍按事件序号保留分段，不推测调用内容。最终回复与流式正文匹配时保留段落，独立结果和原文不插入活动摘要。
- 目录每轮读一次，有进行中任务时约每秒刷新，否则约 3.5 秒一次。可见栏分别发起读取，每栏同时最多一个历史请求。运行中的可见 ACP 对话按游标增量读取。收到新文本片段后约 150 毫秒再读一次，等待输出时约 350 毫秒，有积压页面时约 50 毫秒。该间隔不含请求耗时。慢栏不会拖延其他栏或下一轮目录刷新。目录读取期间，可见对话继续按自己的游标读取。隐藏或卸载时停止轮询。上滚、选择文字或聚焦明细可冻结阅读窗口，滚回底部或点击“跳到最新”可恢复跟随消息。恢复自动选任务需单独点击栏头的恢复入口或图钉。自动跟随时，窗口缩放、正文重新换行和最后一批回复都会保持在底部。暂停仅暂停该栏的自动历史读取，目录仍刷新。手动翻页从当前显示窗口继续。总览中暂停或上滚时，任务状态变化即使不再符合当前筛选条件，也保留正在阅读的详情，直至恢复跟随或主动选择。对话和执行分别保存阅读位置。切换原文与排版、补齐模型信息或刷新任务状态时，保留已展开的正文。
- 每个任务的对话窗口最多保留 10000 个片段或 16 MiB UTF-16 文本，执行窗口保留最近 500 条。页面裁剪、来源截断、观测缺口各自提示。快照版本变化时重新读取，不拼接两个版本。目录不完整时，MCP 单独复核已缓存但未列出的任务，包括暂停栏。明确失去访问权限时，清除相关任务、正文、详情与读取状态。临时 I/O 错误保留上次可读内容并提示。
- 工作区检查按加载目录中的工作区和执行端分组，取有效 checkedAt 最新快照。检查故障包含权限受阻和运行环境异常。历史状态不证明执行进程存活，刷新不会执行探针或重发任务。

## 验证

按[三端监控验收](UX-ACCEPTANCE.md)运行完整检查。离线测试覆盖 MCP 协议、授权隔离、消息渲染、选择、追页、取消和 DSH 构建一致性。真实宿主的入口发现、MCP Apps 转发、CSP 和侧栏实际挂载需在安全加载后分别验收。
