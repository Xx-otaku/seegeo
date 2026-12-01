#!/bin/sh
set -eu
SEEGEO_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$SEEGEO_ROOT/scripts/runtime.sh"
echo '安装锁定依赖并构建 seegeo…'
npm ci
npm run build
if ! sh "$SEEGEO_ROOT/scripts/setup-analysis.sh"; then
  echo '分析环境安装失败，SeeGeo 仍可启动。修复 Python 或网络后重新运行 Setup.command。' >&2
fi
echo '准备完成。双击 Start.command 启动。'
