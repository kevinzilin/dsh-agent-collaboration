# DSH 桌面限权桥接

本模块随 [Agent 协作](../agent-collaboration/README.md) 加载。v1 为已有会话配对，v2 新增人工授权的工作区会话创建和会话级模型切换。当前安装与验收状态以[实施记录](<../../docs/live-agent-implementation-status.md>)为准；代码通过测试不代表真实浏览器与模型链路已验收。

## 界面

在“桌面配对”选择**已有会话**或**创建会话**，再选择**授权对象** Antigravity（默认）或 Codex。切换对象或模式都需重新确认，不会转让旧授权。签发两份独立授权才能让两个客户端分别使用同一来源会话。授权记录、任务和创建记录标明客户端；撤销时按对应记录的客户端和配对 ID 核对，不受当前表单选择影响。首次读取失败不代表没有授权，请刷新记录核对。

侧栏使用统一 Host 明暗主题。顶部切换已有会话/创建会话；创建表单分为工作区与预设、模型、工具、策略限额、核对授权五部分。预设与策略为可见单选卡，模型可搜索、已选名单单独展示并明确选择默认模型；不使用系统原生下拉弹窗，避免暗色主题白底浅字。技术 ID 可展开，长路径可换行。搜索不会移除已选模型；授权确认仍默认未勾选，编辑后清除。创建授权的记录改为显式刷新，不再定时禁用表单；记录刷新失败与授权结果分开显示，避免把授权成功误报为失败。

## v1：配对已有会话

右侧“桌面配对”默认进入已有会话模式。用户阅读范围并勾选确认后，授权所选客户端向当前会话发消息、读取请求归因后的公开结果。一小时到期，可随时撤销。切换会话会清空确认。

既有会话沿用本身的权限与历史，不是独立沙盒。不要把有敏感上下文或高权限的会话授权给不可信客户端。为阻止直接回委，Host 仅在当前轮实际消费了来自 Codex 的桥接消息后，拒绝 `subagent_codex` 及目标为 `codex` 的 `external_session`、`external_subagent_send`。按会话和轮次从日志重建，不因仅排队或签发授权而生效，不影响其他会话和后续普通轮次。混合输入同一轮也受限；不防止通过 shell、其他插件或间接委派执行。受管新会话另受工具白名单约束。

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

在授权对象对应的 MCP 中使用以下工具；若工具列表未更新，请重连该 MCP：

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

已签发的授权保留原义，不自动改写。新建授权要求 `modelScope: catalog-efforts-v3` 和 Host 签发的 `optionsSnapshot`。快照绑定来源会话、工作区、目标预设及各自工具、模型目录与强度。旧页面、过期表单、目录变化或 Host 重载后，先刷新页面，重新读取选项并确认。工具按目标预设的当前作用域查询，切换预设后重新选择；不能核验的预设不开放。过期授权清理父子索引并停用配对，不占用下一次签发名额。格式有效但不在授权范围的创建或切换请求返回 `MODEL_NOT_ALLOWED`，不会创建会话或消耗创建名额。

回复投影识别安装版的五种 log-only 元数据（sandbox/mode、approval/policy、permission/preset、session/title、session/title-llm-request）、loop-owned runtime-context 和结构、正文、摘要一致的 `model-selection` 换模通知，不将其误判为归属缺口；元数据正文不外传。真实序列缺口、未识别事件/上下文、混合用户输入仍保守失败。旧 unknown job 不自动重写或重发；同一 sessionId 即使重新配对或重启仍会阻止新发送，且新授权不能读取旧授权记录。

插件重载后，失效的旧受管 Agent 仅保留/补充禁止执行的 guard，不重复注册 exact-scope executor，不恢复授权或接管旧会话。

## 生命周期与重要限制

