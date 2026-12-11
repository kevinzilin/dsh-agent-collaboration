# 安全与数据边界

## 公开仓库中不得提交

- API key、OAuth token、认证缓存、真实 endpoint 中的密码/查询参数。
- ACP 操作者策略、供应商快照、Desktop pairing/creation grant。
- 会话日志、任务 journal、公开 trace、stderr、运行证据、锁文件。
- 用户 home/profile、第三方安装目录、代理配置、运维脚本。

`.gitignore` 是预防措施，不是秘密检测器；提交前仍应审查暂存 diff。

## 本地部署

默认状态由本地用户拥有，位于 home 或操作者指定的数据目录。共享监控需要两端配置相同的协作存储位置，但不能把这些文件推送到 GitHub。公开任务文本依然可能含用户业务内容；“公开投影”指 Agent 可对外展示的数据，不表示适合互联网发布。

桌面授权限定原 host/client/session/grant，监控可见不等于执行授权。过期、撤销、unknown、busy 不应通过新建标签或删除状态绕过。普通工具参数不能替换启动命令、环境、策略文件或 MCP header。

原生权限扩展仅在可信 ACP Host 中改变未来操作的原生策略；Windows containment 有已知限制，不覆盖任意插件、第三方 MCP 或外部子进程。供应商 JSON overlay 依赖可信本机文件控制，哈希校验后 CLI 再读取仍有同用户并发替换窗口。

## 报告问题

请勿在公开 issue 粘贴真实日志、token、prompt、供应商配置或用户路径。先提交脱敏的问题描述；敏感漏洞详情请通过仓库所有者可用的私密渠道联系。
