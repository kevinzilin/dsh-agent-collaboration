# 原生 DSH ACP 适配器

**适配器已实现，生产启用仍需确认授权规则。** 用户启用步骤见[中文启用指南](<SETUP.md>)。

## v2：跟随项目，按任务选择模型、强度和权限

推荐[v2策略模板](<policy.v2.template.json>)：自动定位既有DSH，默认使用既有配置目录；不强制另建DSH_HOME/DSH_AGENTS_HOME、不复制认证。`workspacePolicy.mode:"explicit-cwd"` 可在一次授权后接受每次委派的显式工作区；也支持 `roots`/`exact`。不是自动读取编辑器窗口，Agent必须传真实目录。

Antigravity 和 Codex 的 `delegate_to_dsh` 都可在首轮或后续任务中直接传 `model`、`reasoningEffort`、`permissionMode`；底层执行器对应 `executionConfig:{model?, reasoningEffort?, permissionMode?}`。不发送任务时，可用 `dsh_session` 的 `config` 查看 `allowedSelections`，用 `configure` 在空闲时修改。旧 v1 仅支持模型与强度，不支持权限切换。

新会话直接配置指定组合，不先切到策略默认组合。单独指定强度时使用当前模型（新会话为默认模型）；更换模型不继承旧强度，如目标有强度选择器必须同时指定获批的档位。省略配置沿用已确认值，新会话才使用 `defaultSelection` 和 `defaultPermissionMode`。模型、强度和权限不参与会话身份；同一项目切换保留原 native ID，换项目不会重绑旧会话。指定配置参与 `requestId` 冲突检查，配置失败不自动换模型或重发。

实际权限通过[同Host控制扩展](<../../plugins/native-acp-control/README.md>)落实：仅本次ACP启动加载，父子进程私有fd3通道，调用原生permissionPresets和独占维护接口，读回沙箱/审批结果。**这是标准ACP之外的本地扩展**，不是伪造 `session/set_config_option`。标准ACP仍负责模型、强度和prompt。

Codex 入口用 `restrictForCodex(await resolveInstalledPolicy(policy))` 派生专用策略，不写回原文件，不接受 v1 或自定义启动。必须已授权 `read-only`，它也是新会话默认；只有原策略和启动允许列表都包含 `workspace-write` 才能切换到它。保留目录与模型选择，清空本次 ACP 额外 MCP 声明，启用独立 Agent 工具守卫并校验回执；不会修改其他入口。Windows 默认验证 `LOCALAPPDATA` 下的安装版；非标准路径需成对提供 `DSH_NODE_EXECUTABLE`、`DSH_INSTALL_DIR`。不要假设 Codex 的 MCP 进程继承 provider 环境变量，按需仅转发已核准名称。

协作任务准入与手动配置共享原子空闲检查，阻止accepted任务尚未进入原生执行时被改配置；规范化目录并识别旧路径别名，unknown不能绕过。v1策略不自动迁移或扩大授权。下文独立home和精确名单要求仅适用于旧v1显式启动模式。

本目录实现标准 ACP v1 的 NDJSON 控制客户端，不是 Codex/acpx 别名，也不是桌面会话桥接。使用安装版 DSH 的 `session/new`、`session/resume`、配置选项、prompt 完成响应和 close；不使用 `session/load`。客户端不需要另装 SDK；安装版 DSH 服务端自身使用 ACP SDK 1.4.0。

## 验证范围

- 已核查 DSH 和 dsh-acp **0.3.0-rc.1**，日期 2026-12-11。
- 真实隔离控制面验证：通过 Electron、`ELECTRON_RUN_AS_NODE=1` 和 ASAR CLI 入口完成初始化、创建、模型/强度设置、关闭、列出、进程重启、恢复同一原生 ID。没有发送 `session/prompt`、没有生成，stderr 为空。个人实机记录不随公开源码发布，可运行本目录 smoke 脚本复核。
- 测试使用全新的临时 DSH_HOME、DSH_AGENTS_HOME、用户和应用数据目录，未修改用户生产 profile、安装依赖或复制凭据。
- **生产配置尚未启用和验收**。v2不强制独立配置目录；实际沙箱、审批、工具与认证仍需验证。JSON 授权策略本身不能证明 OS 沙箱有效。
- 三轮任务、配置切换、取消和错误保护通过隔离测试，不代表已完成真实模型或浏览器验收。
- `session/resume` 恢复原生状态但不重播历史；公开历史从协作存储读取，不读取私有原生日志充当公开记录。

