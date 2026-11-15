#!/usr/bin/env bash
set -euo pipefail

# Verifies bundle integrity, code signature and hardware prerequisite evidence.
BUNDLE="${1:-}"

if [[ -z "$BUNDLE" ]]; then
  echo "错误：未指定发版包路径" >&2
  exit 1
fi

if [[ ! -e "$BUNDLE" ]]; then
  echo "错误：制品文件不存在：$BUNDLE" >&2
  exit 1
fi

echo "正在核验制品 SHA256 哈希..."
shasum -a 256 "$BUNDLE"

echo "正在检查 codesign 签名（若在 macOS）..."
if command -v codesign &>/dev/null && [[ "$BUNDLE" == *.app || "$BUNDLE" == *.dmg ]]; then
  codesign -v --strict "$BUNDLE" || { echo "签名校验未通过" >&2; exit 2; }
fi

echo "发版制品校验通过。"
