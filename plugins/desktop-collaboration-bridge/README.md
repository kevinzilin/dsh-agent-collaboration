# DSH 桌面限权桥接

本地链接 bundle `@local/desktop-collaboration-bridge`，目标安装版 DSH `0.2.2-rc.5`。v1 为已有会话配对，v2 新增人工授权的工作区会话创建和会话级模型切换。当前安装与验收状态以[实施记录](<../../docs/live-agent-implementation-status.md>)为准；代码通过测试不代表真实浏览器与模型链路已验收。

## 界面

侧栏使用统一 Host 明暗主题。顶部切换已有会话/创建会话；创建表单分为工作区与预设、模型、工具、策略限额、核对授权五部分。预设与策略为可见单选卡，模型可搜索、已选名单单独展示并明确选择默认模型；不使用系统原生下拉弹窗，避免暗色主题白底浅字。技术 ID 可展开，长路径可换行。搜索不会移除已选模型；授权确认仍默认未勾选，编辑后清除。创建授权的记录改为显式刷新，不再定时禁用表单；记录刷新失败与授权结果分开显示，避免把授权成功误报为失败。

## v1：配对已有会话

右侧“桌面配对”默认进入已有会话模式。用户阅读范围并勾选确认后，授权 Antigravity 向当前会话发消息、读取请求归因后的公开结果。一小时到期，可随时撤销。切换会话会清空确认。

页面只显示非敏感 pairingId。凭据写入本机用户目录 `.acpx/dsh-pairings/<grantId>.json`，不返回模型或聊天。MCP 调用：

```text
dsh_desktop_send({pairingId,requestId,prompt})
dsh_desktop_status({pairingId,jobId})
dsh_desktop_events({pairingId,jobId,afterSeq,limit})
dsh_desktop_result({pairingId,jobId})
```

## v2：授权创建真实 DSH 桌面会话

在同一面板切换“创建授权”。Host 从当前已有会话核验工作区，不接受浏览器传入任意路径。显式选择预设、允许模型范围（包含授权时支持的推理强度），再独立选择默认模型与默认强度，以及工具清单、文件权限、审批策略、总会话数、并发数和有效期，再勾选确认。任何设置变化都会清除确认；没有预选模型、工具或授权。

- 总会话 1–20，并发 1–4 且不超过总会话数；有效期 1–60 分钟。
- `workspace-write` 允许工作区开发；只有显式允许且实际安装的工具可调用。若允许 pwsh/bash，可运行开发和测试命令。
- `never` 表示拒绝需要审批的操作，**不是自动批准**。`ask` 的审批属于真实用户，桥接不能代批。
- 工作区文件沙盒**不是网络隔离**。shell 可执行代码及网络调用；授权 shell 需理解这一边界。

Antigravity 重连 MCP 以取得新增工具：

```text
dsh_desktop_create_session({pairingId,requestId,model?})
dsh_desktop_creation_status({pairingId,requestId})
dsh_desktop_list_created({pairingId,offset?,limit?})
# 只有 ready 才返回可用 childHandle；创建不会隐式发送 prompt。
dsh_desktop_send({pairingId,childHandle,requestId,prompt})
dsh_desktop_status/events/result({pairingId,childHandle,jobId,...})
dsh_desktop_get_model({pairingId,childHandle})
dsh_desktop_set_model({pairingId,childHandle,model:{provider,model,reasoningEffort?}})
```

切换模型只修改该会话；要求真实 idle maintenance claim，不修改 profile 默认模型，不自动替代模型。允许名单中的模型在调用时仍需可用。仅可访问该父授权创建并确认的子会话，不能列举整个工作区会话。

### 推理强度与错误诊断

新界面将“允许模型”与“起始默认配置”分开：勾选模型允许授权时 Host 目录列出的显式非 `off` 强度；有强度选项的模型必须人工选择默认强度，不再提供“不覆盖”或 `off`。默认模型与默认强度只决定起始配置，空闲时可切换授权范围中的其他模型或强度。原始目录没有强度选项的模型不展示强度单选且可不指定；原始目录只有 `off` 的模型不能选择，不能把过滤后的空列表误当无强度模型。Host 保存精确组合快照，目录后来新增强度不会自动加入旧授权。

