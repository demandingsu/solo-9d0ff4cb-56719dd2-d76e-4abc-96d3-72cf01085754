#!/usr/bin/env bash
# 项目自测入口：Python 服务测试 + WAV/换麦单元测试 + 浏览器端到端测试（含换麦三场景）。
# 用法：bash selftest/run_checks.sh
#
# 端到端测试需要：
#   1) python3 可导入 flask、gunicorn（requirements.txt）
#   2) Node.js 18+
#   3) Playwright 与 Chromium：
#        npm install playwright && npx playwright install chromium
#      （或设置 PLAYWRIGHT_MODULE 指向 playwright 入口、CHROME_BIN 指向可执行文件）
set -u
cd "$(dirname "$0")/.." || exit 1

# 本机沙箱把 Python 依赖装在 /tmp/pylibs（非交付物）；存在时追加到 PYTHONPATH。
if [ -d /tmp/pylibs ]; then
  export PYTHONPATH="/tmp/pylibs:${PYTHONPATH:-}"
fi

echo "== [1/4] Flask 服务测试 =="
PYTHONPATH="${PYTHONPATH:-}:$(pwd)" python3 -m unittest tests.test_server -v || exit 1

echo "== [2/4] WAV 编解码/拼接 + 换麦会话单元测试 =="
node --test tests/wav.test.mjs tests/switch.test.mjs || exit 1

echo "== [3/4] 浏览器端到端测试（原有 5 场景回归） =="
HAS_PW=0
if [ -n "${PLAYWRIGHT_MODULE:-}" ]; then HAS_PW=1; fi
if node --input-type=module -e "await import('playwright')" >/dev/null 2>&1; then HAS_PW=1; fi
if [ -f /tmp/pwtools/node_modules/playwright/index.mjs ]; then HAS_PW=1; fi
if [ "$HAS_PW" -eq 1 ]; then
  node selftest/e2e.mjs || exit 1

  echo "== [4/4] 换麦专项端到端（成功 / 准备失败 / 等待中停录） =="
  node selftest/switch-e2e.mjs || exit 1
else
  echo "跳过 E2E：未找到 playwright。安装后重试：npm install playwright && npx playwright install chromium"
fi

echo "全部自测完成。"
