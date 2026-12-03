# AI 办公室看板 · AI Office Board

> **中文为主，英文摘要附后。** English summaries follow each section.
> 示例 / Live demo（示例数据，不含真实任务）：<https://ai-office-board.pages.dev/?sample=1&demo_walk=1>
> 许可 / License：MIT，Copyright (c) 2026 Lei Pei（见仓库根目录 `LICENSE`；美术素材另见 `ASSETS-LICENSE.md`）。

纯静态 HTML / CSS / JS 的 AI 团队协作动态看板：一张 `1536×1024` 的办公室平面图，11 个 AI 角色按各自的 `status/<id>.json` 在工位上工作、走动、冒气泡；顶部可切到“业务流程”工作台；可安装成手机 App（PWA），状态变坏时推送通知。无构建框架、无第三方前端依赖、不加载外部字体或 CDN。

*A zero-dependency static dashboard: an office floor plan where 11 AI "bots" sit, walk and talk according to their status files, plus a business-process board, an installable PWA and Web Push alerts.*

## 目录 / Contents

1. [快速开始](#1-快速开始--quick-start)
2. [数据源模式](#2-数据源模式--data-modes-configruntimejson)
3. [走路动画](#3-走路动画--walk-animations)
4. [业务工作台](#4-业务工作台--business-workbench)
5. [STATUS-SPEC 状态约定（含过期规则）](#5-status-spec-状态约定含过期规则--status-spec-incl-stale-rule)
6. [PWA 与推送](#6-pwa-与推送--pwa-and-push)
7. [部署到 Cloudflare（免费）](#7-部署到-cloudflare免费--deploy-on-cloudflare-free-tier)
8. [配置、角色与素材](#8-配置角色与素材--config-characters-assets)
9. [测试](#9-测试--tests)
10. [目录说明](#10-目录说明--files)

## 1. 快速开始 / Quick start

只想看效果：打开上面的示例链接，或在本机起一个静态服务（只绑定回环地址）：

```bash
# 在仓库根目录（web/ 的上一级）执行
python3 -m http.server 4317 --bind 127.0.0.1
# 浏览器打开：
#   http://127.0.0.1:4317/web/?sample=1&demo_walk=1     办公室 + 走路演示
#   http://127.0.0.1:4317/web/?sample=1#flow            业务工作台（样例数据）
```

- `?sample=1`：读取 `sample-<id>.json` 与 `sample-pipelines.json`，不需要任何后端。
- `?sample=1&demo_walk=1`：样例模式下让多个角色沿走道巡游，方便看 4 帧走路。**`demo_walk` 必须与 `sample=1` 同时出现才生效。**
- `?sample=1&debug_grid=1`：显示可行走网格等调试层，仅用于调试。
- 样例数据里刻意放了一个“可能过期”的角色和一张过期的交接单，见第 5 节。

*Open the demo link, or serve the repo root locally and open `/web/?sample=1&demo_walk=1`. `demo_walk` only works together with `sample=1`.*

## 2. 数据源模式 / Data modes（`config/runtime.json`）

运行时配置只放非机密项，不写口令。**`config/runtime.json` 不入库**（在 `.gitignore` 中，里面可能有你自己的 Worker 地址），仓库只提供 `config/runtime.example.json`：

```bash
cp config/runtime.example.json config/runtime.json   # 然后按需修改
```

```json
{
  "mode": "cloud",
  "local_status_dir": "../status/",
  "api_base": "https://<worker名>.<子域>.workers.dev",
  "poll_interval_ms": 5000,
  "token_storage_key": "ai-office-view-token",
  "vapid_public_key": ""
}
```

没有 `runtime.json`（或解析失败、`cloud` 模式却没填 `api_base`）时，页面回退到 `local` 模式并给出提示，不会发出任何带口令的请求。

优先级：

1. **示例模式**（最高）：`?sample=1`，读当前目录的 `sample-*.json`。
2. **URL 临时覆盖**：仅支持 `?mode=local|cloud`。`api_base` 只从 `runtime.json` 读，**不接受任何 URL 参数**；也**不支持用 URL 传口令**。
3. **`local`**：每 `poll_interval_ms`（默认 5 秒）轮询 `<local_status_dir><id>.json`（默认 `../status/`）。
4. **`cloud`**：每个周期只发一次 `GET <api_base>/status`（带 `Authorization: Bearer <口令>`，`cache: 'no-store'`）。口令只存在浏览器 `localStorage[token_storage_key]`，并与当前 `api_base` 绑定；无口令或接口返回 401/403 时页面弹出输入框。页面在后台时停止轮询，网络异常按指数退避（最长 60 秒）。

*Config lives in `config/runtime.json` (git-ignored; copy from `runtime.example.json`). Sample mode wins; `api_base` can never come from the URL; tokens are only kept in `localStorage`, bound to `api_base`.*

## 3. 走路动画 / Walk animations

- 11 个角色都带有 **4 帧走路条带**文件：`assets/sprites/<id>-walk-sheet.png`。开关、帧序、脚底锚点、帧时长、模式都在 `config/walk-cycles.json`：
  - `enabled`：是否用条带；`false` 时退回单帧 `walk.webp` 加轻压/摇摆的旧动画。自 v1.1.0 起，Claude、DeepSeek、CODEX 为 `enabled=false`，使用正式静帧（坐/歇/走单帧 WebP）；旧 4 帧条带文件保留但不再播放。本仓库不收入、也不播放 8 帧循环。
  - `frame_order`：播放顺序（例如 `[0, 3, 2, 1]`）；`anchor`：脚底锚点（对齐路径点）；`frame_ms`：每帧毫秒数；`mode`：`step`（迈步）或 `hop`（跳步，配 `lift_px`）。
  - 朝左时整张条带镜像；播帧时不再叠加原来的上下压缩和左右摇摆。
- 角色按路径网格走动：`config/walk-grid.json`（8px 一格，障碍外扩 8px）由 `tools/build_walk_grid.py` 离线生成，`walkgrid.js` 在页面里做 A* + 视线拉直。改了底图、座位或障碍后重跑：

  ```bash
  python3 tools/build_walk_grid.py && python3 tools/check_paths.py   # 所有路线的穿障碍/穿墙必须为 0
  ```
- 改了条带或配置后，把 `sw.js` 顶部的 `CACHE_VERSION` 加一（并同步 `tools/test_workbench.js` 里钉住的版本号）。
- 行为规则：`running/waiting/blocked/billing` 坐在工位；`idle/done` 每隔一段时间（样例模式 8~20 秒，真实模式 2~5 分钟）去休息区或走道逛一圈；`offline` 留在工位轻微摸鱼；开启系统“减少动态效果”时关闭走动。

*Most bots use a 4-frame walk sheet driven by `config/walk-cycles.json`. Claude, DeepSeek and CODEX have their sheets disabled and fall back to a single official `walk.webp` still. Re-run `tools/build_walk_grid.py` and `tools/check_paths.py` after changing the map. Bump `CACHE_VERSION` in `sw.js` after changing any cached file (currently `v12`).*

## 4. 业务工作台 / Business workbench

顶部“办公室 / 业务流程”标签切换（`#flow` 或 `?view=flow`）。暗色霓虹数据大屏：

- **泳道**：量化（数据→研究→回测→复核→报告）、外贸（调研→选品分析→推广→文案单证→跟进→物流→财务），抖店预留。节点上的光球表情随交接单 `state` 变化，连线上有流动粒子。
- **阶段卡**显示负责 Bot（头像 + 名字 + 状态图标）、卡片 id、状态、下一棒、更新时间。`waiting_user`、`blocked` 和超预算（`gate` 为 `error` / `spend`）高亮，并进入“待关注”。
- **数据只有 8 个摘要字段**：`id / project / stage / state / owner / next / gate / updated_at`，不含 `history`、预算明细或自由文本。来源：
  - `?sample=1` → `sample-pipelines.json`；
  - cloud 模式 → Worker 的 `GET /pipelines`（与 `/status` 同一个看板口令）；
  - local 模式 → `pipelines-local.json`（不入库），用 `python3 <仓库>/cloud/sync.py --export-pipelines web/pipelines-local.json` 生成。
- 逻辑与 HTML 生成在 `workbench-core.js`（有 node 测试），DOM 与取数在 `workbench.js`，样式在 `workbench.css`。净值曲线、出口航线等图表模块是**样例装饰**，页面上已标注。
- 手机竖屏可用：泳道改为纵向排列。

*A neon "ops board" with swimlanes (quant, foreign trade, reserved lane). It only ever sees 8 summary fields per handoff card; `waiting_user`, `blocked` and over-budget cards are highlighted. Data: sample file, Worker `GET /pipelines`, or a locally exported file.*

## 5. STATUS-SPEC 状态约定（含过期规则） / STATUS-SPEC (incl. stale rule)

### 5.1 Bot 状态文件

每个 Bot 一个文件：`status/<id>.json`。**先写 `.tmp` 再 `mv` 改名**（原子替换）。不要写密钥。

```json
{"id":"openai","name":"OpenAI工具人","role":"文案","model":"gpt-6.2-sol medium","status":"running","task":"一句话当前任务","updated_at":"2026-11-26T19:30:00+08:00"}
```

`id` 取值：`grokbot, openai, deepseek, gemini, workbuddy, codex, volcano, eggbot, instabox, github, claude`（`claude` 为备用席位，未接入）。角色名单在 `config/characters.json`，可自行增删。

`status` 只能是：

| 值 | 含义 | 图标 | 什么时候写 |
|---|---|---|---|
| `idle` | 空闲 | 💤 | 空下来 |
| `running` | 进行中 | ⚙️ | 开工 |
| `waiting` | 等待确认 | ⏳ | 等用户确认 |
| `blocked` | 卡住 | ⛔ | 出错 / 卡住 |
| `billing` | 欠费 / 额度用尽 | 🪙 | 余额不足、限额 |
| `done` | 已完成 | ✅ | 交付 |
| `offline` | 未接入 | 🔌 | 备用席位或没有状态文件 |

`updated_at` 用带时区的 ISO 8601，例如 `2026-11-26T19:30:00+08:00`。`waiting`、`blocked`、`billing` 会进“需要你关注”列表；其中 `blocked` / `waiting` / `billing` 是新进入时会触发推送的三种状态。

### 5.2 “可能过期”规则（只改显示，不改状态值）

状态是 Bot 自己写的，忘了改就会长期停在“进行中 / 卡住”。看板因此按 `updated_at` 做一个**纯显示层**的提示：

- 状态为 **`running`、`waiting`、`blocked`**（工作台的交接单用它自己的实际状态名：`running`、`waiting_user`、`blocked`），并且 `updated_at` **严格超过 6 小时**（刚好 6 小时不算）→ 显示“**可能过期**”，整张卡 / 角色**置灰**，并标出最后更新时间。
- **不会**修改任何状态值，也不影响计数、“待关注”列表、推送。想消除提示，让 Bot 更新状态即可。
- 以下情况**不提示**：`done`、`idle`、`offline`、`billing`（以及工作台的 `ready`、`review`）；`updated_at` 缺失、不是 ISO 日期、或晚于当前时间。
- 阈值是常量 `STALE_AFTER_HOURS = 6`，只在 `stale.js` 里定义一次，办公室（`app.js`）和工作台（`workbench-core.js`）共用同一个函数 `StaleCheck.isStale(status, updatedAt, nowMs)`；“现在”由调用方传入，测试里全部用注入的时间（`tools/test_stale.js`）。
- `?sample=1` 使用固定的“样例时钟”（`2026-11-27T11:05:00+08:00` 起算，随页面打开时间前进），样例里 `deepseek`（`waiting`，03:22）和交接单 `foreign-trade/shipment-0003`（`running`，04:40）会显示“可能过期”。

### 5.3 工作台交接单状态

交接单 `state`：`ready`（待开工）、`running`（进行中）、`review`（复核中）、`waiting_user`（等用户）、`blocked`（阻塞）、`done`（已完成）。`gate`：`none`、`user_confirm`、`spend`、`publish`、`external_send`、`error`；`gate` 为 `error` 或 `spend` 视为“超预算 / 出错”。不在枚举里的值会被丢弃。

*Each bot writes `status/<id>.json` atomically (`.tmp` + `mv`). Seven statuses: idle, running, waiting, blocked, billing, done, offline. **Stale rule:** if `running` / `waiting` / `blocked` (cards: `running` / `waiting_user` / `blocked`) has not been updated for **more than 6 hours**, the UI greys it out and shows "可能过期" ("possibly stale") with the last update time. It is display-only: the status value is never changed. Missing/invalid timestamps and `done` / `idle` never trigger it. The threshold is a single constant in `stale.js`.*

## 6. PWA 与推送 / PWA and push

页面是可安装的 PWA（`manifest.webmanifest` + `sw.js`），安卓和 iPhone 都能“添加到主屏幕”后全屏打开。

- **安装**：安卓 Chrome 菜单“安装应用”；iPhone Safari “分享 → 添加到主屏幕”；桌面 Chrome / Edge 地址栏的安装图标。需要 HTTPS（Cloudflare Pages 自带），本机 `127.0.0.1` / `localhost` 也算安全上下文。
- **离线外壳**：`sw.js` 预缓存 html/js/css、`config/*.json`、底图、头像、人物图和走路条带；断网仍能打开页面并显示上次的状态。状态数据与外壳文件都**网络优先**，断网才用缓存；`runtime.json` 缺失不会让安装失败。
- **绝不缓存**：跨域的 Worker 请求和任何带 `Authorization` 的请求直通网络；只缓存同源的完整 200 响应（不缓存 206）。
- **改版**：改了预缓存文件后把 `CACHE_VERSION` 加一，旧缓存会在 activate 时清理。
- **开启通知**（仅 `cloud` 模式有按钮）：输入看板口令 → 点顶栏“开启通知” → 允许权限。页面从 `runtime.json` 的 `vapid_public_key` 取公钥，留空则请求 Worker 的 `GET /push/public-key`。之后有 Bot **新进入** `blocked` / `waiting` / `billing` 时收到“Bot 名：状态 + 任务”，点击通知回到看板。再点一次取消订阅。
- **iPhone / iPad**：需要 **iOS 16.4+**，必须先“添加到主屏幕”，**从主屏幕图标打开**后才能开启通知。
- `local` 与 `?sample=1` 模式没有 Worker 可订阅，不显示通知按钮。
- Worker 端配置、VAPID 密钥生成和订阅规则见 `cloud/README.md`。
- 图标由 `python3 tools/build_pwa_icons.py` 本地绘制到 `icons/`，不调用任何出图服务。

*Installable PWA with an offline shell (network-first, never caches authorised/cross-origin requests) and Web Push for newly blocked / waiting / billing bots. iOS needs 16.4+ and "Add to Home Screen" first.*

## 7. 部署到 Cloudflare（免费） / Deploy on Cloudflare (free tier)

全程只用免费套餐：Pages（静态页）+ Workers + KV（状态存储）。Worker 的详细步骤（KV、`wrangler secret`、VAPID、`sync.py`）在 `cloud/README.md`，这里只讲 Pages 与整体顺序。

1. **先部署 Worker**（见 `cloud/README.md`）：创建 KV → 填 `wrangler.local.toml` → `wrangler secret put SYNC_TOKEN` / `VIEW_TOKEN` → `wrangler deploy -c wrangler.local.toml`。得到 `https://<worker名>.<子域>.workers.dev`。
2. **准备 Pages 的发布目录**（不要把本地私有文件带上去）：

   ```bash
   mkdir -p pages-stage
   rsync -a --delete \
     --exclude '.gitignore' --exclude 'PROMPT*.md' --exclude '_ref/' --exclude 'screenshots-check/' \
     --exclude 'pipelines-local.json' --exclude 'config/runtime.json' --exclude 'tools/' \
     ./ pages-stage/
   cp config/runtime.example.json pages-stage/config/runtime.json
   # 编辑 pages-stage/config/runtime.json：mode 填 "cloud"，api_base 填你的 Worker 地址，不要写口令
   ```
3. **创建并发布 Pages 项目**（无构建命令，输出目录就是 `pages-stage`）：

   ```bash
   npx wrangler pages project create <你的项目名> --production-branch main
   npx wrangler pages deploy pages-stage --project-name <你的项目名>
   ```

   也可以在 Cloudflare 控制台用“上传资源（Direct Upload）”拖入 `pages-stage`。
4. **回填 Origin**：把 `https://<你的项目名>.pages.dev` 写进 Worker 的 `ALLOWED_ORIGIN`（`wrangler.local.toml`），再 `wrangler deploy -c wrangler.local.toml`。
5. **验证**：打开 Pages 地址 → 输入看板口令（`VIEW_TOKEN`）→ 能看到状态；用 `?sample=1&demo_walk=1` 检查走路演示。
6. 手机端：安装为 App；要推送就按 `cloud/README.md` 的 VAPID 步骤配置后点“开启通知”。

*Order: deploy the Worker → build a clean `pages-stage` folder (no `_ref/`, prompts, screenshots, local exports) with a `runtime.json` pointing to your Worker → `wrangler pages deploy` → add the Pages origin to the Worker's `ALLOWED_ORIGIN`.*

## 8. 配置、角色与素材 / Config, characters, assets

- **`config/characters.json`** 驱动角色、工位、遮挡规则、走道节点和休息区落脚点，`app.js` 里不写死名单：
  - `scene`：底图尺寸（1536×1024）、动作显示基准高度等；
  - `characters[]`：`id / name / role / is_lead / force_offline / avatar / sprites / default_facing / scale / catchphrases`；
  - `seats[]`：工位坐标、朝向、臀部锚点、遮挡区（`occlusion`）、`occupant`（角色 id 或 `null`）；
  - `path_graph` 与 `lounge_spots`：走道具名点位与 6 个休息区占位（4 坐 2 站）。
- **新增或替换角色**：把坐姿 PNG（可选 walk / rest PNG、头像）放进项目，改 `characters.json`（角色与 `occupant`），再运行 `python3 tools/build_assets.py` 重新压图并计算 `alpha > 20` 的包围框，写入 `assets/manifest.json`。想离线预览就加一个 `sample-<id>.json`。
- **说明**：`assets/` 里是已构建好的 WebP / 条带，可直接使用；`build_assets.py` 读取的原始大图放在 `_ref/`（不随仓库发布），要重建请自备同名原图。
- 所有动态文本一律用 `textContent` 渲染；点击任意角色或团队卡片弹出详情窗；`prefers-reduced-motion` 时关闭走动；页面不可见时暂停动画与定时器。

*Everything is config-driven (`config/characters.json`). `assets/` ships pre-built; the large source art used by `tools/build_assets.py` lives in `_ref/` and is not published.*

## 9. 测试 / Tests

不联网、不需要任何账号：

```bash
python3 tools/check_paths.py                 # 路线检查：穿障碍 / 未经门进出必须为 0
for f in app.js quota.js stale.js walkgrid.js workbench-core.js workbench.js sw.js; do node --check "$f"; done
node tools/test_cloud_api_param.js           # api_base 只能来自 runtime.json
node tools/test_sw_cacheable.js              # Service Worker 只缓存同源完整 200
node --test tools/test_workbench.js          # 工作台：摘要过滤、归类、高亮、转义、样例、外壳引用
node --test tools/test_stale.js              # 过期提示：边界、非法时间戳、done/idle、样例
node --test tools/test_quota_edit_ui.js      # 额度编辑：未保存确认、触摸遮罩不关
```

Worker 与 `sync.py` 的测试见 `cloud/run-tests.sh`。

## 10. 目录说明 / Files

| 路径 | 说明 |
|---|---|
| `index.html` / `style.css` / `app.js` | 页面结构、样式、办公室逻辑（配置加载、锚点与遮挡、寻路、行为调度、轮询、弹窗） |
| `quota.js` | 额度面板与手工改额度弹窗（有未保存改动时先确认；触摸设备点遮罩不关） |
| `stale.js` | “可能过期”的纯函数与阈值常量（办公室与工作台共用） |
| `walkgrid.js` | 可行走网格上的 A* 寻路 |
| `workbench-core.js` / `workbench.js` / `workbench.css` | 业务工作台：纯逻辑 + HTML 生成 / DOM 与取数 / 样式 |
| `sw.js` / `manifest.webmanifest` / `icons/` | PWA：离线外壳、推送、清单、图标 |
| `config/characters.json` | 角色、工位、遮挡、走道 |
| `config/walk-cycles.json` | 走路条带开关、帧序、锚点、帧时长 |
| `config/walk-grid.json` | 可行走网格（生成物） |
| `config/runtime.example.json` | 运行时配置模板（`runtime.json` 不入库） |
| `sample-*.json`、`sample-pipelines.json` | `?sample=1` 的演示数据 |
| `assets/` | 底图、人物坐姿 / 动作 WebP、头像、走路条带、`manifest.json` |
| `tools/` | 构建与测试脚本（`build_assets.py`、`build_walk_grid.py`、`check_paths.py`、`build_pwa_icons.py`、`test_*.js`） |

## 许可 / License

MIT License — Copyright (c) 2026 Lei Pei。美术素材的授权说明见仓库根目录 `ASSETS-LICENSE.md`。
