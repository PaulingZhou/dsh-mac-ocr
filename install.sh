#!/usr/bin/env bash
# dsh-mac-ocr 一键安装脚本
# 用法: bash install.sh   （在解压后的包目录里运行）
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

echo "==> [1/4] 环境检查"
MACOS_MAJOR="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
if [ -z "$MACOS_MAJOR" ] || [ "$MACOS_MAJOR" -lt 13 ]; then
  echo "✗ 需要 macOS 13 (Ventura) 或更高版本（Vision 框架中文 OCR 的最低要求）。当前: $(sw_vers -productVersion 2>/dev/null || echo 未知)"
  exit 1
fi
echo "  ✓ macOS $(sw_vers -productVersion)"

if ! command -v node >/dev/null; then
  echo "✗ 未找到 node。请先安装 Node.js（DSH 本身也需要）。"
  exit 1
fi
echo "  ✓ node $(node --version)"

# 确认能找到 DSH 适配器文件
if ! node "$HERE/patch-deepseek-image-ocr.mjs" --list-targets | grep -q .; then
  echo "✗ 未定位到 dsh-llm-deepseek 适配器。"
  echo "  请确认 DSH 已安装；若装在非常规位置，可设置环境变量 DSH_LLM_DEEPSEEK_INDEX=<index.js 路径> 后重试。"
  exit 1
fi
echo "  ✓ 已定位 DSH 适配器: $(node "$HERE/patch-deepseek-image-ocr.mjs" --list-targets | head -1)"

echo "==> [2/4] 准备 macocr 识别工具"
NEED_COMPILE=1
if [ -x "$HERE/macocr" ]; then
  case "$(uname -m)" in
    arm64)   file "$HERE/macocr" | grep -q "arm64" && NEED_COMPILE=0 ;;
    x86_64)  file "$HERE/macocr" | grep -q "x86_64" && NEED_COMPILE=0 ;;
  esac
fi

if [ "$NEED_COMPILE" = "1" ]; then
  if ! command -v swiftc >/dev/null; then
    echo "✗ 需要 swiftc 来编译 macocr（本机没有匹配架构的预编译版本）。"
    echo "  请先安装 Xcode 命令行工具: xcode-select --install"
    exit 1
  fi
  echo "  → 编译 macocr（首次约 10-30 秒）..."
  if ! swiftc -O macocr.swift -o macocr; then
    echo "  → 普通编译失败，改用包内模块缓存重试..."
    mkdir -p "$HERE/.build-cache"
    TMPDIR="$HERE/.build-cache" swiftc -O -module-cache-path "$HERE/.build-cache/modules" macocr.swift -o macocr
    rm -rf "$HERE/.build-cache"
  fi
  echo "  ✓ macocr 编译完成"
else
  echo "  ✓ 使用预编译 macocr（架构匹配）"
fi

echo "==> [3/4] 打 DeepSeek 适配器补丁"
node "$HERE/patch-deepseek-image-ocr.mjs"

echo "==> [4/4] 完成"
echo ""
echo "最后一步：重启 dsh web 服务（在运行 dsh web 的终端里 Ctrl+C，然后重新运行 dsh web）。"
echo "重启后即可在聊天框直接粘贴图片，图片会先经本地 OCR 转成文字再发给模型。"
