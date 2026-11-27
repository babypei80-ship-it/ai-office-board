# 状态约定 / STATUS-SPEC

每个 Bot 写一个文件：`status/<id>.json`。**先写 `.tmp`，再 `mv` 改名**（原子替换），避免看板读到写了一半的文件。可用 `scripts/write-status.py` 代劳。
Each bot writes one file, `status/<id>.json`, atomically (write `.tmp`, then `mv`).

`id` 取值：`grokbot, openai, deepseek, gemini, workbuddy, codex, volcano, eggbot, instabox, github, claude`（`claude` 为备用席位，未接入）。角色名单在 `web/config/characters.json`，可自行增删。

## 字段 / Fields

```json
{"id":"openai","name":"示例文案 Bot","role":"文案","model":"example-model","status":"running","task":"一句话当前任务","updated_at":"2026-11-26T19:30:00+08:00"}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | **是** | Bot 的 id。缺少 `id` 的文件会被同步脚本 `cloud/sync.py` 跳过 |
| `name` | 否 | 显示名 |
| `role` | 否 | 职务 |
| `model` | 否 | 使用的模型 |
| `status` | 是 | 见下表 |
| `task` | 否 | 一句话当前任务。**不要写密钥** |
| `updated_at` | 建议 | 带时区的 ISO 8601，例如 `2026-11-26T19:30:00+08:00` |

## status 取值 / Statuses

| 值 | 含义 | 图标 | 什么时候写 |
|---|---|---|---|
| `idle` | 空闲 | 💤 | 空下来 |
| `running` | 进行中 | ⚙️ | 开工 |
| `waiting` | 等待确认 | ⏳ | 等用户确认 |
| `blocked` | 卡住 | ⛔ | 出错 / 卡住 |
| `billing` | 欠费 / 额度用尽 | 🪙 | 余额不足、限额 |
| `done` | 已完成 | ✅ | 交付 |
| `offline` | 未接入 | 🔌 | 备用席位或没有状态文件 |

文件不存在、超时、坏 JSON 或未知状态时，页面按空闲显示（`claude` 除外）。

## 过期规则 / Stale rule（只改显示，不改状态值）

- 状态为 **`running`、`waiting`、`blocked`**（工作台交接单用它自己的状态名：`running`、`waiting_user`、`blocked`），并且 `updated_at` **严格超过 6 小时** → 看板**置灰**，标「**可能过期**」，并显示最后更新时间。刚好 6 小时不算。
- **不修改任何状态值**，也不影响计数、“需要你关注”列表和推送。想消除提示，让 Bot 更新状态即可。
- 以下情况不提示：`done`、`idle`、`offline`、`billing`；`updated_at` 缺失、不是 ISO 日期或晚于当前时间。
- 阈值常量 `STALE_AFTER_HOURS = 6` 只在 `web/stale.js` 定义一次，办公室和工作台共用。

*If a `running` / `waiting` / `blocked` item (handoff cards: `running` / `waiting_user` / `blocked`) has not been updated for more than 6 hours, the UI greys it out and labels it "可能过期" (possibly stale). The status value itself is never changed.*

## 示例文件 / Examples

`status/*.example.json` 是虚构 Bot 的示例。使用时复制为 `status/<id>.json`，并把 `updated_at` 改成当前时间（示例里的时间是固定的，放久了会被标为「可能过期」）。真实的 `status/*.json` 已被 `.gitignore` 忽略，不会入库。
