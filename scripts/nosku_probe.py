#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把一个已构建的 .amr 重打成「无 sku」形态，作为新机型的试探包。

平台按 `libs/<arch>-<sku>/` 找本机那一层，`<sku>` 是编 miniapp 时的 `-DJQUICK_TARGET_SKU=`
（工作区 `docs/posc-docs/jsapi/arch.md:20-30`）：X3S = `arm64-cherry3566`、X5 = `arm-coco`。
sku 猜错的表现是静默不加载（`import('bpnnet')` 直接抛错），没有中间态。这个脚本产出
`libs/<arch>/` 形态的包，把「产物层不对」和「命名层不对」分开：

  能加载   → 架构与产物对，只是 sku 命名问题
  不能加载 → 产物层本身不对

只改包里 `libs/` 的目录名与 `manifest.json` 的 `cert` 键，不动任何字节码 /
`.so` 内容。输入包不修改，重打包后用 `devctl inspect <包>` 校验 cert。

用法：
  python scripts/nosku_probe.py build/8000200708310039.0_1_0.amr
  python scripts/nosku_probe.py <包> -o build/nosku/8000200708310039.0_1_0.amr
  python scripts/nosku_probe.py <包> --keep-sku     # 两种形态并存，验优先级

`-o` 的文件名要保持 `<appid>.<ver>.amr`：`devctl` 拿文件名与 manifest 的 appid 对账，
名字对不上会判成装错包。

