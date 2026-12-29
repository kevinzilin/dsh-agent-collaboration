# 原生 DSH ACP：启用与日常使用

## 部署状态与日常修改

这是源码发布，不附带作者的生产策略、供应商地址、凭据引用或运行记录。首次使用必须按下文自行确认授权范围并配置模型。

- 首轮与后续任务：在 Antigravity 或 Codex 指定模型、强度和权限，Agent 用 `delegate_to_dsh` 的 `model`、`reasoningEffort`、`permissionMode` 在发送前配置。省略时沿用已有值，新会话才使用默认值。只改配置、不发送任务时用 `dsh_session` 的 `configure`，会话须空闲，历史保留。
- 从 `dsh_session` 的 `config` 读取 `allowedSelections`，使用完整的原生模型 ID。切到有强度选择器的模型时须同时传已授权且该模型公布的强度，包括明确支持的 `off`；只传强度则修改当前模型（新会话为默认模型）。不支持强度的模型不传强度。
- 新会话默认模型使用策略的 `defaultSelection`。MCP 入口在原生允许时优先 `read-only`，不写回 `defaultPermissionMode`。桌面新增模型仍须满足 `allowedSelections`。项目授权详见[权限迁移](../../docs/project-access.md)。
- 安装版模板选择 `"providerPatch": "desktop"`。由操作者在 v2 策略的 `runtime` 中启用，替换此前的固定文件引用。只读取 `DSH_HOME/profiles/desktop/cordis.patch.yml` 中直接声明的单个 `llm-pi-ai.config.providers`。需使用安装版自带的 YAML 解析器。不会启动桌面插件、调用模型或导出凭据。此模式适用于桌面层直接管理供应商的安装，不合成其他插件和动态表达式。使用全局共享层管理模型时省略 `providerPatch`，不要同时设置两个来源。
- 使用原生凭据服务。仅允许 `sub` 引用 `SUB_API_KEY`、`strata-local` 引用 `STRATA_LOCAL_API_KEY`。只转发已声明且存在的专用变量，不接受明文密钥、headers 或启动控制变量。供应商与模型的 `compat` 仅允许 `supportsDeveloperRole` 和 `maxTokensField`。独立管理固定声明的环境仍可显式选择校验摘要的 `{path,sha256}`。
- 两端 MCP 在创建 ACP 服务时载入配置。供应商配置改变后，存量服务会拒绝新派发；待任务空闲后重连 Codex 和 Antigravity 的协作 MCP。仅改界面设置无需重连。路由变化会阻止绑定旧地址的会话继续发送。保留原会话和锁，先核实旧任务与服务归属。不得自动改写身份、重放上下文或换会话再发。没有其他策略引用旧固定文件后才可移除它。
- `node integrations/dsh-acp/desktop-provider-smoke.mjs` 使用临时目录和合成供应商配置，在安装版 ACP 上验证两次独立启动、只读权限、模型及推理强度，不提交提示词。认证失败只依赖相同会话本轮的原生结构化错误。未确认的执行仍需核对原任务。
- 运行入口：[Antigravity MCP](<../antigravity-codex-mcp/server.mjs>)、[Codex MCP](<../codex-dsh-mcp/server.mjs>)。Codex 要求安装版 v2 策略，默认只读，至多允许获批的工作区写入。移动克隆目录前需同步 MCP 启动路径与本地策略中的路径。

## 不需要提前固定项目目录

启用时只配置**授权规则和默认值**。之后每次任务都可以指定项目与权限：

- **目录**：Antigravity 传入当前工作区的真实绝对路径，也可用你明确指定的目录。不能拿 MCP 启动目录代替。
- **权限**：任务可选择已授权的 `read-only`（只读）或 `workspace-write`（还需单独的项目 `develop` 授权）；两个入站 MCP 均不支持 `full`。旧 v1 不能核验原生隔离，不再通过 MCP 执行生成。
- **会话**：同项目继续原会话，切换项目使用对应项目的会话；空闲时可修改模型、强度和权限，不丢历史。正在运行或结果未知时不能修改。

正常使用直接说：“使用 DSH 检查当前项目，只读”，或“继续刚才的任务，允许修改工作区”。工具参数由 Agent 管理。

## 启用时做什么

1. **一次确认授权范围**：是否允许跟随 Antigravity 每次传入的工作区；允许哪些权限模式、默认用哪种；允许的模型/强度与默认组合。
2. **自动使用本机 DSH**：集成核验现有安装并启动 ACP 模式，不重新安装。默认使用既有 DSH 配置目录，不复制密钥；独立隔离环境是可选项，不是强制要求。
3. **保存策略并重连**：由操作者根据确认结果填写[v2 策略模板](<policy.v2.template.json>)，保存到 `%USERPROFILE%\.dsh\collaboration\acp-policy.json`。等当前任务结束后重连 Antigravity MCP，先做无生成的配置检查，再做简短真实任务验收。

