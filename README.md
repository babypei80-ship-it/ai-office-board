# AI 办公室 / AI Office

> 一个纯静态的 AI 团队状态看板：在等距办公室里，看你的各个 AI 助手在工位上工作、走动、冒气泡；还有业务流程工作台、可安装的手机 App（PWA）和状态变坏时的推送通知。无构建框架，无第三方前端依赖，不加载外部 CDN。
>
> *A zero-dependency static dashboard for an AI team: an isometric office where your AI bots sit, walk and talk according to their status files, plus a business-process workbench, an installable PWA and Web Push alerts. Runs fully on Cloudflare's free tier.*

![AI 办公室海报](docs/promo-poster.png)

![走路演示](docs/promo.gif)

更多截图见 [`docs/`](docs/)：办公室巡游、团队卡片、业务工作台，以及仓库社交预览图。
*More screenshots (office walk, team cards, workbench, and a social preview) are in [`docs/`](docs/).*

## 功能 / Features

- **办公室场景**：11 个角色（含备用席位），按 `status/<id>.json` 显示为坐着工作、走路、休息或冒口头禅；点击角色或卡片查看任务、模型和更新时间。Claude、DeepSeek、CODEX 使用 2026-12 正式静帧与头像（坐/歇/走单帧）。
- **走路动画**：多数角色仍用 4 帧走路条带和可行走网格上的 A* 寻路；Claude、DeepSeek、CODEX 的条带已关闭（`walk-cycles.json` 中 `enabled=false`），走动时显示单帧 `walk.webp`。空闲或已完成的角色会去休息区。
- **额度面板**：可查看各模型额度，并手工修改本机记录；有未保存改动时关闭前会先确认，触摸设备点遮罩不会关闭编辑窗。
- **业务工作台**：把各项目的交接单按阶段归类，高亮「等你」「阻塞」「超预算」。
- **“可能过期”提示**：`running` / `waiting` / `blocked` 超过 6 小时没更新，会置灰并标注，不改状态值（见 [STATUS-SPEC.md](STATUS-SPEC.md)）。
- **手机 App 与推送**：PWA，可离线打开外壳；状态变为 blocked / waiting / billing 时 Web Push 通知（Worker 内用 WebCrypto 实现，无第三方库）。
- **示例模式**：不需要任何后端，`?sample=1` 就能预览。
- **免费部署**：Cloudflare Pages + Workers + KV，全部在免费额度内。

## 快速开始 / Quick start

在仓库根目录起一个只绑定本机回环地址的静态服务：

```bash
python3 -m http.server 4317 --bind 127.0.0.1
```

浏览器打开（相对路径参数）：

| 地址 | 内容 |
|---|---|
| `http://127.0.0.1:4317/web/?sample=1` | 办公室（示例数据，不需要后端） |
| `http://127.0.0.1:4317/web/?sample=1&demo_walk=1` | 办公室 + 走路巡游演示（`demo_walk` 必须与 `sample=1` 一起用） |
| `http://127.0.0.1:4317/web/?sample=1#flow` | 业务工作台（示例交接单） |

用真实数据：把 `status/<id>.example.json` 复制成 `status/<id>.json` 并改 `updated_at`，去掉 `?sample=1` 即可。让你的 AI 或脚本写状态：

```bash
python3 scripts/write-status.py --dir status --id github --name "示例 Bot" \
  --role "发布" --model "example-model" --status running --task "一句话当前任务"
```

状态字段、7 种取值和过期规则见 [STATUS-SPEC.md](STATUS-SPEC.md)。更多页面细节见 [web/README.md](web/README.md)。

*Serve the repo root with `python3 -m http.server 4317 --bind 127.0.0.1`, then open `/web/?sample=1` (add `&demo_walk=1` for the walking demo, `#flow` for the workbench).*

## 免费部署到 Cloudflare / Deploy on Cloudflare (free tier)

