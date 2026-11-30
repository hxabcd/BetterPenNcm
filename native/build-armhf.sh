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
# zig 由 native/find-zig.sh 解析（顺序见该文件；两个交叉编译脚本共用一份）。
#
# 用法：bash native/build-armhf.sh
# 产物：libs/arm-coco/libjsapi_bpnnet.so（aiot-cli 打包时把 libs/ 整树逐字进 .amr）
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"

. "$ROOT/native/find-zig.sh"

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
  -DBPNNET_ARCH='"arm"' -DBPNNET_SKU='"coco"' \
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
