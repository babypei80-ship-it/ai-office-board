# AI 办公室看板 · 云端后端 / Cloud backend

> **中文为主，英文摘要附后。**
> 前端页面与示例见 `web/README.md`：<https://ai-office-board.pages.dev/?sample=1&demo_walk=1>
> 许可 / License：MIT，Copyright (c) 2026 Lei Pei（见仓库根目录 `LICENSE`）。

本目录是看板的 **Cloudflare Worker**（状态接口 + Web Push）和**本机同步脚本** `sync.py`。Worker 把各 Bot 的状态存进 Workers KV，按口令提供 `GET /status`、`GET /pipelines`；`sync.py` 在你的机器上合并 `status/*.json`，只在内容变化时 `PUT` 上去。静态页面由 Cloudflare Pages 托管（见 `web/README.md`）。**全部使用 Cloudflare 免费套餐。**

*This folder holds the Cloudflare Worker (status API + Web Push) and the local `sync.py` uploader. Everything runs on Cloudflare's free tier; the static dashboard is hosted on Pages (see `web/README.md`).*

## 目录 / Contents

1. [项目结构](#1-项目结构--layout)
2. [接口约定](#2-接口约定--api)
3. [本地自测](#3-本地自测--local-tests)
4. [部署（免费套餐）](#4-部署免费套餐--deploy-free-tier)
5. [Web Push 与 VAPID](#5-web-push-与-vapid)
6. [业务工作台：交接单摘要](#6-业务工作台交接单摘要--pipeline-summaries)
7. [sync.py 用法](#7-syncpy-用法--usage)
8. [状态约定与“可能过期”](#8-状态约定与可能过期--status-spec-and-the-stale-hint)
9. [安全注意](#9-安全注意--security)

> **操作提醒**：本文里的 `wrangler login / deploy / secret put / kv …` 都会碰你的真实 Cloudflare 账户。只在你自己确认后、在你自己的终端里执行。

## 1. 项目结构 / Layout

```
cloud/                          # 本目录（单独使用时就是当前目录）
  wrangler.toml                 # 模板：KV id、ALLOWED_ORIGIN 都是占位符，不能直接部署
  wrangler.example.toml         # 带用法注释的部署配置模板
  wrangler.local.toml           # 你自己的真实部署配置（.gitignore，不入库，chmod 600）
  src/index.js                  # PUT/GET /status、/pipelines、/push/* 路由
  src/push.js                   # Web Push：RFC 8291 加密 + RFC 8292 VAPID（只用 WebCrypto，无第三方库）
  scripts/generate-vapid-keys.mjs   # 生成 VAPID 密钥，只打印到终端，不写文件
  sync.py                       # 合并本地 status，hash 变化时推送
  package.json / run-tests.sh   # 依赖与一键自测
  test/                         # worker / push / pipelines / sync 测试
  .dev.vars.example             # 本地假口令模板（.dev.vars 不入库）
  sync-state/                   # 运行时生成：上次成功推送的 hash（不入库）
```

### 部署配置：`wrangler.local.toml`

仓库里的 `wrangler.toml` 只有占位符（`REPLACE_WITH_KV_NAMESPACE_ID`、`https://REPLACE_WITH_YOUR_PAGES_PROJECT.pages.dev`），**不要**把真实 KV id、域名写回去。真实部署用你自己的 `wrangler.local.toml`：

```bash
cp wrangler.example.toml wrangler.local.toml   # 或复制你已有的配置
chmod 600 wrangler.local.toml
# 编辑：填 KV namespace id、ALLOWED_ORIGIN
wrangler deploy -c wrangler.local.toml
```

`wrangler.local.toml` 已在 `.gitignore` 中。`sync.py` 只通过 HTTP 访问 Worker，**不读** `wrangler.toml`，也不依赖它。

*The committed `wrangler.toml` contains placeholders only. Keep your real KV id / origin in the git-ignored `wrangler.local.toml` and deploy with `wrangler deploy -c wrangler.local.toml`. `sync.py` only speaks HTTP and never reads any wrangler file.*

## 2. 接口约定 / API

| 方法 | 路径 | 鉴权 | 行为 |
| --- | --- | --- | --- |
| `PUT` | `/status` | `Authorization: Bearer <SYNC_TOKEN>` | 校验 JSON 对象（上限 256 KiB）后写入 KV 单 key `status`，并记录 `synced_at` |
| `GET` | `/status` | `Authorization: Bearer <VIEW_TOKEN>` | 返回合并后的 JSON；尚无数据时返回 `{"updated_at":null,"hash":null,"items":{}}` |
| `PUT` | `/pipelines` | `Bearer <SYNC_TOKEN>` | 业务流程摘要。Worker 再过滤一遍：每张交接单只留 `id/project/stage/state/owner/next/gate/updated_at`，`state`/`gate` 必须在枚举内，其余丢弃；最多 200 张；内容没变不写 KV |
| `GET` | `/pipelines` | `Bearer <VIEW_TOKEN>` | 返回摘要；无数据时 `{"updated_at":null,"hash":null,"items":{}}`。CORS、口令规则与 `/status` 相同 |
| `OPTIONS` | `/status`、`/pipelines`、`/push/*` | 无 | CORS 预检 |
| `GET` | `/push/public-key` | 无（公钥不是秘密） | `{"publicKey":"<VAPID 公钥>"}`；未配置时 503 `push_not_configured` |
| `POST` | `/push/subscribe` | `Bearer <VIEW_TOKEN>` | 正文为浏览器 `PushSubscription.toJSON()`；新订阅 201，已存在 200；超上限 409 |
| `POST` | `/push/unsubscribe` | `Bearer <VIEW_TOKEN>` | 正文 `{"endpoint":"…"}`；返回 `{"ok":true,"removed":true/false}` |

- 口令用常量时间比较（先 SHA-256 再比较摘要）。缺失或错误返回 **401**；Worker 未配置对应口令返回 **500**，不会放行。`SYNC_TOKEN` 与 `VIEW_TOKEN` 必须不同。
- **CORS**：由 `ALLOWED_ORIGIN`（逗号分隔多个 Origin）白名单控制，只有名单内的 `Origin` 才会收到 `Access-Control-Allow-Origin`，绝不回 `*`；浏览器请求的 `Origin` 不在名单内时直接 403。
- KV 键：`status`、`pipelines`、`push_subscriptions`、`push_notified`。
- 合并 JSON 形状：

```json
{
  "updated_at": "2026-11-26T23:06:27+08:00",
  "hash": "sha256-of-canonical-items",
  "items": {
    "github": {"id": "github", "name": "GitHub发布官", "role": "GitHub发布", "model": "…", "status": "waiting", "task": "…", "updated_at": "2026-11-26T23:06:27+08:00"}
  }
}
```

缺少某个角色的文件时不会捏造状态，前端把缺失当作 `offline`；单个损坏的 JSON 会被 `sync.py` 跳过并告警，不使整轮失败。

*Two token roles (sync = write, view = read), strict origin allow-list CORS, constant-time token compare, and a second server-side filter on pipeline summaries.*

## 3. 本地自测 / Local tests

不连接真实 Cloudflare，也不连任何推送服务（推送测试全部 mock `fetch`）。在本目录执行：

```bash
./run-tests.sh      # 或：npm test
```

内容：语法检查；`sync.py` 单元测试（合并与稳定 hash、hash 不变不推送、权限不是 600 拒绝、坏文件跳过、`--dry-run` 不发请求、临时本地 HTTP 服务校验 PUT 头与正文、失败重试、流程摘要过滤）；Worker（401/500、PUT 后 GET 一致、非法 JSON 400、超大请求体 413、CORS 白名单与预检）；Web Push（RFC 8291 官方测试向量逐字节一致、VAPID JWT 验签、订阅校验、数量上限、blocked/waiting/billing 各推一次且不重复、404/410 删订阅、3xx 不跟随、子请求 ≤ 40、`PUSH_ALLOWED_HOSTS` 拒绝单段 TLD）；`/pipelines` 路由与摘要过滤。

测试里的口令都是假值：`test-sync-token` / `test-view-token`。

在本机用 wrangler 起一个本地 Worker（不部署、不登录）：

```bash
npm install                        # 只装到本目录的 node_modules
cp .dev.vars.example .dev.vars     # 里面是假口令，不要改成真实口令
npx wrangler dev --local --persist-to .wrangler/state
```

`.wrangler/`、`.dev.vars` 都在 `.gitignore` 中。

## 4. 部署（免费套餐） / Deploy (free tier)

前置：Node.js 18+、Python 3、一个 Cloudflare 账户（免费即可）。

1. **安装 wrangler**（本目录内，不要全局安装）：`npm install`，之后用 `npx wrangler …`。
2. **登录或配置凭证**：`npx wrangler login`，或用 API Token + `CLOUDFLARE_ACCOUNT_ID` 环境变量。凭证放在你自己的权限 600 文件里，不要出现在仓库、聊天或日志中。
3. **创建 KV 命名空间**（免费档：读 10 万次/天、写 1000 次/天）：

   ```bash
   npx wrangler kv namespace create "STATUS_KV"
   ```

   把输出的 `id` 填进 `wrangler.local.toml` 的 `[[kv_namespaces]]`（见第 1 节）。**不要把真实 id 提交进仓库。**
4. **设置 `ALLOWED_ORIGIN`**：改成你的 Pages 地址 `https://<项目名>.pages.dev`（多个用逗号分隔，不要写 `*`）。Pages 还没建就先部署前端再回来改（见 `web/README.md` 第 7 节）。
5. **写入口令**（在提示符里粘贴，不要放进 argv、shell 历史或文件；两个口令必须不同）：

   ```bash
   npx wrangler secret put SYNC_TOKEN -c wrangler.local.toml   # sync.py 上传用
   npx wrangler secret put VIEW_TOKEN -c wrangler.local.toml   # 浏览器查看用
   ```
6. **部署 Worker**：

   ```bash
   npx wrangler deploy -c wrangler.local.toml
   ```

   默认地址形如 `https://ai-office-status.<你的workers子域>.workers.dev`。
7. **探活**（口令从你本机的文件读，不要把字面值写进命令）：

   ```bash
   VIEW_TOKEN="$(cat /path/to/view-token)"
   curl -sS -H "Authorization: Bearer ${VIEW_TOKEN}" "https://<worker名>.<子域>.workers.dev/status"
   unset VIEW_TOKEN
   ```
8. **让 sync.py 开始上传**（第 7 节），再按 `web/README.md` 部署 Pages。

*Free-tier path: `npm install` → `wrangler kv namespace create STATUS_KV` → fill `wrangler.local.toml` → `wrangler secret put SYNC_TOKEN / VIEW_TOKEN` → `wrangler deploy -c wrangler.local.toml` → run `sync.py` → deploy the Pages site.*

## 5. Web Push 与 VAPID

本仓库只有代码和占位，**不含任何真实密钥**。

1. **生成 VAPID 密钥**（输出只出现在终端，不要存进仓库、不要贴到聊天）：

   ```bash
   node scripts/generate-vapid-keys.mjs
   # VAPID_PUBLIC_KEY=…   (65 字节未压缩公钥, base64url)
   # VAPID_PRIVATE_KEY=…  (32 字节私钥, base64url)
   ```

   或用官方维护的 `web-push` 包（格式相同）：`npx --yes web-push generate-vapid-keys`。
2. **写入 Worker**：

   ```bash
   npx wrangler secret put VAPID_PRIVATE_KEY -c wrangler.local.toml   # 私钥，必须用 secret
   npx wrangler secret put VAPID_PUBLIC_KEY  -c wrangler.local.toml   # 公钥，也可改填 wrangler.local.toml 的 [vars]
   npx wrangler secret put VAPID_SUBJECT     -c wrangler.local.toml   # 例如 mailto:你的邮箱 或 https://你的站点
   ```

   公钥和 `VAPID_SUBJECT` 不是秘密，也可写在 `[vars]`；同名变量只能二选一。私钥泄露要重新生成，并让所有人重新开启通知。
3. 确认 `ALLOWED_ORIGIN` 含看板的实际地址，然后 `npx wrangler deploy -c wrangler.local.toml`。
4. **验证**：`curl -sS "https://<worker名>.<子域>.workers.dev/push/public-key"` 期望 `{"publicKey":"B…"}`（503 说明公钥没配好）。再在手机上打开看板（云端模式）→ 输入口令 → “开启通知”。让某个 Bot 变成 `blocked` / `waiting` / `billing`，等 `sync.py` 推送后应收到通知；`wrangler tail` 里只有 `push: alerts=1 sent=1 failed=0 removed=0` 这类计数。
5. 可选：把公钥填进前端 `config/runtime.json` 的 `vapid_public_key`，页面就不用再请求 `/push/public-key`。

推送规则（`PUT /status` 成功后）：

- 状态名见第 8 节：`blocked`（卡住）、`waiting`（等待确认）、`billing`（欠费/额度用尽）。
- 某 Bot **新进入**其中一种状态（与 `push_notified` 里的指纹不同）才推；停在同一状态不重复推，任务文字变了也不推；变成别的状态后指纹清除，再进入会重推；在三种之间切换也会推。
- 首次启用（KV 里还没有指纹）以当时状态为基线，不给早已卡住的 Bot 补推。
- 在后台 `ctx.waitUntil` 中发送，不阻塞 PUT；对推送服务的 `fetch` 用 `redirect: "manual"`，3xx 视为失败且不删订阅，404/410 才删订阅；日志只记数量和状态码，不记 endpoint、密钥或正文。
- 子请求预算：一次 PUT 触发的推送 `fetch` 加 KV 读写合计不超过 40（免费档上限 50）；超出部分本轮丢弃（记 `deferred`），不排队补发。
- 订阅校验：正文 ≤ 4 KiB；`endpoint` 必须是 `https`、≤ 1024 字符、无账号、443 端口，主机属于主流推送服务（`fcm.googleapis.com`、`*.push.services.mozilla.com`、`*.notify.windows.com`、`*.push.apple.com` 等，可用 `PUSH_ALLOWED_HOSTS` 覆盖——只能填完整主机名或至少两段的具体后缀，不能填 `com` 这种单段 TLD）。订阅总数默认上限 50（`MAX_PUSH_SUBSCRIPTIONS`，最大 500）。

手机注意：安卓 Chrome / Edge / Firefox 直接点“开启通知”；iPhone / iPad 需要 **iOS / iPadOS 16.4+**，必须先“添加到主屏幕”并**从图标打开**。权限被拒后要去系统设置里手动打开。

*Generate a VAPID pair with `node scripts/generate-vapid-keys.mjs`, store the private key with `wrangler secret put VAPID_PRIVATE_KEY`, public key/subject as secrets or `[vars]`. Pushes fire only when a bot newly enters blocked / waiting / billing.*

## 6. 业务工作台：交接单摘要 / Pipeline summaries

- `sync.py` 每轮除了推 `/status`，还读交接单目录 `<PIPELINES_DIR>/*/*.json`（只读一层，不进 `archive/`，跳过隐藏文件、`.tmp`、符号链接），把每张单压成 8 个摘要字段后 `PUT` 到 `/pipelines`（`--url` 以 `/status` 结尾时自动换成 `/pipelines`，也可用 `--pipelines-url`）。
- **不上传** `history`、`budget`、`inputs/outputs/acceptance/goal` 等自由文本；不在枚举内的 `state`/`gate`、含非常规字符的 `stage/owner/next/project` 会被置为 `null`。“超预算”由 `gate=error|spend` 表达，页面据此高亮，不需要上传金额。
- hash 单独记在 `--state-file` 同目录的 `pipelines-last-ok.hash`，与 `/status` 互不影响。`--no-pipelines` 可关闭；目录不存在只记一条警告。
- 本地模式（无云端）：`python3 sync.py --export-pipelines ../web/pipelines-local.json`（按你的实际目录调整），页面“业务流程”读它；不联网、不读口令。该文件含真实摘要，**不入库**。

## 7. sync.py 用法 / Usage

只依赖 Python 3 标准库。口令只从权限 **600** 的文件读取（权限不对直接拒绝运行）；日志只记 hash 前几位、HTTP 状态和是否写入，不打印口令。

默认路径相对当前用户的家目录：状态目录 `~/ai-office/status`、口令文件 `~/cloudflare/sync-token`、状态文件 `~/ai-office-cloud/sync-state/last-ok.hash`、交接单目录 `~/pipelines`。**建议显式用参数或环境变量指定**：`STATUS_DIR`、`SYNC_TOKEN_FILE`、`SYNC_URL`、`SYNC_STATE_FILE`、`PIPELINES_DIR`、`SYNC_INTERVAL`。

```bash
# 只看合并摘要和 hash：不读口令、不发请求
python3 sync.py --once --dry-run --status-dir /path/to/status

# 一次性：合并结果的 hash 变了才推送
python3 sync.py --once \
  --url "https://<worker名>.<子域>.workers.dev/status" \
  --token-file /path/to/sync-token \
  --status-dir /path/to/status \
  --state-file /path/to/sync-state/last-ok.hash

# 一次性全量推送（忽略本地 hash）
python3 sync.py --once --force --url "https://<worker名>.<子域>.workers.dev/status" --token-file /path/to/sync-token

# 循环：每 N 秒比较一次，hash 变化才 PUT
python3 sync.py --loop --interval 30 --url "https://<worker名>.<子域>.workers.dev/status" --token-file /path/to/sync-token
```

脚本忽略隐藏文件和 `*.tmp`，按 STATUS-SPEC 合并为带 `items / hash / updated_at` 的一个 JSON。网络错误按 1s、2s、4s…（上限 60s）退避重试；两次实际写入最短间隔默认 2 秒，满足同一 KV key 每秒最多 1 次的限制。目标必须是 Worker 的 `workers.dev`（或你自己的路由），**不要推到 `pages.dev`**。

**tmux**：`tmux new -s ai-office-sync`，在里面运行上面的 `--loop` 命令，`Ctrl-b d` 脱离。

**systemd 用户单元**（启用前请确认；无登录会话需要 `loginctl enable-linger`）：

```ini
# ~/.config/systemd/user/ai-office-sync.service
[Unit]
Description=Sync AI office status to Cloudflare Worker
[Service]
Type=oneshot
Environment=SYNC_URL=https://<worker名>.<子域>.workers.dev/status
Environment=SYNC_TOKEN_FILE=/path/to/sync-token
Environment=SYNC_STATE_FILE=/path/to/sync-state/last-ok.hash
ExecStart=/usr/bin/python3 /path/to/cloud/sync.py --once
```

```ini
# ~/.config/systemd/user/ai-office-sync.timer
[Unit]
Description=Run AI office status sync periodically
[Timer]
OnBootSec=20s
OnUnitActiveSec=30s
AccuracySec=1s
Unit=ai-office-sync.service
[Install]
WantedBy=timers.target
```

**换机器 / 重建后的恢复**：`npm install` → 重新放置权限 600 的口令文件 → 确认 `wrangler.local.toml` 的 KV id 与 `ALLOWED_ORIGIN`（Worker 已部署一般无需重部署，密钥丢了才需要再 `secret put`）→ `python3 sync.py --once --dry-run` 确认能合并 → 重启同步循环 → `./run-tests.sh`。

*`sync.py` is stdlib-only, reads the token from a mode-600 file, only pushes when the merged hash changes, and also uploads sanitized pipeline summaries to `/pipelines`.*

## 8. 状态约定与“可能过期” / STATUS-SPEC and the stale hint

每个 Bot 一个文件 `status/<id>.json`（先写 `.tmp` 再 `mv`）：

```json
{"id":"openai","name":"OpenAI工具人","role":"文案","model":"…","status":"running","task":"一句话当前任务","updated_at":"2026-11-26T19:30:00+08:00"}
```

`status` 只能是：`idle`（空闲 💤）、`running`（进行中 ⚙️）、`waiting`（等待确认 ⏳）、`blocked`（卡住 ⛔）、`billing`（欠费/额度用尽 🪙）、`done`（已完成 ✅）、`offline`（未接入 🔌）。缺少 `id` 的文件会被 `sync.py` 跳过并告警。

**过期规则**（前端显示层，Worker 与 `sync.py` 不做任何改写）：`running` / `waiting` / `blocked`（交接单为 `running` / `waiting_user` / `blocked`）的 `updated_at` 严格超过 **6 小时**，页面显示“可能过期”并置灰、标出更新时间；状态值本身不变，也不影响推送。`done`、`idle` 以及缺失或非法的时间戳不提示。完整说明见 `web/README.md` 第 5 节。

*Stale hint is a pure front-end display rule (> 6 h without update for running / waiting / blocked); the Worker and `sync.py` never modify statuses.*

## 9. 安全注意 / Security

- 代码、配置、测试和本文都不得写入真实口令、私钥、真实 KV id 或真实域名；真实值只放在 `wrangler.local.toml`、`.dev.vars`、`wrangler secret` 和你的口令文件里（均不入库）。
- 不要把 `SYNC_TOKEN` 或 `VIEW_TOKEN` 放在 URL 查询参数里。
- `VAPID_PRIVATE_KEY` 只能用 `wrangler secret put` 写入；Worker 不会把它写进日志、响应或错误信息。推送不使用任何第三方库，加密与签名全部用 Workers 原生 WebCrypto 实现，并由官方测试向量校验。
- 免费额度按 UTC 0:00（北京时间 08:00）重置：Worker 请求与 KV 读各约 10 万次/天，KV 写 1000 次/天。`sync.py` 在本地比较 hash，只在变化时写入。
- 发布前自检：对未被 `.gitignore` 忽略的文件扫描 `token`、`secret`、`PRIVATE KEY`、32 位十六进制 KV id、`workers.dev` 子域、绝对路径与邮箱。

*Never commit real tokens, private keys, KV ids or domains; keep them in `wrangler.local.toml`, `.dev.vars`, Worker secrets and token files.*

## 许可 / License

MIT License — Copyright (c) 2026 Lei Pei。
