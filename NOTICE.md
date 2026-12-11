# 许可与第三方说明

本仓库为协作集成源码发布，不包含 DSH 安装包、Codex 二进制、Antigravity 程序或 vendored acpx runtime。

根项目尚未指定统一开源授权（`UNLICENSED`）。这不取消已有子目录许可证；例如 collaboration-monitor 与 desktop-collaboration-bridge 的 LICENSE 按其原有范围保留。公开发布不自动把其他文件改为 MIT/Apache 等许可证；如需统一授权，应由权利人明确选择。

外部依赖通过 package-lock 安装而非提交复制品：

- acpx 0.23.0：会话/ACP CLI 与内部运行模块，许可见安装包。
- @agentclientprotocol/codex-acp 2.13.0：Apache-2.0，及其声明的依赖。
- DSH 0.2.2-rc.5：由用户已有安装提供宿主接口，不随本仓库分发。

MCP UI 协议实现参考其官方 API，相关链接保留在组件说明中。第三方名称仅用于说明兼容性，不表示官方背书。
