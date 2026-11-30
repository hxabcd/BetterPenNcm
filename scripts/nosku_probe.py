#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把一个已构建的 .amr 重打成「无 sku」形态，作为新机型的试探包。

平台按 `<arch>-<sku>` 选包内的 `libs/` 目录，sku 是固件编译期常量
（`JQUICK_TARGET_SKU`）：X3S = `arm64-cherry3566`、X5 = `arm-coco`。sku 猜错的
表现是静默不加载（`import('bpnnet')` 直接抛错），没有中间态。这个脚本产出
`libs/<arch>/` 形态的包，用来把「产物层不对」和「命名层不对」分开：

  能加载   → 架构与产物对，只是 sku 命名问题
  不能加载 → 产物层本身不对

只改包里 `libs/` 的目录名与 `manifest.json` 的 `cert` 键，不动任何字节码 /
`.so` 内容 —— 改内容会让 cert 与实际不符，装机时被 PMS 拒。输入包不修改。

用法：
  python scripts/nosku_probe.py build/8000200708310039.0_1_0.amr
  python scripts/nosku_probe.py <包> -o /tmp/x.amr

输出默认落 `build/nosku/<原文件名>`。装它用探针 appid 的包，别拿正式 appid 试：
  bash scripts/build_probe.sh
  python scripts/nosku_probe.py build/<探针appid>.*.amr
  bash scripts/install.sh --appid <探针appid> --no-build
"""
import argparse
import hashlib
import json
import os
import sys
import zipfile

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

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

    out = {}
    target_owner = {}
    for d in sorted(dirs):
        if "-" not in d:
            continue  # 已经是无 sku 形态
        arch = d.split("-", 1)[0]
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


def md5(data):
    return hashlib.md5(data).hexdigest()


def repack(src, dst, plat):
    """写新包并逐条核对 cert。返回改写条目数。"""
    changed = 0
    with zipfile.ZipFile(src) as zi, zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zo:
        for item in zi.infolist():
            data = zi.read(item.filename)
            new = rename_entry(item.filename, plat)
            if new != item.filename:
                changed += 1
            if item.filename == "manifest.json":
                data = rewrite_manifest(data, plat, zi)
            info = zipfile.ZipInfo(new, date_time=item.date_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = item.external_attr
            zo.writestr(info, data)
    return changed


def rewrite_manifest(raw, plat, zi):
    """只改 cert 的键，size/md5 原样保留（改名不动内容）。"""
    try:
        m = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise PackError("manifest.json 解析失败：%s" % exc)
    cert = m.get("cert")
    if not isinstance(cert, dict):
        raise PackError("manifest.json 没有 cert 表（不是有效 .amr）")

    # cert 只改键、不改 size/md5（改名不动内容）；改之前先按原键核对一遍，
    # 输入包本来就不自洽的话不产出半成品
    moved = {}
    for key, spec in cert.items():
        actual = md5(zi.read(key))
        if spec.get("md5") and actual != spec["md5"]:
            raise PackError("输入包的 cert 与实际内容不符：%s" % key)
        if spec.get("size") is not None and len(zi.read(key)) != spec["size"]:
            raise PackError("输入包的 cert 大小与实际不符：%s" % key)
        new = rename_entry(key, plat)
        if new in moved:
            raise PackError("cert 键重名：%s" % new)
        moved[new] = spec
    m["cert"] = moved
    return json.dumps(m, ensure_ascii=False).encode("utf-8")


def main(argv=None):
    ap = argparse.ArgumentParser(description="把 .amr 重打成无 sku 的 libs/<arch>/ 形态")
    ap.add_argument("amr", help="已构建的 .amr")
    ap.add_argument("-o", "--out", help="输出路径（默认 build/nosku/<原文件名>）")
    args = ap.parse_args(argv)

    src = os.path.abspath(args.amr)
    if not os.path.isfile(src):
        print("✗ 找不到文件：%s" % src, file=sys.stderr)
        return 2
    if not zipfile.is_zipfile(src):
        print("✗ 不是 ZIP/.amr：%s" % src, file=sys.stderr)
        return 2

    dst = os.path.abspath(args.out) if args.out else os.path.join(
        os.path.dirname(src), "nosku", os.path.basename(src))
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
        changed = repack(src, tmp, plat)
    except (PackError, zipfile.BadZipFile) as exc:
        if os.path.exists(tmp):
            os.remove(tmp)
        print("✗ %s" % exc, file=sys.stderr)
        return 1

    os.replace(tmp, dst)
    print("✓ %d 个条目改名，产物：%s" % (changed, dst))
    print("  装机：bash scripts/install.sh --appid %s --no-build"
          % os.path.basename(dst).split(".")[0])
    return 0


if __name__ == "__main__":
    sys.exit(main())
