#!/usr/bin/env bash
# dsh-mac-ocr 卸载脚本：还原被补丁修改的 DeepSeek 适配器
# 用法: bash uninstall.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

node "$HERE/patch-deepseek-image-ocr.mjs" --revert

echo ""
echo "已还原适配器。请重启 dsh web 服务（Ctrl+C 后重新运行 dsh web）后生效。"