> 下面的 `wrangler login / deploy / secret put / kv …` 会操作你自己的 Cloudflare 账户，请在你自己的终端、确认后再执行。口令只用 `wrangler secret put` 写入，**不要**写进任何文件、URL 或聊天。

1. **部署 Worker**（状态接口 + 推送，目录 `cloud/`）：

   ```bash
   cd cloud
   npm install
   npx wrangler kv namespace create "STATUS_KV"     # 记下输出的 id
   cp wrangler.example.toml wrangler.local.toml     # 已在 .gitignore；填入 KV id 和 ALLOWED_ORIGIN
   chmod 600 wrangler.local.toml
   npx wrangler secret put SYNC_TOKEN -c wrangler.local.toml   # 同步脚本上传用
   npx wrangler secret put VIEW_TOKEN -c wrangler.local.toml   # 浏览器查看用（必须与上面不同）
   npx wrangler deploy -c wrangler.local.toml
   ```

2. **发布 Pages 静态页**：准备一个干净的发布目录（不带 `tools/`、本地配置），`config/runtime.json` 里 `mode` 填 `cloud`、`api_base` 填你的 Worker 地址（不含口令），再 `npx wrangler pages deploy`。完整步骤见 [web/README.md 第 7 节](web/README.md)。
3. **回填 Origin**：把 `https://<你的项目名>.pages.dev` 写进 `wrangler.local.toml` 的 `ALLOWED_ORIGIN`，重新部署 Worker。
4. **开始同步**：本机运行 `cloud/sync.py`，只在状态变化时上传。用法见 [cloud/README.md 第 7 节](cloud/README.md)。
5. 手机：打开 Pages 地址，输入 `VIEW_TOKEN`，安装为 App；要推送就按 `cloud/README.md` 的 VAPID 步骤配置。

*Worker → Pages → `ALLOWED_ORIGIN` → `sync.py`. Real KV ids, domains and secrets live only in the git-ignored `wrangler.local.toml`, `.dev.vars` and Worker secrets.*

## 测试 / Tests

不联网，不需要任何账号：

```bash
# 前端（在 web/ 下）
cd web
python3 tools/check_paths.py
for f in app.js quota.js stale.js walkgrid.js workbench-core.js workbench.js sw.js; do node --check "$f"; done
node tools/test_cloud_api_param.js
node tools/test_sw_cacheable.js
node --test tools/test_workbench.js
node --test tools/test_stale.js
node --test tools/test_quota_edit_ui.js

# Worker 与同步脚本（在 cloud/ 下）
cd ../cloud && ./run-tests.sh
```

## 目录 / Layout

```
LICENSE                  代码：MIT（Lei Pei 2026）
ASSETS-LICENSE.md        美术素材来源、MIT 授权与商标说明
STATUS-SPEC.md           状态文件约定（含“可能过期”规则）
RELEASE-CHECKLIST.md     发布清单：哪些入库、哪些排除
LAYOUT.md / CATCHPHRASES.md / LAYOUT-v2-draft.md   布局与口头禅说明
web/                     静态看板（办公室、工作台、PWA）
cloud/                   Cloudflare Worker + sync.py + 测试
avatars/ sprites/        原始头像与全身图
scripts/write-status.py  原子写状态文件的小工具
status/                  状态目录（只提交 *.example.json）
docs/                    推广海报、演示动画与截图
```

## 商标声明 / Trademark notice

OpenAI、Claude、Anthropic、Gemini、Google、DeepSeek、GitHub、Codex、火山引擎（Volcengine）以及其他产品或公司名称，均为各自所有者的商标或注册商标。本项目是独立的状态看板，与上述公司或产品没有关联，也未经其认可或赞助。

*All product and company names are trademarks of their respective owners. This project is independent and not affiliated with, endorsed or sponsored by them.*

## 许可 / License

**MIT · Lei Pei** — Copyright (c) 2026 Lei Pei。代码与美术素材均按 MIT 授权，详见 [LICENSE](LICENSE) 与 [ASSETS-LICENSE.md](ASSETS-LICENSE.md)。
