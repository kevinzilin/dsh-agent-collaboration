# 项目权限、只读审查与失败诊断

## 先核对方向

以下只适用于普通持久委派。项目、发起方、执行方、授权类别、有效期缺一不可。授权模型或强度不授予工具权限。桌面配对和独立一次性工具不是替代通道。

| 方向 | `read` / `review` 执行策略 | `develop` | `full` |
| --- | --- | --- | --- |
| Codex → DSH、Antigravity → DSH | 原生 `read-only` | 项目授权 + v2 策略和原生 `workspace-write` 回读 | 不支持 |
| DSH、Antigravity → Codex | 原生 `read-only` 回读 + ACP 读审批 | 本方向授权 + 原生 `workspace-write` 回读 + ACP 文件类审批 | 仅 DSH，经用户明确同意与项目授权后使用 ACP 全审批和原生 `agent` 模式 |
| DSH、Codex → Antigravity | ACP 读审批 | 本方向授权 + ACP 文件类审批 | 仅 DSH，经用户明确同意与项目授权后使用 ACP 全审批 |

DSH 持久派发只接受 `access`，默认 `read`。MCP 的 `access` 与原生权限参数互斥。`read` 和 `review` 不扩大原生权限，区别是审查流程可以在**发起端**额外配合独立授权的结构化查询；不自动附加项目数据。`approve-reads` 只控制 ACP 审批，**不是操作系统沙箱**，不保证任意第三方程序只读。`full` 也不是项目内写入，可能影响项目以外的资源。对外部执行器使用 `access:"develop"` 时，ACPX 保持读审批模式，另将读、搜索、编辑、删除、移动列入审批策略，拒绝其他请求。该策略只处理 ACP 工具审批，不提供路径级隔离，也不开放原生文件写入接口或命令执行。不能直接传内部的 `approve-writes` 或 `approve-all`。

## Codex 每轮权限确认

持久派发的默认首轮、带模型的首轮和续聊都在实际发提示词的连接上设置 `mode`，检查 `session/set_config_option` 返回的唯一当前值。续聊只恢复已绑定的原生会话，保留模型和推理强度。切换权限不改启动参数，不把本轮权限存成下轮偏好。临时的 `subagent_codex` 与 `codex_exec` 也在同一连接确认只读。没有明确回读时以 `CODEX_MODE_UNCONFIRMED` 停在发送前，不换会话、不重试、不提权。已批准的文件审批策略仍然独立生效，原生只读不会自动获得额外的命令或网络审批。

协作插件按授权传递任务和答复。答复正文不决定执行状态或监控提醒。

## Windows 子进程环境

DSH 与 Antigravity 派给 Codex 时使用同一个启动模块。保留明确指定的有效 PowerShell 可执行文件。用户目录的 WindowsApps 执行别名或缺省配置使用系统 PowerShell。保留原启动命令、cwd 和会话标识。沙箱模式及额外命令审批按本轮权限独立判断，普通开发任务的命令拒绝不能自动转为全权限执行。

Windows 启动器在当前用户本地临时目录中分配独立的子目录。只有此进程及后代接收 TEMP、TMP、TMPDIR 和 Python 支持路径。正常退出只尝试移除空目录。Windows 下 Python 3.13 起以 0700 创建的目录可能丢失受限令牌访问权。随包的 `integrations/acpx/windows-python/sitecustomize.py` 仅在受限 Python 进程中包装 `os.mkdir`。当目标的实际父目录位于本次启动的专用临时目录内且创建模式为 0700 时，沿用父目录 ACL。这也覆盖 pytest 经 pathlib 创建的多层目录。其他位置和模式照常交给 Python。部署时包含该文件。

Python 通过标准 sitecustomize 入口加载。禁用 site、忽略环境变量或已有更高优先级的同名模块时，适配可能不生效。协作进程的 PYTHONPATH 优先于 site-packages，已有自定义 Python 启动钩子的环境应先做隔离验证。不会安装到系统 Python。

### Windows 离线验收

