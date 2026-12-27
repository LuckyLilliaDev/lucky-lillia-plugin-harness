# Changelog

## 1.3.0 - 2026-12-27

- 群聊新增独立的被 @ 时回复概率（`atReplyProbability`）滑块，不再依赖开启无需 @ 主动发言
- 新增全局群聊发言频次限制（`groupRateLimit`）开关，同时控制主动发言和被动 @ 回复的最小间隔与窗口最大次数，默认间隔为 0 秒
- WebUI 设置页所有时间配置统一改为单个以秒为单位的数字输入框，并调整群聊触发卡片选项顺序

## 1.2.1 - 2026-12-27

- 群聊主动发言新增 @ 机器人也按概率随机回复子开关（`proactiveReply.includeAt`），开启后群内 @ 机器人不再必回，与普通群消息共用触发概率和冷却间隔（主人的停止、新会话与审批控制命令不受影响）

## 1.2.0 - 2026-12-24

- 新增群聊无需 @ 主动发言选项，支持调整触发概率和同群最小发言间隔
- 设置页重构为模型与提示词、群聊与范围、权限与工具、高级设置 4 个标签页，并合并为底部统一保存
- 按开关状态自动隐藏不生效的子项，补充生效范围与群聊只读的冲突提示，过滤掉非主人白名单里无效的主人专属工具

## 1.1.2 - 2026-12-24

- 设置页的生效范围过滤器改为直接复用本体组件，群和用户筛选支持带名称的搜索下拉选择，同时保留手输和批量粘贴

## [1.1.1] - 2026-12-23

- 工具审批回复改为更直观的中文指令（`同意` / `拒绝` / `本会话放行`），单条待确认时可省略编号
- 重构并精简聊天会话处理与工具命令过滤逻辑

## [1.1.0] - 2026-12-21

- feat(tools): use the Bot core's tools registry, keep our own as a fallback
- fix(toolchain): support @cordisjs/timer and add concise README
- feat: migrate to core builtin:tools and SDK 1.3.0 (v1.1.0)

## [1.0.1] - 2026-12-18

- feat(prompt): include default chat persona in built-in prompt and bump to 1.0.1

## [1.0.0] - 2026-12-18

fix(ci): use published npm dependencies and vendor sdk in publish workflow
