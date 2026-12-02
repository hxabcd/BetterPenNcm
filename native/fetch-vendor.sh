#!/bin/bash
# 拉齐随包分发的第三方库原件，生成 native/vendor/SHA256SUMS
#
# 三个族各一份 curl / sqlite3（安装时 PMS 会把包内 .so 改名并加后缀，所以入库名保持原名）：
#   s6p —— S6P versionInfo（S7 / X5 / S6P 共用，armv7 glibc）
#   a6p —— A6P versionInfo（armv7 uClibc）
#   x3s —— X3S 真机 /usr/lib 的原件（aarch64 glibc；不用 P5 的 versionInfo：那两份要
#          GLIBC_2.34 + OpenSSL 3，X3S 装不上，见 docs/history/PStore式机型适配.md §2.2）
#
# 下载走 curl，失败回退 python（Windows 的 schannel 对 release-assets 主机会断 TLS）。
# 下载缓存留 tmp/vendor-dl/（tmp/ 已 gitignore），重复跑不会重复下载。
#
# 用法：bash native/fetch-vendor.sh
set -e
cd "$(dirname "$0")/.."
ROOT="$PWD"
VENDOR="$ROOT/native/vendor"
CACHE="$ROOT/tmp/vendor-dl"
SUMS="$VENDOR/SHA256SUMS"

S6P_URL="https://github.com/penosext/Cloudpan/releases/download/PenS6Pro/S6PversionInfo.tar.gz"
S6P_SHA="0a3d2788a4e7bcb91eda1ea0a819ccd11c0ef6344d03b69b8a7b3cfde68f1bee"
A6P_URL="https://github.com/penosext/Cloudpan/releases/download/PenA6Pro/A6PversionInfo.tar.gz"
A6P_SHA="aaaa307c674377d1805c6d6795803b728a25549b162ecbd0f869f75bfee0d45b"
CURL_INC_URL="https://codeload.github.com/curl/curl/tar.gz/refs/tags/curl-7_58_0"
CURL_INC_DIR="curl-curl-7_58_0"
SQLITE_INC_URL="https://www.sqlite.org/2017/sqlite-amalgamation-3210000.zip"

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
if [ -z "$PY" ]; then
  printf '✗ 需要 python3（校验 sha256 与 ELF，并作为 curl 失败时的下载回退）\n' >&2
  exit 1
fi

