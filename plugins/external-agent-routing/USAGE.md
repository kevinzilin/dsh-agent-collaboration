# 外部子代理：逐次选择模型与推理强度

本机安装 DSH 0.3.0-rc.1，2026-12-09 验证。

## 会话用法

直接告诉主代理：

- 用 Codex 的 gpt-6.2-sol，推理强度 low，检查这段代码。
- 用 Antigravity 的 Gemini 4 Neon，推理强度 xhigh，分析这个设计。
- 用 Antigravity 的 Gemini 4 Carbon，推理强度 high，完成任务。

默认使用[持久会话](../persistent-agents/USAGE.md)：主代理通过 `external_subagent_send`指定 `backend` 为 `codex` 或 `antigravity`，两者均支持 `model` 和 `reasoning_effort`。追问时复用原会话，省略两项即沿用原选择，不自动继承主对话模型。

仅当明确要求一次性委派时，才把这两个参数传给本包的 `subagent_codex` / `subagent_antigravity`。参数只作用于该次委派，不改账号或全局默认。不指定则沿用原生有效配置。

准确模型列表通过 `list_external_agent_models({backend:"antigravity"})` 或 `{backend:"codex"}` 查询；指定 `model` 可取得该模型的强度选项。查询会创建并关闭临时后端会话，但不发送生成提示词，不等于配额检查。

## Gemini 主力模型

以本机 Antigravity ACP 1.5.26 切换模型后返回的实时选项为准：

| model | reasoning_effort |
|---|---|
| gemini-4-neon | low / medium / high / xhigh |
| gemini-4-carbon | low / medium / high |
| gemini-4-hydrogen | low / medium / high / xhigh |
| gemini-pro-orchestrator-neon | 不提供独立强度选项，省略该参数 |
| gemini-pro-orchestrator | 不提供独立强度选项，省略该参数 |
| gemini-pro-orchestrator-argon | 不提供独立强度选项，省略该参数 |

没有将 Sonnet 限制作为 Gemini 的白名单，没有修改默认 Gemini。因用户说明 Gemini 额度耗尽，本轮 Gemini 仅无生成查询。Claude Sonnet 5.5 (`claude-sonnet-5-5`, low/medium/high) 仅用于一次 medium 强度的生成冒烟测试，成功返回 ROUTE-SONNET-MEDIUM-OK。

## Codex

gpt-6.2-sol 当前公布 low / medium / high / xhigh / max / ultra。其他模型须逐个查询，不假设选项完全相同。

## 一次性委派的错误与生命周期

- 先选择模型，再依据它的新选项校验强度；确认后才发送任务。
- 不支持的值直接报错，无自动降级、换模型或重试。
- 返回内容带协议确认的 model / reasoning_effort 标记，不依赖模型自报身份。
- 只累计当前任务的公开回复。公开文本超过 2 MiB 时报告错误并标明结果不完整，正常结束却没有公开正文时也会报错。Codex 收到的斜杠开头任务按普通文本处理。
- 独立一次性子代理，不支持追问。30 分钟单次任务上限。
- 一次性 `subagent_codex` 在模型和推理强度选择完成后，向同一临时会话设置并回读原生 `read-only`。未确认时不发送任务。可在原生沙箱中运行受限只读命令，拒绝额外审批。需要修改项目时请走已授权的持久委派。
- 一次性 `subagent_antigravity` 沿用原有审批设置，默认拒绝交互式审批。
- 受托 Codex 在子进程内禁用 node_repl、openaiDeveloperDocs 和本项目的 dsh MCP，避免反向委派；启动器不改用户原生配置。
- 本地链接包请保留目录。旧工具行已禁用，不要和本包同时启用，避免同名注册冲突。
- 当前失败提示未细分配额/网络/超时；出现失败不应自动换模型或连续重试。
- 取消或超时时，对已发出的任务尝试发送 `session/cancel`，再由 EOF 和宿主清理进程。收到取消请求不代表后端已确认停止。
- 本包使用本机绝对路径，不是可直接搬到其他电脑的通用包。

## 检验范围

14 项协议单元测试通过；真实 DSH 工具注册、无生成查询与配置切换均已验证。Sonnet medium 小文本生成成功。Codex gpt-6.2-sol + low 的首次测试长时间未返回并被终止；后续独立测试 agent-6 成功返回 CODEX-EXPLICIT-LOW-VERIFIED，用户主动发起的 agent-7 也成功返回“你好。”，两次输出均带协议确认的 model=gpt-6.2-sol、reasoning_effort=low，因此该组合的端到端生成现已验证通过。但测试间响应时延有波动，不代表长任务稳定性已验证。没有自动换模型或降低推理强度。未验证长时间工具执行、复杂文件修改。插件元数据已检查，未做浏览器视觉验证。