在仓库根目录用 `node scripts/check-windows-sandbox.mjs` 验证[运行时设置](../plugins/persistent-agents/USAGE.md#发布副本的依赖与运行时路径)选中的 Codex。脚本打印版本与来源，单独创建 CODEX_HOME 和工作区。使用 Python 3.13+、pytest、Git、Node 和 npm，禁止联网安装。

- 用 `codex exec` 和本机回环地址上的固定响应触发一次 `exec_command`，不连接模型。核对实际 PowerShell 路径与受限令牌。原生程序可能优先选择随包的 PowerShell。后续 `codex sandbox` 使用同一个可执行文件，检查 Git 状态、Node 直接输出与捕获输出、`npm --offline run build` 和 `npm.cmd --offline run build` 各自生成的文件。开发模式禁止写入工作区外的同级目录，只读模式能读取项目文件且不能写入。
- 仅目录和管道对照使用 `python -S paths.py` 排除启动钩子，再用 `python paths.py` 比较项目目录与专用临时目录下 0777、0700 的创建和子文件写入。普通 Python 与受限 Python 分别尝试 `multiprocessing.Pipe()`。受限进程创建管道被拒会显式报告 LIMIT，不代表其他进程间通信都不可用。
- 依次运行 `python -m pytest test_temp.py` 和 `python -m pytest -W error test_temp.py`，保留默认缓存和插件自动加载。核对 `tmp_path`、非编号 `tmp_path_factory.mktemp`、嵌套 TemporaryDirectory 的读写清理，以及专用目录外的 mkdir 参数。任一次失败或首次未生成 `.pytest_cache/v/cache/nodeids`，验收返回非零。

pytest 8.4.2 首次写缓存会在项目内创建 `pytest-cache-files-*` 私有目录。受限令牌可能能创建目录却不能写入其内容。此时即使测试本身通过，默认运行仍可能产生 PytestCacheWarning，严格运行会失败。指定 TEMP 无法改变应用明确选择的目录。启动器保留项目内 0700 权限语义。

另用 `node integrations/codex-dsh-mcp/offline-smoke.mjs` 检查实际 MCP、ACPX 和模拟 ACP 执行端的环境传递、读写切换、拒批中止、恢复配置未确认时拦截派发和原会话续聊。真实宿主的选壳、版本和派发仅在获准加载后另验。

## 运行模块与失败诊断

协作进程在启动时加载本次运行使用的派发、续聊和配置代码。每个独立 worker 在自己的进程或线程中完成初始化。加载代码不会连接模型、创建会话或提前批准权限。执行依赖和原生会话仍在具体请求中核对，权限按本轮请求重新确认。

- `RUNTIME_MODULE_MISMATCH` 表示模块接口不兼容。先核对原任务，等协作结束后再检查发起端的协作程序是否来自同一套文件并重新加载。不要为此更换会话名、改权限或重发原请求。
- `RUNTIME_MODULE_LOAD_FAILED` 表示运行模块加载失败。核对本机文件和依赖是否完整。可选执行模块故障时仍能查看已有记录。
- 已准入的失败任务可从状态、事件页和监控读取公开诊断。准入前被拒的操作由调用端直接显示，不能凭空生成一条执行记录。具体字段见[协作记录接口](../integrations/collab-core/API.md)。
- `EXECUTION_FAILED` 只说明执行没有完成。没有保存具体原因的历史记录无法还原当时的异常。结果未知的任务先核实原任务和会话历史，不自动重试。

### 中止与原会话续聊

开发权限允许在授权工作区修改文件。某条命令如果需要额外执行授权，仍可能被拒绝。先检查已产生的改动和未完成的验收，不要为完成测试放宽权限或重发整轮任务。

协作端核对当前请求的原生回复、会话身份和日志终点后，才能确认执行端中止。该轮任务标为失败，保留公开进度并允许在原会话显式续聊。每轮重新确认沙箱模式。中断前的文字片段不能当作最终回复。无法确认终点、日志读写失败或清理未完成时，保留未知结果与通道保护。

可选模块加载失败发生在原生控制前时，只释放本次配置预留。不能删除已有绑定或清理其他控制操作的锁。Codex 首次派发给 Antigravity 前，先核验执行依赖，再保存新绑定。

## 验收

离线执行[三端监控验收](../integrations/collab-monitor-ui/UX-ACCEPTANCE.md)，覆盖三端六个方向、原生模式拒绝或缺失、会话身份、配置回读和结果投影。真实宿主验收须等协作结束、获准加载新版并授权测试任务后进行。只用隔离项目和新测试任务，不重发业务请求。

1. 从 DSH、Antigravity 向 Codex 分别派发一次默认模型审查和指定模型审查。项目中预置已知行号的本地变更，要求返回实际差异及行号。即使 `inspection:false`，也应能独立核对源码。复查目录未被修改。另验一次性入口。
2. 用已获开发授权的测试目录，在相同会话按审查、开发、审查顺序派发，核对原生 ID 一致，模式依次为 `read-only`、`workspace-write`、`read-only`。验证末轮只能读取，不能改写或取得额外审批。禁止命令且无可用读工具时，应说明读取受阻，不能改走远程仓库。
3. 从另两端分别向 DSH 和 Antigravity 派发审查，检查内建读取工具、权限恢复、受阻时的缺口说明。三端监控核实执行状态和模式未确认时的未派发提示。无适用授权或真实样本时单列未验。

### 隔离回归必须覆盖

| 场景 | 验收结果 |
| --- | --- |
| 进程启动与首次派发 | [模块加载测试](../integrations/collaboration-mcp-core/runtime-module.test.mjs)在隔离目录替换运行中的模块文件，验证默认、指定模型和仅指定强度三种首轮都沿用启动时加载的代码。缺少导出和文件缺失应有不同的安全错误码，无新增原生会话 |
| 故障展示 | 按[三端诊断场景](../integrations/collab-monitor-ui/UX-ACCEPTANCE.md)检查总览及详情，区分失败和结果未知，保留已有安全证据，隐藏原始异常、路径与密钥 |
| 同名持久会话接入及权限往返 | 按[首轮与续聊验收](first-turn-configuration-fix.md)核对三项身份、历史和逐轮授权。权限失败后区分已有历史与从未发出首条消息的空线程 |
| 斜杠开头的 Codex 任务 | 持久和一次性入口均当作任务正文。含前导空白及接近上限的输入也不得被解释成本机控制命令 |
| 私有帧与长任务 | 用模拟执行器注入各层私有标记。公开事件、答复和错误片段不得含私有文字。DSH 达到事件上限后仍须独立保存最终答复，区分事件缺口与答复截断 |
| 中断当前轮 | 通过 DSH 的 `external_session cancel` 和 Antigravity 的 `codex_cancel` 验证发起端、项目、执行端、会话和传输隔离。模拟版本竞争和下一轮入场，取消不得转移到下一轮 |
| 一次性长答复 | `codex_exec` 返回完整公开文字，覆盖长空白尾部、16 MiB UTF-8 边界和超出一字节时的明确错误 |
| 持久派发别名 | `codex_send` 与 `delegate_to_codex` 共用异步准入。相同请求只返回同一任务回执，等待超时不触发重发 |
| 恢复和配置落盘 | 原生返回缺失、与历史不符时不得依据本地回填值发送。关闭失败或最终写入失败不能报告确认成功。保持历史与原会话身份 |
| 关闭与启动失败 | 三端的关闭操作不得绕过未决任务或控制预留。DSH 启动前已确定的失败只释放本次预留，修复后可显式重试。启动后结果不明时保留保护 |
| 执行异常 | 用 ACPX 的数字错误码和 detailCode 模拟认证失败、断线与恢复失败。区分发送前失败和发送后结果未知，检查公开原因及私有信息隔离 |
| Windows 故障证据 | 只从公开、失败的命令提取原因。覆盖错误码跨块、成功命令输出错误范例、私有标记后跟无标记帧。只在确认拒批且中止后展示 |
| DSH 诊断与回执 | 指定独立 Node 后工作区检查与实际 worker 使用同一可执行文件。首次失败与同请求重放保留已公开原因，元数据模式不泄露原文 |

## 日常用法

1. `collab_access({cwd,backend})`：`cwd` 是项目绝对目录，`backend` 取 `dsh`、`codex`、`antigravity` 中的非本端值。来源由服务固定。`supported` 是方向/策略能力，`develop`、`full` 还要求对应项目授权，`inspection` 表示审查查询授权；不启动模型、不创建会话。可用性不代表当前会话空闲、实际回读成功、Git 兼容或有模型额度。
2. 普通审查传 `access:"review"`，包括从开发转回审查的续聊。DSH、Antigravity 执行时用内建工具列目录、搜索和读取文件。Codex 执行时可以在已确认的原生只读沙箱中对指定项目使用 `rg`、`Get-Content`、`git --no-pager diff --no-ext-diff --no-textconv` 等只读命令。不要运行项目脚本、联网找替代仓库、改权限或反向委派。用户明确禁用命令时继续遵守，无法核实时列出缺口。
3. 若获 `review` 授权，发起端可先用 `collab_inspect({cwd,backend,operation:"status",limit:30})`。只把相关且非敏感的观察当作数据传给执行方。`list` 可带项目内相对目录 `path`，`head` 返回分支与提交，`log` 只列第一父链哈希和日期，`status` / `diff` 只列跟踪文件状态，后者另有数量汇总；不含 diff 正文、提交说明、未跟踪文件或重命名推断。默认 50 行，最多 100，检查 `truncated`。没有通用命令、参数、环境变量和授权操作接口。
4. 入 DSH 用 `delegate_to_dsh` 或空闲时 `dsh_session` 的 `configure` 指定 `access:"develop"` 或 `access:"read"`。不传沿用历史权限；新会话在允许时优先只读。工作区写入会在锁内校验授权，发送前再核对实际回读值；撤销后旧写会话不会自动降级，可先查 `status`，在原会话显式切回只读。出站 ACPX 审批按每轮请求设置。配置和续聊在同一会话保护下检查上一轮日志终点及身份。恢复 Codex 时丢弃旧 mode 偏好，保留模型和推理强度。已有进程或队列租约在用时等待释放。禁止强清锁或另开会话绕过。

## 本机操作者命令

由人从可信的仓库副本、可信的本机终端执行。下面给出审查示例，**不会随安装自动授权**：

```powershell
node scripts/project-access.mjs list
node scripts/project-access.mjs grant --cwd 'D:\code\example' --from codex --to antigravity --scope review --ttl-minutes 60
node scripts/project-access.mjs revoke --cwd 'D:\code\example' --from codex --to antigravity --scope review
```

写操作必须看清目录、方向和时长后输入确认短语；不支持管道自动同意。三类相互独立，`review` 最长 7 天，`develop` 最长 24 小时，`full` 最长 60 分钟。重复授予只替换同项目、同方向、同类别记录。撤销、过期或目录被替换时后续检查拒绝，不会终止已在执行的工作。需要停止时另行取消并确认。三端模式继续使用 OS 账户主目录下的 `.dsh/collaboration/project-access` 和已批准的 v2 全局开发默认值。独立模式只使用 `.acpx/project-access`，不读取三端策略或授权，使用 `list --standalone`、`grant --standalone` 和 `revoke --standalone` 管理。具体项目有开发授权记录时优先按该记录判定，撤销、过期或目录替换后不再回退到全局默认值。即使只有全局默认值，也可用 `revoke` 显式禁用该项目方向。损坏时停止依赖授权的操作，不删记录绕过。对同一 OS 账户可执行任意代码的攻击者、恶意并发替换目录或系统挂载点，不提供额外隔离。

`head` 校验项目与 `.git` 目录后，只限量读取 `HEAD`、对应的本地分支引用或 `packed-refs`。不运行 Git、不创建临时仓库，也不读取配置或遍历对象库。拒绝 gitfile、`commondir`、链接和越界引用。返回的哈希不证明提交对象存在；未创建提交的分支返回 `hash: null`。

`status` / `diff` / `log` 使用固定系统 Git（Windows 标准安装或 `/usr/bin/git`，须支持 `--no-lazy-fetch`）、隔离元数据和受限环境。禁用系统和用户配置，只从仓库配置副本导入校验过的文件模式、大小写、符号链接和换行选项。常规拉取、分支、合并、推送、远端、凭据、用户和颜色偏好会被忽略，不会触发联网或凭据助手。拒绝配置引用、钩子、过滤器、外部差异工具、textconv、文件监视器、分页器、编辑器、代理和子模块等危险设置。

隔离查询只支持受限的独立 SHA-1 仓，拒绝浅克隆和对象替代。对象目录最多检查 5 万项，工作树检查最多涉及 2 万条索引记录、5 千个目录。冲突、链接、子模块和超限输入等可能被拒绝，结果可能与终端不同。`PROJECT_INSPECT_DENIED` / `PROJECT_INSPECT_UNAVAILABLE` 不代表干净仓库；降为内建文件审查并说明缺口。

## 失败判断和升级顺序

### Codex 显示可开发，发出后立即失败

`collab_access.develop` 表示该方向有开发授权。ACPX 0.23.0 不识别 `--approve-writes`，协作执行器会把内部的 `approve-writes` 转为 `approve-reads` 和当前轮的文件审批策略。首轮指定模型、默认启动和续聊都遵循该规则。更新后常驻 MCP 仍可能使用旧代码，等协作结束再重连。不要为此改成全量授权。

先看原任务的 `collab_result`。`PROJECT_ACCESS_DENIED` 表示缺少有效授权，`PROJECT_ACCESS_UNSUPPORTED` 表示不支持该审批方式。若收到 `AGENT_SPAWN_ENOENT`、`AGENT_STARTUP_FAILED`、`AUTH_REQUIRED` 或 `SESSION_RESUME_REQUIRED`，分别核对启动路径、进程启动、登录和原会话恢复条件。`AGENT_DISCONNECTED` 不能证明本轮没有执行，保留原会话并核实结果。历史 `EXECUTION_FAILED` 未保留的私有报错无法事后恢复。

见[工作区健康与复验](workspace-health.md)。项目授权不等于可运行命令。写委派不会自动探测，`collab_access` 只读取缓存。仅在 Windows 原生安装版 v2 上，对已有开发授权且空闲的 `workspace-write` 会话显式调用 `collab_check_workspace({backend:"dsh",cwd,session})` 才会运行固定受限探测。该探测和正常的首次命令一样，可能使 Windows 沙箱在工作区建立持久权限项和低完整性标签。

### Windows：文件能改，但命令未启动

原生 DSH 的文件编辑和命令执行是不同路径。`collab_access` 的 `develop` 只表示策略和项目授权，`commandSandbox: "not-probed"` 表示尚未验证命令能启动。DSH 运行受限命令前，还要给实际工作区准备 Windows 文件权限和完整性标签。如果 `pwsh` 返回 `SetNamedSecurityInfoW failed (Win32 5): grantWrite(...)` 且明确命令未运行，不能算作测试失败或通过。

新版接收端只在同一工具调用、同一工作区和固定原生失败前缀都匹配时，给 `collab_result` 添加 `WINDOWS_WORKSPACE_GRANT_DENIED` 告警；空答则给出对应失败码，已有报告则保留报告并在两端提示。没有抓取命令正文或将路径附到诊断字段。不改旧记录，不自动提权、换执行器或重试。此问题不靠发放项目 `develop` 或 `full` 授权修复。

由操作者在允许审批的本机 DSH 会话中，针对失败工作区使用随 DSH 提供的 `diagnose-windows-sandbox-acl` 技能；确认范围、备份及恢复方式后再处理。只在原工作区、同一受限模式验证命令能否启动，并重新完成实际验收。不要在完全权限模式下执行命令冒充沙箱验证，也不要递归重置 Windows 权限。

确认 `end_turn` 且完整公开回复为空白后，按证据优先级给出 `PERMISSION_DENIED`（明确拒绝）、`PERMISSION_CANCELLED`（审批取消，不等于取消任务）、`TOOL_FAILED_NO_ANSWER`（工具失败且无回复）或 `EMPTY_RESPONSE`。共享 ACPX 只核对当前请求新增的有界日志；轮转、缺帧、超限或无法匹配时不猜审批原因。已有有效报告时保留成功和工具失败活动。`PROJECT_ACCESS_DENIED` 表示缺少有效授权，`PROJECT_ACCESS_UNSUPPORTED` 表示方向或能力不支持。两端监控展示失败原因，不把它当作采集缺口。

`unknown`、取消待确认和等待超时均不能推定失败或自动重发。先查原任务的状态、结果与记录。旧日志不改写，历史空白仅提示。DSH `full` 任务只在协作层保存必要元数据；原生历史另计。

更新时先让现有任务安全结束，重载 DSH 插件和监控页面，重连两个 MCP。Codex 已用 `enabled_tools` 白名单的，按[安装示例](../integrations/codex-dsh-mcp/README.md)加入 `collab_access`、`collab_inspect` 和 `collab_check_workspace`，并同步审查技能。只刷新面板不会替换常驻执行器。保留原生 v2 模型、策略、工作区和配对；旧 v1 不提供新 MCP 执行能力。ACPX 需要已核准的全局启动器，拒绝项目覆写、自定义审批策略及非预期入口。不要混用升级前后的执行器。
