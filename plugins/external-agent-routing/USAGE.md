# 外部子代理：逐次选择模型与推理强度

本机安装 DSH 0.2.2-rc.5，2026-12-09 验证。

## 会话用法

直接告诉主代理：

- 用 Codex 的 gpt-6.2-sol，推理强度 low，检查这段代码。
- 用 Antigravity 的 Gemini 4 Neon，推理强度 xhigh，分析这个设计。
- 用 Antigravity 的 Gemini 4 Carbon，推理强度 high，完成任务。

主代理将参数传给 `subagent_codex` / `subagent_antigravity` 的 `model` 和 `reasoning_effort`。参数只作用于该次委派，不改账号或全局默认。不指定则沿用原生有效配置；不是自动继承主对话模型。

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

## 错误与生命周期

- 先选择模型，再依据它的新选项校验强度；确认后才发送任务。
- 不支持的值直接报错，无自动降级、换模型或重试。
- 返回内容带协议确认的 model / reasoning_effort 标记，不依赖模型自报身份。
- 独立一次性子代理，不支持追问。30 分钟单次任务上限。
- 保留原有权限策略：Codex 拒绝交互式申请；Antigravity 自动批准。不是新增安全沙箱。
- Codex 仍以子进程覆盖禁用 node_repl 和 openaiDeveloperDocs，未改用户原生配置。
- 本地链接包请保留目录。旧工具行已禁用，不要和本包同时启用，避免同名注册冲突。
- 当前失败提示未细分配额/网络/超时；出现失败不应自动换模型或连续重试。
- 取消时协议级 session/cancel 可能因监听器先后顺序无法发送；RPC 会终止，进程由 EOF/managed teardown 清理。未将此行为标为已验证的优雅取消。
- 本包使用本机绝对路径，不是可直接搬到其他电脑的通用包。

## 检验范围

14 项协议单元测试通过；真实 DSH 工具注册、无生成查询与配置切换均已验证。Sonnet medium 小文本生成成功。Codex gpt-6.2-sol + low 的首次测试长时间未返回并被终止；后续独立测试 agent-6 成功返回 CODEX-EXPLICIT-LOW-VERIFIED，用户主动发起的 agent-7 也成功返回“你好。”，两次输出均带协议确认的 model=gpt-6.2-sol、reasoning_effort=low，因此该组合的端到端生成现已验证通过。但测试间响应时延有波动，不代表长任务稳定性已验证。没有自动换模型或降低推理强度。未验证长时间工具执行、复杂文件修改。插件元数据已检查，未做浏览器视觉验证。