形态说明、装机命令与未验证项见 `native/README.md`「带 sku 与无 sku 两种目录形态」。
"""
import argparse
import json
import os
import sys
import zipfile

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

PROJ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 包内 libs/ 下这一层才是平台目录；其余（如 libs/libjsapi_x.so）是拍平后的形态
LIBS_PREFIX = "libs/"


class PackError(Exception):
    """输入不是可处理的 .amr，或包内没有可改写的平台目录。"""


def platform_map(names):
    """返回 {原平台目录名: 无 sku 目录名}；只收 libs/<层级>/<文件> 形态。"""
    dirs = set()
    for n in names:
        if not n.startswith(LIBS_PREFIX) or n.endswith("/"):
            continue
        parts = n.split("/")
        if len(parts) < 3 or not parts[1]:
            continue
        dirs.add(parts[1])

    plain = {d for d in dirs if "-" not in d}
    out = {}
    target_owner = {}
    for d in sorted(dirs):
        if d in plain:
            continue
        arch = d.split("-", 1)[0]
        if arch in plain:
            raise PackError(
                "包内已有 %s%s/，%s 改名后会与它同目录" % (LIBS_PREFIX, arch, d)
            )
        if arch in target_owner:
            raise PackError(
                "平台目录 %s 与 %s 会映射到同一个 %s/ —— 同一个 arch 只能留一份产物"
                % (target_owner[arch], d, arch)
            )
        target_owner[arch] = d
        out[d] = arch
    if not out:
        raise PackError(
            "包里没有 libs/<arch>-<sku>/ 形态的平台目录（现有：%s）"
            % (", ".join(sorted(dirs)) or "无 libs/ 子目录")
        )
    return out


def rename_entry(name, plat):
    if not name.startswith(LIBS_PREFIX):
        return name
    parts = name.split("/", 2)
    if len(parts) < 3:
        return name
    arch = plat.get(parts[1])
    if arch is None:
        return name
    return "%s%s/%s" % (LIBS_PREFIX, arch, parts[2])


def repack(src, dst, plat, keep_sku=False):
    """写新包。返回新增/改名的 `.so` 条目数。

    keep_sku=True 时原目录原样保留，另外复制一份无 sku 的路径 —— 用来产
    「两种形态并存」的包，验装机时优先选谁。
    """
    changed = 0
    with zipfile.ZipFile(src) as zi, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zo:
        for item in zi.infolist():
            data = zi.read(item.filename)
            if item.filename == "manifest.json":
                data = rewrite_manifest(data, plat, keep_sku)
                zo.writestr(make_info("manifest.json", item), data)
                continue
            new = rename_entry(item.filename, plat)
            if new != item.filename:
                changed += 1
                if keep_sku:
                    zo.writestr(make_info(item.filename, item), data)
            zo.writestr(make_info(new, item), data)
    return changed


def make_info(name, item):
    info = zipfile.ZipInfo(name, date_time=item.date_time)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = item.external_attr
    return info


def rewrite_manifest(raw, plat, keep_sku=False):
    """只改 cert 的键，size/md5 原样保留（改名不动内容）。

    cert 的完整性校验不在这里做 —— `devctl inspect <包>` 已经是这件事的唯一实现，
    重打包后用它验一次即可。
    """
    try:
        m = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise PackError("manifest.json 解析失败：%s" % exc)
    if not isinstance(m, dict):
        raise PackError("manifest.json 不是对象")
    cert = m.get("cert")
    if not isinstance(cert, dict):
        raise PackError("manifest.json 没有 cert 表（不是有效 .amr）")

    moved = {}
    for key, spec in cert.items():
        new = rename_entry(key, plat)
        if new in moved:
            raise PackError("cert 键重名：%s" % new)
        moved[new] = spec
        if keep_sku and new != key:
            moved[key] = spec
    m["cert"] = moved
    return json.dumps(m, ensure_ascii=False).encode("utf-8")


def main(argv=None):
    ap = argparse.ArgumentParser(description="把 .amr 重打成无 sku 的 libs/<arch>/ 形态")
    ap.add_argument("amr", help="已构建的 .amr")
    ap.add_argument("-o", "--out",
                    help="输出路径（默认 build/nosku/<原文件名>，--keep-sku 时在 build/nosku/both/ 下）")
    ap.add_argument("--keep-sku", action="store_true",
                    help="保留带 sku 的目录，产出两种形态并存的包（验证「同时存在时选谁」）")
    args = ap.parse_args(argv)

    src = os.path.abspath(args.amr)
    if not os.path.isfile(src):
        print("✗ 找不到文件：%s" % src, file=sys.stderr)
        return 2
    if not zipfile.is_zipfile(src):
        print("✗ 不是 ZIP/.amr：%s" % src, file=sys.stderr)
        return 2

    # 文件名必须是 <appid>.<ver>：devctl 按文件名与 manifest 的 appid 对账，
    # 前缀会判成「装错包」并拒装，所以并存包用子目录区分而不是改文件名
    name = os.path.basename(src)
    out_dir = os.path.join(PROJ, "build", "nosku")
    if args.keep_sku:
        out_dir = os.path.join(out_dir, "both")
    dst = os.path.abspath(args.out) if args.out else os.path.join(out_dir, name)
    if dst == src:
        print("✗ 输出不能覆盖输入：%s" % src, file=sys.stderr)
        return 2

    try:
        with zipfile.ZipFile(src) as zi:
            names = zi.namelist()
            if "manifest.json" not in names:
                raise PackError("包里没有 manifest.json，不是有效 .amr")
            plat = platform_map(names)
    except (PackError, zipfile.BadZipFile) as exc:
        print("✗ %s" % exc, file=sys.stderr)
        return 1

    for old, arch in sorted(plat.items()):
        print("  %s → %s" % (old, arch))

    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".part"
    try:
        names_n = repack(src, tmp, plat, keep_sku=args.keep_sku)
    except (PackError, zipfile.BadZipFile) as exc:
        if os.path.exists(tmp):
            os.remove(tmp)
        print("✗ %s" % exc, file=sys.stderr)
        return 1

    os.replace(tmp, dst)
    print("✓ %d 个平台条目改动，产物：%s" % (names_n, dst))
    print('  装机：bash scripts/install.sh "%s" --no-build' % dst)
    return 0


if __name__ == "__main__":
    sys.exit(main())