模板保持 `approved:false`，不会自动开放权限。`allowedSelections` 与 `defaultSelection` 需填写 ACP 实际返回的模型值；模型出现在目录里不代表认证或额度可用。

## 工作区授权规则

| 规则 | 含义 |
|---|---|
| `explicit-cwd` | 一次授权后，每次由 Antigravity 明确传入现有项目目录，不需逐个登记。不是自动检测编辑器窗口；调用方必须提供真实工作区。 |
| `roots` | 只允许某些根目录及其子目录；`paths` 填根目录列表。 |
| `exact` | 只允许明确列出的目录；保留给需要严格名单的场景。 |

系统会解析目录联接/符号链接，按真实目录校验；同目录别名不能绕过正在运行或未知任务的保护。旧 v1 策略仍保持精确名单，不自动扩大授权。

## 权限如何真正生效

原生 ACP 的当前标准接口只提供模型与强度配置，不能直接切换权限。因此本集成附带一个**很薄的 DSH 同进程控制扩展**，通过父子进程私有管道调用 DSH 原生权限预设服务，并回读真实沙箱/审批设置。不是在 prompt 中写一句“请只读”，也不修改 DSH 安装文件。

| 模式 | 原生沙箱 | 原生审批策略 |
|---|---|---|
| `read-only` | 只读 | ask |
| `workspace-write` | 工作区内可写 | ask |
| `danger-full-access` | 不受文件沙箱限制 | never；必须单独明确授权，模板不包含 |

当前客户端仍拒绝 ACP 审批请求，所以 ask 不会自动获得越权许可。选择 workspace-write 不代表任意目录或任意系统操作均获批准。底层操作系统沙箱可用性还需真实环境验收。

权限修改只影响该会话未来工具调用，不声称能撤回已启动进程的权限。存在活动/未确认子任务、后台任务或排队输入时拒绝切换。默认权限只用于新会话；后续省略该参数会保留现有权限。

## 程序、配置和桌面会话的区别

- 程序是现有 DSH 本体；ACP 以另一个进程运行，不接管当前桌面进程。
- `runtime.mode:"installed"` 自动定位已安装程序。默认使用 `DSH_HOME` 或用户目录下 `.dsh`；需要隔离时可选填 `runtime.dshHome`/`agentsHome`。
- 认证由 DSH 自己读取，不复制认证文件。桌面 profile 专属模型配置不保证自动出现在 ACP profile 中，须以 ACP 实际目录为准。
- 同进程扩展只通过本次启动的 `--patch` 加载，不安装到桌面 profile、不重载桌面桥接。
- Windows 原生 ACP 启动时，协作服务按顺序核验系统安装的 PowerShell 7、Microsoft Store 的 PowerShell 别名和系统 Windows PowerShell。启动器通过子进程专用的 `DSH_ACP_PWSH_PATH` 将绝对路径传给 `pwsh-sandbox` 的 `pwshPath`，无需手工设置环境变量。项目工具的 `PATH` 保持原样。没有可信候选时返回 `DSH_ACP_LAUNCH_FAILED`，请检查系统安装或 Store 别名。
- 更新启动器后，等在途任务完成，再重连发起端的协作 MCP。常驻进程可能保留旧启动逻辑。无需更改项目授权或重建会话。
- 当前适配核验的是 DSH `0.3.0-rc.1`，但版本不作为硬门禁：实际运行版本记录在 `launch.runtimeVersion`，`expectedVersion` 不一致时只附加 `versionNote`。若权限控制契约真的不兼容，对应原生操作会返回明确的 `DSH_ACP_CONTROL_*` / 能力错误，由操作者决定是否修复，而不是被预先拒绝。

## 时间、变更与保留边界

观察等待超时不会取消执行；`promptTimeoutMs:0` 默认不设总执行期限。整个 MCP 进程退出仍可能中断执行，因此应在任务结束后重连。

策略文件由操作者管理，普通任务不能传入 argv、环境变量、策略路径或自行扩大授权。修改工作区规则、权限范围或默认权限、执行期限、MCP 白名单、启动身份、DSH 状态目录或已有供应商端点时，应更新 `policyRevision` 并核实旧会话。即使保留 revision，不同 `schemaVersion` 或与已记录安全摘要不符的策略也不能恢复或退休旧会话。旧记录没有分项摘要，升级时先核实原授权，同版本首次正常写入后补记摘要。不能删记录、清锁或换标签绕过 unknown。

控制面实机脚本可验证创建、权限修改与回读、拒绝未授权完全访问、重启恢复及已有历史继续配置，默认不调用模型。个人实机证据不随源码发布。Windows私有管道使用overlapped解决读写阻塞；组件测试与权限回读不代替真实模型、文件沙箱和双端GUI验收。
