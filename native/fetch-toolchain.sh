#!/bin/bash
# 下载 uclibc 交叉工具链（A6P 变体 uclibc-a 唯一可用的编译器；zig 没有 uclibc 目标）
#
# 来源：penosext/Cloudpan 公开 releases 里的 Buildroot 2018.11 工具链，固定版本 + sha256，
# 不跟最新。解到 native/toolchains/<包名>/（该目录已 gitignore：约 62MB 压缩包、展开约 500MB）。
#
# 62MB 的 release 资源在这类网络上经常被中途限速到 0 字节，单条连接挂着不动，所以每一轮都是
# 「带限速判定的短超时 + 断点续传」，续到整包 sha256 对得上才算成功。
#
# 注意包内工具链通常是 x86_64-linux 的可执行文件：Windows / macOS 上解包成功也跑不起来。
# 脚本会真跑一次 gcc --version 判定，并把结论打出来（不在跑不了的机器上假装成功）。
#
# 用法：bash native/fetch-toolchain.sh
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
TC_ROOT="$ROOT/native/toolchains"
CACHE="$ROOT/tmp/toolchain-dl"

NAME="armv7-eabihf--uclibc--bleeding-edge-2018.11-1"
URL="https://github.com/penosext/Cloudpan/releases/download/toolchains/armv7-eabihf--uclibc--bleeding-edge-2018.11-1.tar.bz2"
SHA="380d0f3165ea3f939682ba2ae1cc221396eb2a7d5196e76a7320656551e1ae86"
ARCHIVE="$CACHE/$NAME.tar.bz2"
PART="$ARCHIVE.part"
ROUNDS=12

# python3 可能是 Windows「应用执行别名」的空壳，必须真跑一次才认
PY=""
for cand in python3 python; do
  p="$(command -v "$cand" 2>/dev/null || true)"
  [ -n "$p" ] || continue
  if "$p" -c 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)' >/dev/null 2>&1; then
    PY="$p"
    break
  fi
done
[ -n "$PY" ] || { printf '✗ 需要 python3（校验 sha256、解包回退）\n' >&2; exit 1; }

die() { printf '✗ %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

sha256_of() {
  "$PY" -c '
import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], "rb") as f:
    for b in iter(lambda: f.read(1 << 20), b""):
        h.update(b)
print(h.hexdigest())
' "$1"
}

size_of() {
  if [ -f "$1" ]; then
    wc -c < "$1" | tr -d ' \r\n'
  else
    echo 0
  fi
}

# 一轮：curl 续传（限速判定自动断开），失败改 python 续传；两种都只追加不重写
dl_round() {
  local have
  have="$(size_of "$PART")"
  say "  续传：已有 $have B"
  if command -v curl >/dev/null 2>&1; then
    if curl -fL -C - --speed-limit 4096 --speed-time 30 -m 600 -o "$PART" "$URL"; then
      return 0
    fi
    say '  curl 本轮中断，改走 python 续传'
  fi
  "$PY" -c '
import os, sys, urllib.request
url, out = sys.argv[1], sys.argv[2]
have = os.path.getsize(out) if os.path.exists(out) else 0
req = urllib.request.Request(url, headers={"User-Agent": "bridge-fetch/1.0"})
if have:
    req.add_header("Range", "bytes=%d-" % have)
with urllib.request.urlopen(req, timeout=120) as r, open(out, "ab") as f:
    while True:
        chunk = r.read(262144)
        if not chunk:
            break
        f.write(chunk)
' "$URL" "$PART" || true
  return 0
}

extract() { # extract <archive> <dest>：tar 优先，失败用 python 的 tarfile
  if tar -xf "$1" -C "$2" 2>/dev/null; then return 0; fi
  "$PY" -c '
import sys, tarfile
with tarfile.open(sys.argv[1], "r:*") as t:
    try:
        t.extractall(sys.argv[2], filter="fully_trusted")
    except TypeError:  # python < 3.12 没有 filter 参数
        t.extractall(sys.argv[2])
' "$1" "$2"
}

find_gcc() { # 包里 8.2.0 工具链同时提供 arm-linux-gcc 与 arm-buildroot-…-gcc
  for c in "$TC_ROOT/$NAME"/bin/arm-*-gcc; do
    if [ -x "$c" ]; then printf '%s\n' "$c"; return 0; fi
  done
  return 1
}

say '== uclibc 工具链 =='
if find_gcc >/dev/null; then
  say "  已解包：$TC_ROOT/$NAME"
else
  if [ -f "$ARCHIVE" ] && [ "$(sha256_of "$ARCHIVE")" = "$SHA" ]; then
    say "  复用缓存：$ARCHIVE"
  else
    mkdir -p "$CACHE"
    say "  下载 $URL"
    round=1
    while [ "$round" -le "$ROUNDS" ]; do
      say "  第 $round/$ROUNDS 轮"
      dl_round
      if [ -f "$PART" ] && [ "$(sha256_of "$PART")" = "$SHA" ]; then
        mv "$PART" "$ARCHIVE"
        say "  下载完成：$(size_of "$ARCHIVE") B"
        break
      fi
      round=$((round + 1))
      sleep 5
    done
    [ -f "$ARCHIVE" ] || die "工具链下载没拿到完整包（$URL）
  可手动下载后把压缩包放到 $ARCHIVE，或解到 $TC_ROOT/$NAME/ 再重跑本脚本"
    got="$(sha256_of "$ARCHIVE")"
    [ "$got" = "$SHA" ] || die "工具链 sha256 不符：得到 $got，期望 $SHA"
  fi
  say "  ✓ sha256 $SHA"
  tmpdir="$TC_ROOT/.unpack-$$"
  case "$tmpdir" in
    "$TC_ROOT"/.unpack-*) : ;;
    *) die "临时解包目录算出来不安全：$tmpdir" ;;
  esac
  mkdir -p "$tmpdir"
  say "  解包到 $TC_ROOT/$NAME"
  extract "$ARCHIVE" "$tmpdir" || { rm -rf "$tmpdir"; die "解包失败：$ARCHIVE"; }
  if [ -d "$tmpdir/$NAME" ]; then
    rm -rf "$TC_ROOT/$NAME"
    mv "$tmpdir/$NAME" "$TC_ROOT/$NAME"
  else
    mkdir -p "$TC_ROOT/$NAME"
    for e in "$tmpdir"/*; do mv "$e" "$TC_ROOT/$NAME/"; done
  fi
  rm -rf "$tmpdir"
fi

GCC="$(find_gcc || true)"
[ -n "$GCC" ] || die "$TC_ROOT/$NAME 里没有可执行的 bin/arm-*-gcc。
  常见原因：本机是 Windows（建不出符号链接，解包结果不完整），或包结构变了。
  换到 Linux 上重跑本脚本即可。"

say ''
say "gcc 前缀：$GCC"
if "$GCC" --version >/dev/null 2>&1; then
  "$GCC" --version | head -1
  say '→ 可以编 uclibc-a：bash native/build.sh uclibc-a'
else
  say '! 这个工具链在本机跑不起来（包内是可执行文件，通常只给 x86_64 Linux 用）'
  say '  换到 Linux 上跑本脚本即可编 uclibc-a；本机只能做静态检查'
  exit 3
fi
