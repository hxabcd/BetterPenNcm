#!/bin/bash
# 交叉编译 X5 原生扩展 libjsapi_bpnnet.so（armhf / glibc 2.23）
#
# X5（Cvitek CV1826「Cherry」，Cortex-A7）是 armhf、glibc 2.23；X3S 是 aarch64、glibc 2.29。
# 同一份 C 源码编两份产物，平台目录名写在包的 libs/<平台>/ 里、由设备侧 PMS 认出后改名成 libs/：
# X3S = arm64-cherry3566、X5 = arm-coco。两个名字都是从各自固件自带的预设包里抄来的
# （/etc/miniapp/resources/presetpkgs/*.amr 内的 libs/<平台>/libjsapi_*.so），不是猜的——
# 名字写错的后果是静默不加载：import('bpnnet') 会退到 framework/js_modules 里找同名 JS 模块并失败。
#
# 与 aarch64 版的唯一差别是链接方式之外的三件事：
#   1. 目标三元组 arm-linux-gnueabihf.2.23
#   2. 桩来自 native/stubs-armhf/（X5 设备 /usr/lib 原件，sha256 见 native/README.md）
#   3. 产物落 libs/arm-coco/
#
# zig 解析顺序：
#   1. $ZIG（显式指定）
#   2. 仓库根 .venv-zig/bin/zig（python -m venv .venv-zig && .venv-zig/bin/pip install ziglang）
#   3. PATH 里的 zig
#   4. 工作区便携 zig（tools/zig/zig-windows-x86_64-*/zig.exe，内部开发环境才有）
#
# 用法：bash native/build-armhf.sh
# 产物：libs/arm-coco/libjsapi_bpnnet.so（aiot-cli 打包时把 libs/ 整树逐字进 .amr）
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"

ZIG="${ZIG:-}"
if [ -z "$ZIG" ] && [ -x "$ROOT/.venv-zig/bin/zig" ]; then
  ZIG="$ROOT/.venv-zig/bin/zig"
fi
if [ -z "$ZIG" ] && command -v zig >/dev/null 2>&1; then
  ZIG="$(command -v zig)"
fi
if [ -z "$ZIG" ] && [ -f "$ROOT/scripts/lib/dev.sh" ]; then
  # 工作区便携 zig：只在内部开发环境存在，找不到就继续往下走、由下面的报错兜底
  WS="$(bash -c '. "$1/scripts/lib/dev.sh" >/dev/null 2>&1 && dpd_find_workspace "$1"' _ "$ROOT" 2>/dev/null || true)"
  if [ -n "$WS" ]; then
    for z in "$WS"/tools/zig/*/zig.exe "$WS"/tools/zig/*/zig; do
      if [ -x "$z" ]; then ZIG="$z"; break; fi
    done
  fi
fi
if [ -z "$ZIG" ]; then
  printf '✗ 找不到 zig：设 $ZIG，或按 native/README.md 装 .venv-zig\n' >&2
  exit 1
fi

OUT_DIR="$ROOT/libs/arm-coco"
OUT="$OUT_DIR/libjsapi_bpnnet.so"
mkdir -p "$OUT_DIR"

# -g0 不生成 DWARF（避免本机绝对路径进 .so）；-Wl,-s 只 strip 符号表、保留 .dynsym 导出。
# 三个桩只满足链接期符号解析，运行期由设备 /usr/lib 的同名 SONAME 满足。
#
# -D_FILE_OFFSET_BITS=64 是 armhf 专有的必需项，不是「顺手加个现代选项」：不加大它，
# zig 交叉编译出的 32 位 `stat()` 在 X5（glibc 2.23 armhf）上**每次都 EINVAL(22)** ——
# 实测 `sizeof(struct stat)=88`、`stat("/") r=-1 errno=22`，而同一设备上 `stat64()` 正常
# （`sizeof=104`，r=0）。现象是 fs 能力全废：exists 永远 false、下载进度读不到大小。
# 加了之后 stat/fstat 走 __xstat64，与设备 libc 的版本常量对得上。aarch64 不需要（LP64 本来就是 64 位）。
"$ZIG" cc \
  -target arm-linux-gnueabihf.2.23 -O2 -g0 -Wl,-s \
  -D_FILE_OFFSET_BITS=64 \
  -Wl,--version-script="$ROOT/native/exports.map" \
  -fPIC -shared -fvisibility=hidden \
  -I "$ROOT/native/iot-miniapp-sdk/include" \
  -o "$OUT" \
  "$ROOT/native/csrc/bpnnet.c" \
  "$ROOT/native/csrc/bpnnet_common.c" \
  "$ROOT/native/csrc/bpnnet_fs.c" \
  "$ROOT/native/csrc/bpnnet_exec.c" \
  "$ROOT/native/csrc/bpnnet_http.c" \
  "$ROOT/native/csrc/bpnnet_job.c" \
  "$ROOT/native/csrc/sqlite3mod.c" \
  "$ROOT/native/stubs-armhf/libquickjs.so" \
  "$ROOT/native/stubs-armhf/libcurl.so.4" \
  "$ROOT/native/stubs-armhf/libsqlite3.so.0" \
  -lpthread \
  -Wl,-soname,libjsapi_bpnnet.so

python "$ROOT/native/tools/inspect_elf.py" "$OUT"
ls -l "$OUT"
