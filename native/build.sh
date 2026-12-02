#!/bin/bash
# 交叉编译 bridge 原生扩展，按 ABI 出三个变体
#
# 用法：bash native/build.sh [glibc-s|glibc-x|uclibc-a]
#       不给参数按 native/profiles.json 的顺序编全部；产物入 native/prebuilt/<variant>/
#       （scripts/stage_abi.py 把它铺进 libs/，装机包里就这一份 bridge）
#
# 三条不能改回去的约束：
#   1. DT_NEEDED 只允许 libc / libpthread / libdl。vendor 的 libcurl / libsqlite3 在运行期
#      dlopen（bridge_loader.c），libquickjs 的 JS_* 符号留作未定义、由宿主进程的全局符号域
#      解析（PStore 的 libjsapi_bridge.so 的 NEEDED 里也没有 libquickjs，真机上照样工作）。
#      所以链接时既不传 -lcurl / -lsqlite3，也不传任何 stub .so：不传，链接器就没有机会造出
#      对应的 NEEDED。zig 0.13 的链接参数白名单不接受 -Wl,--unresolved-symbols（会报
#      unsupported linker arg），-shared 本身就允许未定义符号，结果等价；判据由
#      inspect_elf.py 的 NEEDED 黑白名单兜住。
#   2. armv7 必须 -D_FILE_OFFSET_BITS=64：不加它，32 位 stat() 在真机上每次 EINVAL(22)，
#      现象是 exists 永远 false、下载读不到大小（实测 sizeof(struct stat)=88、
#      stat64=104，见 docs/X5适配.md §2.2）。aarch64 本来就是 64 位，不需要。
#   3. -Wl,--version-script=native/exports.map 只导出 custom_init_jsapis：否则 zig 的
#      compiler_rt 会带进数百个导出符号，与宿主进程同名符号互相插桩。
#
# zig 路径由 native/find-zig.sh 解析（$ZIG 可显式指定）；uclibc 用 native/toolchains/ 下的
# 厂商工具链（bash native/fetch-toolchain.sh 下载）。
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
NATIVE="$ROOT/native"
PROFILES="$NATIVE/profiles.json"
OUT_ROOT="$NATIVE/prebuilt"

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
[ -n "$PY" ] || { printf '✗ 需要 python3（解析 profiles.json、跑 inspect_elf.py）\n' >&2; exit 1; }

die() { printf '✗ %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

profile_field() { # profile_field <variant> <field>：字段不存在给空串
  "$PY" -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    prof = json.load(f)
if sys.argv[2] not in prof:
    sys.exit("profiles.json 里没有变体 " + sys.argv[2])
val = prof[sys.argv[2]].get(sys.argv[3])
print(val if isinstance(val, str) else "")
' "$PROFILES" "$1" "$2"
}

SRCS="$NATIVE/csrc/bridge.c $NATIVE/csrc/bridge_common.c $NATIVE/csrc/bridge_fs.c \
$NATIVE/csrc/bridge_exec.c $NATIVE/csrc/bridge_http.c $NATIVE/csrc/bridge_job.c \
$NATIVE/csrc/bridge_db.c $NATIVE/csrc/bridge_loader.c"

COMMON="-O2 -g0 -fPIC -shared -fvisibility=hidden -Wl,-s
  -D_GNU_SOURCE
  -Wl,--version-script=$NATIVE/exports.map
  -Wl,-soname,libjsapi_bridge.so
  -I $NATIVE/iot-miniapp-sdk/include"

build_zig() { # build_zig <variant> <target> <extra-flags>
  . "$NATIVE/find-zig.sh"
  out="$OUT_ROOT/$1/libjsapi_bridge.so"
  mkdir -p "$(dirname "$out")"
  say "[$1] zig cc -target $2 $3"
  # shellcheck disable=SC2086
  "$ZIG" cc -target "$2" $COMMON $3 -o "$out" $SRCS -lpthread -ldl
}

build_uclibc() { # build_uclibc <variant> <toolchain-dir-name> <extra-flags>
  tc="$NATIVE/toolchains/$2"
  gcc=""
  for c in "$tc"/bin/arm-*-gcc; do
    if [ -x "$c" ]; then gcc="$c"; break; fi
  done
  [ -n "$gcc" ] || die "[$1] 找不到 $tc/bin/arm-*-gcc（先跑 bash native/fetch-toolchain.sh）"
  out="$OUT_ROOT/$1/libjsapi_bridge.so"
  mkdir -p "$(dirname "$out")"
  say "[$1] $gcc $3"
  # shellcheck disable=SC2086
  "$gcc" $COMMON $3 -o "$out" $SRCS -lpthread -ldl
}

build_one() {
  variant="$1"
  target="$(profile_field "$variant" target)"
  toolchain="$(profile_field "$variant" toolchain)"
  [ -n "$target$toolchain" ] || die "[$variant] profiles.json 既没有 target 也没有 toolchain"
  arch="$target$toolchain"
  case "$arch" in
    *aarch64*) extra="" ;;
    *) extra="-D_FILE_OFFSET_BITS=64" ;;
  esac
  if [ -n "$target" ]; then
    build_zig "$variant" "$target" "$extra"
  else
    build_uclibc "$variant" "$toolchain" "$extra"
  fi
  out="$OUT_ROOT/$variant/libjsapi_bridge.so"
  "$PY" "$NATIVE/tools/inspect_elf.py" "$out" --variant "$variant"
  say "[$variant] ok $(ls -l "$out" | awk '{print $5}') B  $out"
}

variants="$*"
if [ -z "$variants" ]; then
  variants="$("$PY" -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    print(" ".join(json.load(f).keys()))
' "$PROFILES")"
fi
for v in $variants; do
  build_one "$v"
done
say ''
say '== 产物 =='
ls -l "$OUT_ROOT"/*/libjsapi_bridge.so
