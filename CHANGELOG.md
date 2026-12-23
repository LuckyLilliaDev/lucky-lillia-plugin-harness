# Changelog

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
