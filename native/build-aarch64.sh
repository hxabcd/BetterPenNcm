#!/bin/bash
# 交叉编译 X3S 原生扩展 libjsapi_bpnnet.so（aarch64 / glibc 2.29）
#
# X3S（RK3566「CHERRY」）是 aarch64、glibc 2.29；S7/X5 是 armhf，不会加载这个 .so。
# 产物同时注册两个裸模块：
#   bpnnet  —— fs / http / process.exec 能力（JS 侧见 src/core/platform/bridge.js）
#   sqlite3 —— S7 同款 Database/Statement 最小面（见 native/csrc/sqlite3mod.c）
#
# zig 由 native/find-zig.sh 解析（顺序见该文件；两个交叉编译脚本共用一份）。
#
# 用法：bash native/build-aarch64.sh
# 产物：libs/arm64-cherry3566/libjsapi_bpnnet.so（aiot-cli 打包时原样进 .amr 的 libs/；
#       正常 `bash scripts/build.sh` 不需要 zig —— 产物已入库）
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"

. "$ROOT/native/find-zig.sh"

OUT_DIR="$ROOT/libs/arm64-cherry3566"
OUT="$OUT_DIR/libjsapi_bpnnet.so"
mkdir -p "$OUT_DIR"

# -g0 不生成 DWARF（避免本机绝对路径进 .so）；-Wl,-s 只 strip 符号表、保留 .dynsym 导出。
# 链接 stubs-aarch64 里的设备原件只为满足链接期符号解析：libquickjs 由宿主已加载，
# libcurl/libsqlite3 由 /usr/lib 同名 SONAME 满足。
# -DBPNNET_ARCH/-DBPNNET_SKU 把产物身份编进去（bpnnet.build 导出），换机型时一眼能看出
# 加载的是哪份产物，而不是只知道「import 成功了」。
"$ZIG" cc \
  -target aarch64-linux-gnu.2.29 -O2 -g0 -Wl,-s \
  -DBPNNET_ARCH='"aarch64"' -DBPNNET_SKU='"cherry3566"' \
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
  "$ROOT/native/stubs-aarch64/libquickjs.so" \
  "$ROOT/native/stubs-aarch64/libcurl.so.4" \
  "$ROOT/native/stubs-aarch64/libsqlite3.so.0" \
  -lpthread \
  -Wl,-soname,libjsapi_bpnnet.so

python "$ROOT/native/tools/inspect_elf.py" "$OUT"
ls -l "$OUT"