旧授权保留原义，不自动改写。新界面提交 `modelScope: catalog-efforts-v2`；旧客户端显式 v1 仍是 omitted 加全部目录强度，未提交 scope 仍按精确组合处理。格式有效但不在授权快照的创建或切换请求返回 `MODEL_NOT_ALLOWED`，不会创建会话或消耗创建名额。`INVALID_BODY` 仅用于格式错误。`SESSION_BUSY` 也可能表示存在结果未知的旧 job，不一定表示进程仍在运行；不能另建会话绕过。旧授权的不指定强度仍可能由 Host/上游解析为不支持的值，新界面不再向有推理强度的模型提供这个选择。

回复投影识别安装版的五种 log-only 元数据（sandbox/mode、approval/policy、permission/preset、session/title、session/title-llm-request）及 loop-owned runtime-context，不将其误判为归属缺口；元数据正文不外传。真实序列缺口、未识别事件/上下文、混合用户输入仍保守失败。旧 unknown job 不自动重写或重发。

插件重载后，失效的旧受管 Agent 仅保留/补充禁止执行的 guard，不重复注册 exact-scope executor，不恢复授权或接管旧会话。

## 生命周期与重要限制

- accepted 不等于完成。每轮使用新 requestId；相同 requestId 只能重放完全相同的请求。连接丢失先查询，不盲目重新创建或发送。
- 创建前持久化记录；原生 create 不保证严格幂等。未知结果标记 unknown、消耗配额、不得自动重试。意外返回不同会话 ID 不派生权限。
- 父授权撤销、过期或 Host 重启后，子授权失效。持久记录保留来源及安全策略，但不恢复权限，也不删除已创建会话。
- **当前版本没有人工接管/续期入口。**受管会话在授权失效后保持禁止继续执行，即使由 owner 输入也不会自动解除。用户可查看保留记录；不要将临时受管会话当作无期限个人会话。
- 创建过程中若原生 API 尝试使用非预留身份，会保守拒绝发布；同工作区同时进行的 owner 手动创建也可能被拒绝。
- 新建会话固定使用独立 Agent scope 的官方 native 工具执行器，不修改预设或全局默认。首版排除显式 PTC/自定义 executor 预设，不按 `run_code` 名称添加权限绕过。
- 安全保证依赖当前官方工具执行 pipeline 与可信 Host 插件，不能隔离恶意插件或绕过 pipeline 的自定义代码。工具限制不是整机权限隔离。
- 不提供取消、代审批、任意配置/RPC、跨授权会话访问。
- 不转发逐 token live frames；只观察 durable 公开消息和安全工具状态，不转发私有推理、原始工具参数与结果。明确终态后停止 follow，不追踪未来历史 replacement。
- 授权凭据依赖本机用户权限。Windows mode0600 不等于已经验证独立 ACL；常见凭据过滤也不是完整 DLP。
- jobs / creations 分别存于用户目录 `.acpx/dsh-desktop-jobs` 和 `.acpx/dsh-desktop-creations`。异常退出残留锁需人工确认旧进程退出，不能按时间偷锁。
- 本地链接依赖[共享公开投影](<../../integrations/collab-core/projection.mjs>)相对位置，不是可独立搬运的 tarball。

## 实现与测试

- [Host](<index.js>)、[owner 创建入口](<owner-creation.mjs>)、[Client](<client.js>)：真实 carrier owner 验证，独立 v1/v2 确认，模型无自授权工具。
- [创建授权](<creation-grants.mjs>)、[创建记录](<creation-store.mjs>)、[原生创建适配器](<creation-adapter.mjs>)、[创建路由](<creation-router.mjs>)：父子权限、先持久化、运行策略、模型 idle 切换。
- [协议](<protocol.mjs>)、[HTTP](<transport.mjs>)、[会话适配器](<desktop-adapter.mjs>)、[jobs](<jobs.mjs>)、[公开投影](<session-projection.mjs>)：严格参数、非 owner Peer、请求归因和公开输出。
- [创建组合测试](<creation-integration.test.mjs>)使用真实临时 HTTP、配对文件、授权和 store，原生会话及 jobs 为明确 mock。
- [Host 运行时 smoke](<runtime-smoke.mjs>)使用已安装 Electron/Cordis/HostConnectionService，验证接口鉴权与资源清理，不调用真实模型。

未取得人工创建授权前，不自动创建用户会话或发送真实模型测试任务。
