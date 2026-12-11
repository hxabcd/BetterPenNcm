#!/bin/bash
# 按 ABI 出三个包：glibc-s（S7 / X5 / S6P）、glibc-x（X3S）、uclibc-a（A6P）。
#
# 一个包对应一个 ABI，包内 libs/ 平铺三件（bridge + vendor 的 libcurl / libsqlite3）：
# 装机装哪个由设备 ABI 决定，JS 只此一份、不为机型分叉。分包口径见
# docs/archive/PStore式机型适配.md §4；libs/ 的铺法见 scripts/stage_abi.py。
#
# 每轮先把 BPNCM_ABI 交给构建前置步骤（tools/dictpen-dev/config.toml 的 pre_steps 调
# stage_abi.py 铺 libs/），再调 scripts/build.sh（本身是 devctl build 的薄壳），最后把产出的
# .amr 挪到 build/abi/<variant>/ 下，三个包互不覆盖。
#
# 用法：
#   bash scripts/build_abi.sh                    # 三个变体依次出包
#   bash scripts/build_abi.sh --one glibc-x      # 只出一个变体
#   bash scripts/build_abi.sh --inspect          # 出包后顺带 devctl inspect（cert / libs 清单）
#   bash scripts/build_abi.sh --level pack       # 只打包（不预编译），参数透传给 scripts/build.sh
#
# 产物：build/abi/<variant>/<appid>.<x_y_z>.amr
# 装机：bash scripts/install.sh build/abi/glibc-s/<appid>.<x_y_z>.amr
set -e
PROJ="$(cd "$(dirname "$0")/.." && pwd)"; cd "$PROJ"

# 变体清单只认 native/profiles.json（与 stage_abi.py / inspect_elf.py 同一出处），不在这里写第二份
VARIANTS="$(python -c "import json,sys;print(' '.join(json.load(open(sys.argv[1],encoding='utf-8')).keys()))" native/profiles.json)" || {
  echo '✗ 读不到 native/profiles.json（按 ABI 出包的唯一出处）' >&2; exit 1; }
ONE=""
INSPECT=0
PASS_ARGS=()

while [ $# -gt 0 ]; do
  case "$1" in
  --one)
    [ $# -ge 2 ] || { echo '✗ --one 后面要跟变体名（见 native/profiles.json）' >&2; exit 1; }
    ONE="$2"; shift 2 ;;
  --inspect) INSPECT=1; shift ;;
  *) PASS_ARGS+=("$1"); shift ;;
  esac
done

[ -n "$ONE" ] && VARIANTS="$ONE"

# 每个变体的前置产物（bridge 与 vendor 库）必须先就位；缺了就明确说该跑哪条命令，不要编到一半才炸。
# --one 指定时是硬失败；整轮出包时缺哪个就跳过哪个（uclibc 工具链只能在 Linux 上跑），最后给汇总。
MISSING=()
READY=()
for v in $VARIANTS; do
  if [ -f "native/prebuilt/$v/libjsapi_bridge.so" ]; then
    READY+=("$v")
  elif [ -n "$ONE" ]; then
    echo "✗ 缺 native/prebuilt/$v/libjsapi_bridge.so —— 先跑 bash native/build.sh $v" >&2
    exit 1
  else
    echo "⚠ 跳过 $v：缺 native/prebuilt/$v/libjsapi_bridge.so（先 bash native/build.sh $v）" >&2
    MISSING+=("$v")
  fi
done
[ ${#READY[@]} -gt 0 ] || { echo '✗ 没有任何变体可出包' >&2; exit 1; }

inspect_amr() {
  local amr="$1"
  [ "$INSPECT" = 1 ] || return 0
  . "$PROJ/scripts/lib/dev.sh"
  local WS PY
  WS="$(dpd_find_workspace "$PROJ")" || return 0
  PY="$(dpd_python)" || return 0
  PYTHONIOENCODING="${PYTHONIOENCODING:-utf-8}" \
    "$PY" "$(dpd_winpath_py "$WS/tools/dictpen-dev/devctl.py")" \
    --project "$(dpd_winpath_py "$PROJ")" inspect "$amr"
}

cleanup() {
  # libs/ 是构建期目录：留着上一轮的库，下一次换变体构建前若不重新铺就会混装。
  # 收尾清空（stage_abi.py 每轮开头也会清），这样仓库里不会躺着一份"看着像产物"的 .so
  [ -d "$PROJ/libs" ] && find "$PROJ/libs" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
}
trap cleanup EXIT

for v in "${READY[@]}"; do
  echo "=== $v ==="
  export BPNCM_ABI="$v"
  bash scripts/build.sh ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
  # devctl build 不返回产物路径：取 build/ 下最新的 .amr（排除 build/abi、build/archive 等子目录）
  amr="$(ls -t build/*.amr 2>/dev/null | head -n 1 || true)"
  [ -n "$amr" ] || { echo "✗ $v 构建后没在 build/ 下找到 .amr" >&2; exit 1; }
  mkdir -p "build/abi/$v"
  mv -f "$amr" "build/abi/$v/"
  dest="build/abi/$v/$(basename "$amr")"
  echo "  → $dest"
  inspect_amr "$dest"
done

unset BPNCM_ABI
echo
echo "已出包 ${#READY[@]} 个（按设备 ABI 选）："
for v in "${READY[@]}"; do
  ls -l "build/abi/$v"/*.amr 2>/dev/null || true
done
if [ ${#MISSING[@]} -gt 0 ]; then
  echo
  echo "未出包：${MISSING[*]}（缺 native/prebuilt/<variant>/libjsapi_bridge.so）" >&2
  exit 1
fi