## 服务接口

```js
import { createDshAcpService } from './index.mjs';
const service = createDshAcpService({
  root: absoluteIndependentLedgerDirectory,
  trustedConfig: operatorOwnedConfiguration,
  // clientFactory 仅用于测试注入。
});
await service.ensure({ cwd, session, namespace: 'agy' });
await service.getConfig({ cwd, session });
await service.configure({ cwd, session, model: opaqueAdvertisedValue, reasoningEffort: 'high' });
await service.status({ cwd, session });
const result = await service.execute({
  backend: 'dsh', cwd, session, requestId, prompt, permissions: 'deny-all', timeout: 180,
  executionConfig: { model: opaqueAdvertisedValue, reasoningEffort: 'high' }, // 可选；v2 可同时传 permissionMode。
}, { signal, onEvent });
await service.cancel({ cwd, session }); // 仅取消本服务拥有的在途任务。
await service.close({ cwd, session });  // 退休标签，不隐式创建/恢复。
await service.dispose();              // 退出进程，保留可恢复身份。
```

`input.timeout` 是观察提示，不停止执行。异步 MCP 立即返回任务句柄；之后的等待超时不会取消任务。实际执行默认不限总时长，即 `trustedConfig.promptTimeoutMs:0`；操作者显式设置的正数执行期限、明确取消、服务退出或连接故障才会结束执行。控制类 RPC 独立使用 30 秒安全期限。硬执行期限到达后状态保守为 unknown，不伪称取消或完成。

`namespace` 默认 `agy`，不从 prompt 猜测。模型值来自 ACP 返回的精确值，不自行拼接 provider/model。允许范围与默认选择分离；已有历史的会话在空闲时可以切换允许的模型和强度。`off` 仅在策略明确批准且原生模型列出时可用；空字符串代表供应商默认，不是 `off`。没有强度选择器的模型不传强度。

`getConfig` 仅返回允许的模型/强度、当前配置和非秘密身份，不返回启动参数、环境或 MCP 声明。`status` 不启动/恢复会话；`close` 不为退休标签而新建/恢复会话。未知会话不能通过退休逃避结果核实。

执行结果使用协作执行器契约：

- 完成：`{status:'completed',text,answer,toolEvents,stopReason:'end_turn'}`。
- 已确认取消：`{status:'cancelled',cancellationConfirmed:true}`。
- 已提交但结果未确认时返回 `{status:'unknown',error:{code,message},answer:'',limitations:[safeReason]}`。仅记录可公开的错误码和固定说明。断连、RPC 拒绝或协议异常均不能据此重试，权限控制身份不匹配也保持未确认并阻塞原会话。

最后一段文本不等于完成；只有原生 prompt 响应返回且公开事件写入队列处理完毕才算完成。工具事件仅保留 ID、已知操作类型与生命周期状态；思考、工具原始参数/结果/标题、stderr、原始错误及未知更新类型不进入公开输出。

## 操作者策略配置

旧[v1模板](<policy.template.json>)保留兼容，推荐使用上文的v2。两者默认均未批准，需按[启用指南](<SETUP.md>)填写。下例仅说明v1字段，不是可直接运行的配置：

```js
{
  schemaVersion: 1,
  approved: false, // 完成独立环境和权限检查后才可批准。
  profileScope: 'dedicated-acp-deployment-1',
  policyRevision: 'reviewed-r1',
  allowedWorkspaces: ['<项目绝对路径>'],
  allowedSelections: [
    { model: '<ACP返回的精确模型值>', reasoningEffort: 'low' },
    { model: '<同一模型值>', reasoningEffort: 'high' }
  ],
  defaultSelection: { model: '<ACP返回的精确模型值>', reasoningEffort: 'low' },
  permissionPolicy: 'reject-all',
  mcpServers: [],
  launch: {
    executable: '<经验证的Node/Electron绝对路径>',
    args: ['<安装版CLI入口绝对路径>', '--profile', '<专用profile名称>'],
    cwd: '<工作目录绝对路径>',
    env: {
      ELECTRON_RUN_AS_NODE: '1', // 仅适用于已验证的Electron启动方式。
      DSH_HOME: '<独立DSH状态目录>',
      DSH_AGENTS_HOME: '<独立Agent目录>'
    }
  }
}
```

