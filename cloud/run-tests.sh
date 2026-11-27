#!/usr/bin/env bash
# 一键本地自测：不登录、不部署、不连接真实 Cloudflare 或任何推送服务（推送测试全部 mock fetch）。
set -euo pipefail
cd "$(dirname "$0")"

echo "== 语法检查 =="
python3 -m py_compile sync.py test/test_sync.py
node --check src/index.js
node --check src/push.js
node --check scripts/generate-vapid-keys.mjs
node --check test/worker.test.js
node --check test/push.test.js
node --check test/pipelines.test.js

echo "== sync.py unittest =="
python3 -m unittest discover -s test -p 'test_*.py' -v

echo "== Worker node:test =="
node --test test/worker.test.js

echo "== Web Push node:test =="
node --test test/push.test.js

echo "== Pipelines node:test =="
node --test test/pipelines.test.js

echo "== 全部通过 =="
