# 桌面桥接与监控发布状态

桌面桥接包含已有会话配对、人工授权的工作区会话创建和空闲配置；统一 reader 与两个监控端只展示经过授权的公开事件，不自动枚举或接管私人桌面会话。

本源码发布不包含任何 pairing、creation grant、任务记录、访问令牌或真实运行证据。代码测试不等于你的浏览器/DSH profile/模型链路验收。启用桌面功能前请阅读[桥接说明](<../plugins/desktop-collaboration-bridge/README.md>)和[安全边界](<../SECURITY.md>)。

发布版本以根 package-lock 约束依赖；各插件依赖整个仓库的相对布局。原生 DSH ACP 与桌面桥接是不同连接方式，不可因前者缺配置而自动退回后者。
