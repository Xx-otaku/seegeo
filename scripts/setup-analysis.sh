#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))' || {
  echo '分析导出需要 Python 3.9 或更新版本。安装后重新运行 Setup.command。' >&2
  exit 1
}
rm -f .runtime/analysis/ready
python3 -m venv .runtime/analysis
.runtime/analysis/bin/python -m pip install -r analysis/requirements.txt
.runtime/analysis/bin/python -c 'import openpyxl, tldextract'
touch .runtime/analysis/ready