die() { printf '✗ %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

# ---- 下载 ----

dl_python() {
  "$PY" -c '
import sys, urllib.request
url, out = sys.argv[1], sys.argv[2]
req = urllib.request.Request(url, headers={"User-Agent": "bridge-fetch/1.0"})
with urllib.request.urlopen(req, timeout=180) as r, open(out + ".part", "wb") as f:
    while True:
        chunk = r.read(262144)
        if not chunk:
            break
        f.write(chunk)
' "$1" "$2"
}

dl() { # dl <url> <out>：已有文件就跳过（第二遍跑不再联网）
  if [ -f "$2" ]; then return 0; fi
  mkdir -p "$(dirname "$2")"
  rm -f "$2.part"
  if command -v curl >/dev/null 2>&1; then
    if curl -fsSL --retry 3 --retry-delay 3 -m 1800 -o "$2.part" "$1"; then
      mv "$2.part" "$2"
      say "  ↓ (curl) $(basename "$2")"
      return 0
    fi
    say "  curl 失败，改走 python 重试：$1"
  fi
  try=1
  while [ "$try" -le 5 ]; do
    if dl_python "$1" "$2" && [ -s "$2.part" ]; then
      mv "$2.part" "$2"
      say "  ↓ (python, 第 $try 次) $(basename "$2")"
      return 0
    fi
    rm -f "$2.part"
    say "  python 下载第 $try 次失败，3 秒后重试：$1"
    sleep 3
    try=$((try + 1))
  done
  die "下载失败：$1"
}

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

verify_sha() { # verify_sha <path> <want-sha> <label>
  got="$(sha256_of "$1")"
  [ "$got" = "$2" ] || die "$3 的 sha256 不符：得到 $got，期望 $2"
  say "  ✓ $3 sha256 $got"
}

# 三个族的 lib 必须是本族 ELF（class 1(32 位)/2(64 位)，machine 40(ARM)/183(AArch64)），
# SONAME 也要对：装机后 PMS 会改写库内嵌名，靠的正是这个字段。
#
# 这里不复用 native/tools/inspect_elf.py：那份判据是给 bridge 产物用的（NEEDED 白名单、
# 只许一个导出符号），而 vendor 的 libcurl / libsqlite3 本来就 NEEDED 一堆设备库，
# 套上去必然报错。共用的只有「ELF 头像什么」这件事，代价是十几行 struct 解包。
check_elf() { # check_elf <path> <class> <machine> [want-soname]
  "$PY" -c '
import struct, sys
path, want_class, want_machine = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
want_soname = sys.argv[4] if len(sys.argv) > 4 else ""
with open(path, "rb") as f:
    data = f.read()
if len(data) < 20 or data[:4] != b"\x7fELF":
    sys.exit("%s is not ELF" % path)
cls = data[4]
machine = struct.unpack("<H", data[18:20])[0]
if cls != want_class or machine != want_machine:
    sys.exit("%s is ELF%d machine=%d, want ELF%d machine=%d"
             % (path, cls * 32, machine, want_class * 32, want_machine))
if cls == 2:
    e_shoff, = struct.unpack_from("<Q", data, 40)
    e_shentsize, e_shnum, e_shstrndx = struct.unpack_from("<HHH", data, 58)
    sh_fmt = "<IIQQQQIIQQ"
else:
    e_shoff, = struct.unpack_from("<I", data, 32)
    e_shentsize, e_shnum, e_shstrndx = struct.unpack_from("<HHH", data, 46)
    sh_fmt = "<IIIIIIIIII"
shdrs = [struct.unpack_from(sh_fmt, data, e_shoff + i * e_shentsize) for i in range(e_shnum)]


def shname(sh):
    off = shdrs[e_shstrndx][4] + sh[0]
    return data[off:data.index(b"\0", off)].decode("utf-8", "replace")


sections = {shname(sh): sh for sh in shdrs}
if ".dynamic" not in sections or ".dynstr" not in sections:
    sys.exit("%s has no .dynamic/.dynstr" % path)
dyn, dynstr = sections[".dynamic"], sections[".dynstr"]
strtab = data[dynstr[4]:dynstr[4] + dynstr[5]]
soname = ""
off, ent = dyn[4], 16 if cls == 2 else 8
while True:
    tag, val = struct.unpack_from("<qQ" if cls == 2 else "<iI", data, off)
    off += ent
    if tag == 0:
        break
    if tag == 14:
        soname = strtab[val:strtab.index(b"\0", val)].decode("utf-8", "replace")
print("  ok %s ELF%d machine=%d SONAME=%s"
      % (path.rsplit("native/vendor/", 1)[-1], cls * 32, machine, soname or "(none)"))
if want_soname and soname != want_soname:
    sys.exit("%s 的 SONAME 是 %r，期望 %r" % (path, soname, want_soname))
' "$@"
}

unpack_versioninfo() { # unpack_versioninfo <tarball> <family>
  dest="$VENDOR/$2"
  mkdir -p "$dest"
  rm -rf "$dest/lib" "$dest/include"
  # 用 -x 让 tar 自己认压缩：A6PversionInfo.tar.gz 实际是未压缩 tar（首字节就是成员名）
  tar -xf "$1" -C "$dest"
  [ -f "$dest/lib/libcurl.so" ] || die "$2 包里没有 lib/libcurl.so"
  [ -f "$dest/lib/libsqlite3.so" ] || die "$2 包里没有 lib/libsqlite3.so"
}

# ---- 1. S6P / A6P ----

say '== S6P versionInfo =='
dl "$S6P_URL" "$CACHE/S6PversionInfo.tar.gz"
verify_sha "$CACHE/S6PversionInfo.tar.gz" "$S6P_SHA" 'S6PversionInfo.tar.gz'
unpack_versioninfo "$CACHE/S6PversionInfo.tar.gz" s6p
check_elf "$VENDOR/s6p/lib/libcurl.so" 1 40 libcurl.so.4
check_elf "$VENDOR/s6p/lib/libsqlite3.so" 1 40 libsqlite3.so.0

say '== A6P versionInfo =='
dl "$A6P_URL" "$CACHE/A6PversionInfo.tar.gz"
verify_sha "$CACHE/A6PversionInfo.tar.gz" "$A6P_SHA" 'A6PversionInfo.tar.gz'
unpack_versioninfo "$CACHE/A6PversionInfo.tar.gz" a6p
check_elf "$VENDOR/a6p/lib/libcurl.so" 1 40 libcurl.so.4
check_elf "$VENDOR/a6p/lib/libsqlite3.so" 1 40 libsqlite3.so.0

# ---- 2. X3S 设备原件（随仓库入库，不下载） ----

say '== X3S 设备原件 =='
mkdir -p "$VENDOR/x3s/lib"
[ -f "$VENDOR/x3s/lib/libcurl.so" ] || die '缺 native/vendor/x3s/lib/libcurl.so（X3S /usr/lib 的原件；用 devctl --device x3s get /usr/lib/libcurl.so.4 取回后改名入库）'
[ -f "$VENDOR/x3s/lib/libsqlite3.so" ] || die '缺 native/vendor/x3s/lib/libsqlite3.so（X3S /usr/lib 的原件；用 devctl --device x3s get /usr/lib/libsqlite3.so.0 取回后改名入库）'
check_elf "$VENDOR/x3s/lib/libcurl.so" 2 183 libcurl.so.4
check_elf "$VENDOR/x3s/lib/libsqlite3.so" 2 183 libsqlite3.so.0

# 头文件：curl 7.58.0 / sqlite 3.21.0 上游原件；下不到就借 S6P 的（bridge 只经 dlsym 调用
# 这两个库，头文件不参与编译，仅供对照真机库版本）
X3S_INC_NOTE=''
mkdir -p "$VENDOR/x3s/include"
if [ ! -f "$VENDOR/x3s/include/curl/curl.h" ]; then
  ok=0
  if dl "$CURL_INC_URL" "$CACHE/curl-7.58.0.tar.gz" 2>/dev/null &&
     tar -xf "$CACHE/curl-7.58.0.tar.gz" -C "$CACHE" 2>/dev/null &&
     [ -d "$CACHE/$CURL_INC_DIR/include/curl" ]; then
    rm -rf "$VENDOR/x3s/include/curl"
    cp -r "$CACHE/$CURL_INC_DIR/include/curl" "$VENDOR/x3s/include/curl"
    # 上游 include/curl 里带的两份构建期文件，对本仓库没有意义（.gitignore 还会影响入库）
    rm -f "$VENDOR/x3s/include/curl/.gitignore" "$VENDOR/x3s/include/curl/Makefile.am"
    ok=1
    say '  ← curl 7.58.0 头文件（codeload 源码包）'
  fi
  if [ "$ok" = 0 ]; then
    rm -rf "$VENDOR/x3s/include/curl"
    cp -r "$VENDOR/s6p/include/curl" "$VENDOR/x3s/include/curl"
    X3S_INC_NOTE='x3s 头文件借 s6p（curl）'
    say '  ! curl 7.58.0 头文件拿不到 → 借 s6p 的 include/curl'
  fi
fi
mkdir -p "$VENDOR/x3s/include/sqlite3"
if [ ! -f "$VENDOR/x3s/include/sqlite3/sqlite3.h" ]; then
  ok=0
  if dl "$SQLITE_INC_URL" "$CACHE/sqlite-amalgamation-3210000.zip" 2>/dev/null &&
     "$PY" -c '
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
for name in z.namelist():
    base = name.rsplit("/", 1)[-1]
    if base in ("sqlite3.h", "sqlite3ext.h"):
        open(sys.argv[2] + "/" + base, "wb").write(z.read(name))
' "$CACHE/sqlite-amalgamation-3210000.zip" "$VENDOR/x3s/include/sqlite3"; then
    ok=1
    say '  ← sqlite 3.21.0 头文件（sqlite.org amalgamation）'
  fi
  if [ "$ok" = 0 ]; then
    rm -rf "$VENDOR/x3s/include/sqlite3"
    cp -r "$VENDOR/s6p/include/sqlite3" "$VENDOR/x3s/include/sqlite3"
    X3S_INC_NOTE="${X3S_INC_NOTE:+$X3S_INC_NOTE，}x3s 头文件借 s6p（sqlite3）"
    say '  ! sqlite 3.21.0 头文件拿不到 → 借 s6p 的 include/sqlite3'
  fi
fi
[ -f "$VENDOR/x3s/include/sqlite3/sqlite3.h" ] || die '缺 native/vendor/x3s/include/sqlite3/sqlite3.h'

# ---- 3. SHA256SUMS ----

{
  printf '# native/vendor 的原件校验和（bash native/fetch-vendor.sh 生成，勿手改）\n#\n'
  printf '# s6p / a6p 来自 penosext/Cloudpan 的 versionInfo 包，下载后先校整包 sha256 再解包：\n'
  printf '#   S6P  %s\n#        整包 sha256 %s\n' "$S6P_URL" "$S6P_SHA"
  printf '#   A6P  %s\n#        整包 sha256 %s\n' "$A6P_URL" "$A6P_SHA"
  printf '# x3s 是 X3S 真机 /usr/lib 的原件（安装时 PMS 会改名加后缀，入库保持原名）：\n'
  printf '#   libcurl.so     ← /usr/lib/libcurl.so.4（curl 7.58 系）\n'
  printf '#   libsqlite3.so  ← /usr/lib/libsqlite3.so.0（3.21.0）\n'
  printf '#   头文件：%s\n' "${X3S_INC_NOTE:-curl 7.58.0 / sqlite 3.21.0 上游原件}"
  printf '#\n'
  printf '# 格式：<sha256>  <相对本目录的路径>\n'
  for fam in s6p a6p x3s; do
    for name in libcurl.so libsqlite3.so; do
      f="$VENDOR/$fam/lib/$name"
      [ -f "$f" ] || die "缺 $f"
      printf '%s  %s/lib/%s\n' "$(sha256_of "$f")" "$fam" "$name"
    done
  done
} > "$SUMS"

say ''
say '== 结果 =='
sed 's/^/  /' "$SUMS"
ls -l "$VENDOR"/*/lib/*.so
