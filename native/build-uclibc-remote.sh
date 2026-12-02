#!/bin/bash
# 在远程 Linux 主机上编 uclibc-a（A6P）产物。
#
# 为什么需要它：A6P 用厂商的 Buildroot 2018.11 uClibc 工具链，而那套 gcc 是 **x86_64 Linux
# 可执行文件**——Windows / macOS 上解包也跑不起来（native/fetch-toolchain.sh 会实跑一次
# gcc --version 判定并如实报错）。所以借一台 Linux 主机：传源码 → 远端按同一 URL / sha256
# 下工具链 → 用厂商 gcc 编 → 只把 native/prebuilt/uclibc-a/libjsapi_bridge.so 拉回来。
# 工具链与中间产物留在远端远端目录（可删），不入库。
#
# 用法：
#   bash native/build-uclibc-remote.sh svr                    # svr = ~/.ssh/config 里的主机
#   BPNCM_REMOTE_DIR=/opt/bpncm bash native/build-uclibc-remote.sh root@10.0.0.5
#
# 前置：目标机是 Linux（x86_64 或 aarch64 均可，只要厂商工具链能跑）、有 bash / tar / curl /
# sha256sum / python3、免密 ssh，磁盘约 700MB 余量。
set -e
HOST="${1:?用法: bash native/build-uclibc-remote.sh <ssh主机>（见 ~/.ssh/config）}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RDIR="${BPNCM_REMOTE_DIR:-/root/bpncm-uclibc}"
TC_NAME="armv7-eabihf--uclibc--bleeding-edge-2018.11-1"
TC_URL="https://github.com/penosext/Cloudpan/releases/download/toolchains/${TC_NAME}.tar.bz2"
TC_SHA="380d0f3165ea3f939682ba2ae1cc221396eb2a7d5196e76a7320656551e1ae86"
OUT="$ROOT/native/prebuilt/uclibc-a"

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

command -v ssh >/dev/null 2>&1 || die 'ssh 不在 PATH'
ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" 'uname -s' >/dev/null 2>&1 ||
  die "连不上 $HOST（先配好免密登录，或手动 ssh $HOST 一次）"

# 源码 + vendor 不需要（uclibc 变体同样只链接 libc / libpthread / libdl），只要 csrc / 头文件 /
# 导出表 / profiles.json（inspect_elf 读它推架构）/ inspect_elf.py（远端先自检一遍）
say "==> 传源码到 $HOST:$RDIR/src"
ssh "$HOST" "rm -rf '$RDIR/src' && mkdir -p '$RDIR/src'"
tar -C "$ROOT/native" -cf - csrc iot-miniapp-sdk exports.map profiles.json tools/inspect_elf.py |
  ssh "$HOST" "tar -C '$RDIR/src' -xf -"

say "==> 远端编 uclibc-a（首次会下 62MB 工具链）"
ssh "$HOST" "RDIR='$RDIR' TC_URL='$TC_URL' TC_SHA='$TC_SHA' TC_NAME='$TC_NAME' bash -s" <<'REMOTE'
set -e
cd "$RDIR"
mkdir -p toolchain out

find_gcc() { ls toolchain/*/bin/*-gcc 2>/dev/null | grep -v 'g++' | head -n 1; }

gcc="$(find_gcc || true)"
if [ -z "$gcc" ]; then
  if [ ! -f "$TC_NAME.tar.bz2" ]; then
    printf '  下载 %s\n' "$TC_NAME.tar.bz2"
    curl -fsSL -o "$TC_NAME.tar.bz2.part" "$TC_URL"
    mv "$TC_NAME.tar.bz2.part" "$TC_NAME.tar.bz2"
  fi
  printf '  校验 sha256\n'
  printf '%s  %s\n' "$TC_SHA" "$TC_NAME.tar.bz2" | sha256sum -c -
  rm -rf toolchain && mkdir -p toolchain
  printf '  解包\n'
  tar -xjf "$TC_NAME.tar.bz2" -C toolchain
  gcc="$(find_gcc)"
fi
[ -n "$gcc" ] || { printf '✗ 工具链里找不到 *-gcc\n' >&2; exit 1; }
printf '  编译器: %s\n' "$gcc"
"$gcc" --version | head -n 1

# 与 native/build.sh 的 uclibc 分支同一组编译项：armv7 必须 -D_FILE_OFFSET_BITS=64
# （否则真机上 32 位 stat() 每次 EINVAL，Datas.exists 永远 false），导出表只留 custom_init_jsapis
"$gcc" -O2 -g0 -fPIC -shared -fvisibility=hidden -Wl,-s \
  -D_GNU_SOURCE -D_FILE_OFFSET_BITS=64 \
  -I src/iot-miniapp-sdk/include \
  -Wl,--version-script=src/exports.map \
  -Wl,-soname,libjsapi_bridge.so \
  -o out/libjsapi_bridge.so \
  src/csrc/bridge.c src/csrc/bridge_common.c src/csrc/bridge_fs.c \
  src/csrc/bridge_exec.c src/csrc/bridge_http.c src/csrc/bridge_job.c \
  src/csrc/bridge_db.c src/csrc/bridge_loader.c \
  -lpthread -ldl

printf '\n--- inspect_elf（远端）---\n'
python3 src/tools/inspect_elf.py out/libjsapi_bridge.so --variant uclibc-a
REMOTE

say "==> 拉回产物"
mkdir -p "$OUT"
scp -q "$HOST:$RDIR/out/libjsapi_bridge.so" "$OUT/libjsapi_bridge.so"

say "==> 本地复核（Windows 侧再验一遍，避免传输截断）"
python "$ROOT/native/tools/inspect_elf.py" "$OUT/libjsapi_bridge.so" --variant uclibc-a || \
  python3 "$ROOT/native/tools/inspect_elf.py" "$OUT/libjsapi_bridge.so" --variant uclibc-a

say ""
say "产物：$OUT/libjsapi_bridge.so"
say "出包：bash scripts/build_abi.sh --one uclibc-a"
say "远端清理（不再需要时）：ssh $HOST 'rm -rf $RDIR'"