- 仅 owner 签发和撤销接口支持 `clientId`，只接受 `antigravity` 或 `codex`，省略按旧版 Antigravity 处理。MCP 工具参数不允许自报身份；入口固定客户端，配对文件和 Host 凭据都须匹配。子授权继承同一客户端，不能跨父授权访问。凭据是本机 bearer，不是操作系统进程证明：不要向其他程序提供令牌或允许其读取配对目录。
- accepted 不等于完成。每轮使用新 requestId；相同 requestId 只能重放完全相同的请求。连接丢失先查询，不盲目重新创建或发送。
- 如果原生队列明确取消了当前请求，且没有消费记录、序列缺口或归属冲突，任务记为 `cancelled`，会话可接受新请求。普通出队不代表取消。观测超过 10000 条原生记录或触及任务事件容量时，任务记为 `unknown`，原因是 `window-limit`。此时停止追踪，仍保留会话占用。
- 原生轮次正常结束且归属完整，但没有公开回复时，任务记为 `failed`，状态中的 `failureCode` 和结果中的 `result.error.code` 均为 `EMPTY_RESPONSE`。每条公开回复最多保留 100000 个 UTF-16 码元，截断时状态和 `result` 均返回 `truncated: true`。监控端会标明截断，历史任务的原有状态保持不变。
- 创建前持久化记录；原生 create 不保证严格幂等。未知结果标记 unknown、消耗配额、不得自动重试。意外返回不同会话 ID 不派生权限。
- 父授权撤销、过期或 Host 重启后，子授权失效。持久记录保留来源及安全策略，但不恢复权限，也不删除已创建会话。受管会话不能另行签发 v1 配对，即使同一客户端也须使用原 v2 父授权与子句柄，避免绕开并发、期限或撤销限制。
- **当前版本没有人工接管/续期入口。**受管会话在授权失效后保持禁止继续执行，即使由 owner 输入也不会自动解除。用户可查看保留记录；不要将临时受管会话当作无期限个人会话。
- 创建过程中若原生 API 尝试使用非预留身份，会保守拒绝发布；同工作区同时进行的 owner 手动创建也可能被拒绝。
- 新建会话固定使用独立 Agent scope 的官方 native 工具执行器，不修改预设或全局默认。首版排除显式 PTC/自定义 executor 预设，不按 `run_code` 名称添加权限绕过。
- 安全保证依赖当前官方工具执行 pipeline 与可信 Host 插件，不能隔离恶意插件或绕过 pipeline 的自定义代码。工具限制不是整机权限隔离。
- 不提供取消、代审批、任意配置/RPC、跨授权会话访问。
- 不转发逐 token live frames；只观察 durable 公开消息和安全工具状态，不转发私有推理、原始工具参数与结果。明确终态后停止 follow，不追踪未来历史 replacement。
- 授权凭据依赖本机用户权限。Windows mode0600 不等于已经验证独立 ACL；常见凭据过滤也不是完整 DLP。
- jobs / creations 分别存于用户目录 `.acpx/dsh-desktop-jobs` 和 `.acpx/dsh-desktop-creations`。与原生 ACP 共用[本机独占锁](<../../integrations/collab-core/owner-lock.mjs>)：仅对本机、完整标识且 PID 明确不存在的锁按代独占归档。外机、旧版无主机信息、清理未确认、格式异常、归档中断等情况一律阻止接管，须人工核对。时间长短不是接管依据。
- 任务 200 条、创建记录 1000 条是工作集上限。满额才按需把失效授权的已确认终态保留到对应 `archive/`，不覆盖旧文件，不归档 unknown。创建记录按会话 ID 和操作 ID 以硬链接索引同一份历史，供 Host 只读恢复禁止执行的策略；不会重新授权。归档要求本地文件系统支持同卷硬链接；不可安全归档或没有可腾出的记录时拒绝新请求。磁盘历史不会自动删除。
- 本地链接依赖[共享公开投影](<../../integrations/collab-core/projection.mjs>)相对位置，不是可独立搬运的 tarball。

## 实现与测试

- [Host](<index.js>)、[owner 创建入口](<owner-creation.mjs>)、[Client](<client-entry.js>)：真实 carrier owner 验证，独立 v1/v2 确认，模型无自授权工具。
- [创建授权](<creation-grants.mjs>)、[创建记录](<creation-store.mjs>)、[原生创建适配器](<creation-adapter.mjs>)、[创建路由](<creation-router.mjs>)：父子权限、先持久化、运行策略、模型 idle 切换。
- [协议](<protocol.mjs>)、[HTTP](<transport.mjs>)、[会话适配器](<desktop-adapter.mjs>)、[jobs](<jobs.mjs>)、[公开投影](<session-projection.mjs>)：严格参数、非 owner Peer、请求归因和公开输出。
- [创建组合测试](<creation-integration.test.mjs>)使用真实临时 HTTP、配对文件、授权和 store，原生会话及 jobs 为明确 mock。
- [Host 运行时 smoke](<../agent-collaboration/runtime-smoke.mjs>)使用已安装 Electron/Cordis/HostConnectionService，验证接口鉴权与资源清理，不调用真实模型。

未取得人工创建授权前，不自动创建用户会话或发送真实模型测试任务。
