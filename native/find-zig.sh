#!/bin/bash
# 解析 zig 可执行文件路径，赋给 $ZIG。native/build.sh 用它，不自己维护一套查找顺序。
#
# 解析顺序：
#   1. $ZIG（显式指定）
#   2. 仓库根 .venv-zig/bin/zig（python -m venv .venv-zig && .venv-zig/bin/pip install ziglang）
#   3. PATH 里的 zig
#   4. 工作区便携 zig（tools/zig/zig-windows-x86_64-*/zig.exe，内部开发环境才有；公开克隆没有）
#
# 用法：`cd` 到仓库根、设好 $ROOT 之后 `. "$ROOT/native/find-zig.sh"`。找不到时直接 exit 1。

_zig=""
if [ -n "${ZIG:-}" ]; then
  # 显式指定的不会静默跳过：指错了（不可执行）就报错，否则会悄悄用别的 zig 编出别的产物
  if [ ! -x "$ZIG" ]; then
    printf '✗ $ZIG 指向的不是可执行文件：%s\n' "$ZIG" >&2
    exit 1
  fi
  _zig="$ZIG"
elif [ -x "$ROOT/.venv-zig/bin/zig" ]; then
  _zig="$ROOT/.venv-zig/bin/zig"
elif command -v zig >/dev/null 2>&1; then
  _zig="$(command -v zig)"
elif [ -f "$ROOT/scripts/lib/dev.sh" ]; then
  # 工作区便携 zig：只在内部开发环境存在；找不到就继续往下走、由下面的报错兜底
  _ws="$(bash -c '. "$1/scripts/lib/dev.sh" >/dev/null 2>&1 && dpd_find_workspace "$1"' _ "$ROOT" 2>/dev/null || true)"
  if [ -n "$_ws" ]; then
    for _cand in "$_ws"/tools/zig/*/zig.exe "$_ws"/tools/zig/*/zig; do
      if [ -x "$_cand" ]; then _zig="$_cand"; break; fi
    done
  fi
fi
if [ -z "$_zig" ]; then
  printf '✗ 找不到 zig：设 $ZIG，或按 native/README.md 装 .venv-zig\n' >&2
  exit 1
fi
ZIG="$_zig"
