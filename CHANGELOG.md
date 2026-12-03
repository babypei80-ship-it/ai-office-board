# Changelog

本文件记录公开仓库 [ai-office-board](https://github.com/babypei80-ship-it/ai-office-board) 的版本变更。

## [1.1.0] — 2026-12-02

### 新增

- Claude、DeepSeek、CODEX 的正式静帧与头像（坐、歇、走单帧 WebP，以及头像）。这三人在 `web/config/walk-cycles.json` 中为 `enabled=false`，走动时显示单帧 `walk.webp`，不再播放旧的 4 帧走路条带（条带文件仍保留）。公开页不包含、也不播放 8 帧循环。
- 额度面板与手工修改额度：新增 `web/quota.js`，以及 `index.html` / `app.js` / `style.css` 中的配套界面。有未保存改动时关闭前会先确认；触摸设备点击额度编辑窗的遮罩不会关闭该窗口。新增测试 `web/tools/test_quota_edit_ui.js`。

### 变更

- `web/sw.js` 的 `CACHE_VERSION` 调整为 `v12`，预缓存列表加入 `quota.js`。
- `web/assets/manifest.json` 中上述三人的精灵图尺寸改为新静帧的实测宽高。
- 同步更新 `README.md`、`web/README.md`、`ASSETS-LICENSE.md` 中与静帧、走路开关、额度功能和测试命令有关的说明。
- `web/tools/test_workbench.js` 中钉住的 `CACHE_VERSION` 断言改为 `v12`，与 `sw.js` 一致。

### 未纳入本版（现网另有、公开仓暂不收录）

- 任务面板（`tasks.js`、`sample-tasks.json` 及对应界面）
- 另四名角色（trade-lead、trade-mail、invest、douyin）的素材与配置
- volcano 的现网新静帧及其走路条带关闭
- 实时动态文案（`activity`）相关逻辑
- 8 帧循环素材、Set B、本地私人桌宠包；真实运行配置（公开仓只保留 `runtime.example.json`）

## [1.0.0] — 2026-11-27

首个公开版本（MIT，Lei Pei）。