MCP 默认策略位置为 `%USERPROFILE%\.dsh\collaboration\acp-policy.json`，或由操作者设置绝对路径环境变量 `DSH_ACP_CONFIG`；普通工具输入不能指定策略路径。缺少配置返回 `DSH_ACP_CONFIG_REQUIRED`，不启动进程或退回桌面。DSH 运行版本只作诊断记录（`launch.runtimeVersion` / `versionNote`），不作为硬性拒绝条件；真实兼容性问题由对应的原生能力错误明确报告。

ACP 子进程的模型目录由本次启动的 `--patch` 供应商声明决定，与桌面 profile 相互独立。补丁仅接受 `llm-pi-ai` 的 `sub` 与 `strata-local`，`apiKeyEnv` 必须分别为 `SUB_API_KEY` 与 `STRATA_LOCAL_API_KEY`，不能引用其他供应商或启动环境变量。新增供应商或模型时同步修改补丁、策略 `allowedSelections` 与补丁哈希。目录里出现模型不等于认证或额度可用。

启动使用 executable+argv、`shell:false`。不自动复制外部模型凭据和 DSH profile 环境；只传基本系统路径、临时目录变量与明确的可信环境。创建和恢复时的 MCP 声明均来自策略白名单。普通任务不能传入命令、环境、MCP headers 或密钥。

当前客户端拒绝所有 ACP 审批请求：有 `reject_once` 则拒绝，否则取消。`permissions:'deny-all'` 只表示不从调用者授予审批权限，**不代表原生 profile 没有免审批工具**；真正的文件和命令限制由实际原生沙箱与工具实现落实；v2控制扩展设置并回读这些原生策略，不强制独立profile。

## 持久性与失败处理

- 恢复、配置、执行（含重复请求）和退休均核对身份、`schemaVersion` 和 `policyRevision`，即使 revision 相同也不能跨 v1/v2。契约冲突返回 `DSH_ACP_POLICY_CHANGED`，不会自动迁移、替换或退休旧会话。
- 新记录还绑定工作区规则、权限范围和默认权限、执行期限、MCP 白名单、启动入口、profile 与控制参数、DSH 状态目录和已验证供应商路由的摘要。增补模型或供应商、轮换供应商密钥、改变版本诊断不会使原会话失效；变更或移除既有补丁路由的协议或地址需要核实。执行前仍按当前 `allowedSelections` 检查，不会自动采用别的模型。
- 旧记录只有整份配置的哈希，无法单独还原旧安全契约。首次升级由操作者确认原授权未变；同身份、同 schema、同 revision 的记录在下次持久化时补记安全摘要。安全范围有变时必须主动调整 `policyRevision`，不能靠保留旧 revision 绕过核实。
- 原生会话使用跨进程独占锁和进程内操作保护；配置与执行不得竞态。不同标签可以独立工作。
- 发送前持久登记请求哈希。同 requestId 不重复发送；不同内容复用 requestId 会冲突。
- 提交后断线或未确认超时记 unknown，阻止继续；不自动重试、新建替代或回退桌面。
- 尚未绑定原生会话且确定没有执行的操作（如关闭不存在的标签）立即释放锁。只有能证明为本机已退出进程所有、且未标记保护的有效残留锁才可自动归档回收。回收锁不清除会话的 unknown 状态。
- 两步配置部分失败会保留实际确认的中间状态并阻止 prompt；重启/恢复不会自动清除失败。
- 退出时等待操作收尾，确认进程退出后才释放锁。原生进程退出未确认，或会话状态和 unknown 标记均未能写入时，保留受影响的锁并尝试写入 `fenced:true` 禁止自动回收；须人工核实。
- 公开事件有界：20,000 条、4 MiB 文本；写入失败或超过5秒的停滞标记观测缺口。字段过滤和常见凭据脱敏不等于完整秘密检测。

## 测试

```powershell
node --test integrations/dsh-acp/*.test.mjs
# 可选：真实安装版控制面验证，不发送prompt。
node integrations/dsh-acp/installed-control-smoke.mjs $env:DSH_NODE_EXECUTABLE $env:DSH_INSTALL_DIR
```

测试创建隔离临时状态，使用注入协议端或测试stdin/stdout进程。[控制面脚本](<installed-control-smoke.mjs>)将脱敏证据留在其新建临时目录中，不创建或批准生产配置。
