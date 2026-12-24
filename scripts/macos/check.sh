#!/usr/bin/env bash
# macOS 真机检查，在仓库根目录运行：bash scripts/macos/check.sh [--app /Applications/PalDock.app]
# 用离线的模拟执行器，不需要账号，不调模型。结果打成 paldock-macos-results.zip。
# --app：另外用装好的应用跑一遍端到端冒烟。先退出正在用的 PalDock。
set -u
cd "$(dirname "$0")/../.."
OUT="$(pwd)/paldock-macos-results"
APP=""
[ "${1:-}" = "--app" ] && APP="${2:-/Applications/PalDock.app}"
rm -rf "$OUT" && mkdir -p "$OUT"

step() { printf '\n==== %s ====\n' "$1" | tee -a "$OUT/run.log"; }
run() { # 记下命令、输出和退出码；没过也接着跑后面的
  echo "\$ $*" >> "$OUT/run.log"
  "$@" >> "$OUT/run.log" 2>&1
  local code=$?
  echo "exit=$code" | tee -a "$OUT/run.log"
  return $code
}

step "1. 环境"
{
  echo "date: $(date -u +%FT%TZ)"
  echo "macOS: $(sw_vers -productVersion) ($(uname -m))"
  echo "node: $(node -v 2>&1)"
  echo "pnpm: $(pnpm -v 2>&1)"
  echo "git: $(git --version 2>&1)"
  echo "commit: $(git rev-parse --short HEAD 2>/dev/null || echo '不是 git 仓库')"
} | tee "$OUT/environment.txt"

step "2. 装依赖，下载 Electron"
run pnpm install --frozen-lockfile
# Electron 到第一次运行才下载，断了会让后面的冒烟起不来（2026-11-25 真机上遇到过），先下好
ELECTRON_PKG="$(node -e "console.log(require('path').dirname(require.resolve('electron/package.json', { paths: ['apps/desktop'] })))")"
for attempt in 1 2 3; do
  run node "$ELECTRON_PKG/install.js" && break
  echo "Electron 第 $attempt 次没下载下来，再试" | tee -a "$OUT/run.log"
  sleep 5
done

step "3. 构建和全部用例"
run pnpm build
run pnpm test

step "4. 端到端冒烟：源码（会弹出窗口，别动它）"
run node scripts/ux/e2e-smoke.mjs --out "$OUT/smoke-source"

if [ -n "$APP" ]; then
  step "5. 端到端冒烟：装好的应用"
  run env PALDOCK_APP_EXECUTABLE="$APP/Contents/MacOS/PalDock" node scripts/ux/e2e-smoke.mjs --out "$OUT/smoke-app"
  { codesign -dv --verbose=2 "$APP"; spctl -a -vv -t exec "$APP"; } > "$OUT/signing.txt" 2>&1
fi

step "6. 找执行器（版本、登没登录；不发起对话，不耗额度）"
node packages/runtime-codex/dist/probe.js > "$OUT/codex.json" 2>&1
node packages/runtime-claude/dist/probe.js > "$OUT/claude.json" 2>&1

step "7. 钥匙串（只用随机的假内容，跑完删掉）"
run node scripts/p2/credential-check.mjs
[ -f p2-credential-check.json ] && cp p2-credential-check.json "$OUT/"

# 路径里有测试者的用户名，换成 ~ 再打包；截图里是临时的演示项目
find "$OUT" -type f ! -name '*.png' -exec perl -pi -e 'BEGIN { $home = quotemeta $ENV{HOME} } s/$home/~/g' {} +
rm -f paldock-macos-results.zip
zip -qr paldock-macos-results.zip paldock-macos-results
step "跑完了：$(pwd)/paldock-macos-results.zip"
