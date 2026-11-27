# 发布清单 / Release checklist（v1.0 公开版）

本文件描述发布包应包含和应排除的内容。推送到 GitHub 或改为公开之前，按本清单核对。

## 已确认

- 公开开源，**MIT**，版权人 **Lei Pei**，2026（`LICENSE`、`ASSETS-LICENSE.md`）
- 托管：Cloudflare 免费套餐（Pages + Workers + KV）
- 代码包含：办公室看板、走路动画、业务工作台、PWA 与 Web Push、Worker 与 `sync.py`、“可能过期”提示（>6 小时，只改显示）

## 应入库

| 路径 | 说明 |
|---|---|
| `LICENSE`、`ASSETS-LICENSE.md`、`README.md`、`STATUS-SPEC.md`、本清单、`.gitignore` | 许可、说明、约定 |
| `LAYOUT.md`、`LAYOUT-v2-draft.md`、`CATCHPHRASES.md` | 布局与口头禅 |
| `web/`（含 `config/runtime.example.json`、`sample-*.json`、`assets/`、`icons/`、`tools/`） | 静态看板 |
| `cloud/`（含 `wrangler.toml` 占位符版、`wrangler.example.toml`、`.dev.vars.example`、`package-lock.json`、`test/`） | Worker 与同步脚本 |
| `avatars/`、`sprites/`、`scripts/write-status.py` | 美术原图、状态写入工具 |
| `status/*.example.json`、`status/.gitkeep` | 虚构的示例状态 |
| `docs/` | 推广海报、演示动画（gif）与截图（mp4 不入库） |

## 绝不入库

| 路径或类别 | 理由 |
|---|---|
| `cloud/wrangler.local.toml`、`.dev.vars` | 真实 KV id、Origin、口令 |
| `web/config/runtime.json` | 可能含真实 Worker 地址（只提交 `runtime.example.json`） |
| `web/pipelines-local.json`、真实 `status/*.json`、`cloud/sync-state/` | 真实运行数据 |
| `web/PROMPT*.md`、`web/_ref/`、`ref/`、`web/screenshots-check/` | 过程文件、第三方参考图、验收截图 |
| `node_modules/`、`.wrangler/`、`__pycache__/` | 本地产物 |
| VAPID 私钥、任何 token / key / `.env` / `*.pem` 文件 | 秘密 |
| `ledger.tsv`、`*.bak*`、`ai-avatars.zip`、`contact.jpg` 等 | 账本、备份、工作拼图 |

## 推送前核对

- [ ] 已在发布包里跑完测试（见 README“测试”）
- [ ] 已用 gitleaks / trufflehog 扫描，无真实密钥
- [ ] 已用 `rg` 核对：真实 KV id、`/home/box`、真实 `workers.dev` 子域、32 位十六进制串、邮箱、私钥头均无命中（已知假阳性：RFC 8291 测试向量、`package-lock.json` 的 integrity）
- [ ] 不含上述“绝不入库”文件
- [ ] **仓库历史**：旧发布仓库的历史提交里曾含 `web/PROMPT*.md` 和 `web/config/runtime.json`。公开前请用不带旧历史的新提交（例如孤儿分支或全新仓库），不要直接公开旧历史
- [ ] 确认后再推送并改为公开；不要强推
