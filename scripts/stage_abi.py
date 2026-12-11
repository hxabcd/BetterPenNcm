#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""按 ABI 变体铺 libs/：一个包恰好三件平铺的 .so（bridge + vendor 的 curl / sqlite3）。

用法：
    BPNCM_ABI=glibc-x python scripts/stage_abi.py      # 或 --variant glibc-x
    python scripts/stage_abi.py                        # 缺省 glibc-s（S7 / X5 / S6P）

为什么不按机型分目录：装机时 PMS 的 processArchLibs 只挑本机那一层、改名成 libs/ 并给 .so 打
随机后缀（X5 真机实测，见 docs/archive/PStore式机型适配.md §2.3）—— 而 PStore 的四个包都是平铺 libs/。
平铺 + 一个包一个 ABI 之后，包内不再有「选不中」的平台层；装错 ABI 的包表现为扩展被宿主跳过、
应用继续跑但四个能力全缺（首页提示「原生桥未加载」）。

vendor 来源与变体映射全部读 native/profiles.json（唯一出处），这里不再写第二份。
本文件只做搬运 + 一致性检查，不编译：产物由 bash native/build.sh <variant> 生成。
"""
import json
import os
import shutil
import sys

# Windows 控制台默认 cp936：不显式设 UTF-8 时中文与符号会打成乱码/抛 UnicodeEncodeError
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8')
    except Exception:
        pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROFILES = os.path.join(ROOT, 'native', 'profiles.json')
PREBUILT = os.path.join(ROOT, 'native', 'prebuilt')
VENDOR = os.path.join(ROOT, 'native', 'vendor')
LIBS = os.path.join(ROOT, 'libs')
TOOLS = os.path.join(ROOT, 'native', 'tools')

# ELF 头解析只有一份（native/tools/inspect_elf.py 的 elf_ident）；两个 Python 入口共用它
sys.path.insert(0, TOOLS)
from inspect_elf import elf_ident  # noqa: E402

# 包内三件的固定名字：vendor 原件保持原名（装机后 PMS 本来就会改名并改写 SONAME，
# 预先按 SONAME 命名没有意义），bridge 用 libjsapi_ 前缀（宿主按这个前缀认扩展）
BRIDGE_NAME = 'libjsapi_bridge.so'
CURL_NAME = 'libcurl.so'
SQLITE_NAME = 'libsqlite3.so'

EM_ARM = 40
EM_AARCH64 = 183
MACHINES = {EM_ARM: 'ARM', EM_AARCH64: 'AArch64'}


def die(msg):
    print('✗ ' + msg, file=sys.stderr)
    sys.exit(1)


def elf_machine(path):
    """读 ELF 头里的 (class, machine)；不是 ELF 给 (None, None)。实现在 inspect_elf.elf_ident。"""
    return elf_ident(path)


def load_profiles():
    try:
        with open(PROFILES, 'r', encoding='utf-8') as f:
            return json.load(f)
    except OSError:
        die('读不到 %s（按 ABI 分包的唯一出处；缺它就是仓库不完整）' % PROFILES)
    except ValueError as exc:
        die('%s 不是合法 JSON：%s' % (PROFILES, exc))


def pick_variant(argv, profiles):
    variant = ''
    if '--variant' in argv:
        i = argv.index('--variant')
        if i + 1 >= len(argv):
            die('--variant 后面要跟变体名（%s）' % ' / '.join(sorted(profiles)))
        variant = argv[i + 1]
    else:
        variant = os.environ.get('BPNCM_ABI', '').strip() or 'glibc-s'
    if variant not in profiles:
        die('未知 ABI 变体 %r；可用：%s' % (variant, ' / '.join(sorted(profiles))))
    return variant


def expect_machine(prof):
    """架构口径取自 profiles.json 的编译目标串（arm… 是 armv7，aarch64… 是 64 位）。"""
    target = '%s %s' % (prof.get('target') or '', prof.get('toolchain') or '')
    if not target.strip():
        die('native/profiles.json 的该变体既没有 target 也没有 toolchain，无法判断架构')
    return EM_AARCH64 if 'aarch64' in target else EM_ARM


def clean_libs():
    # 清空而不是增量覆盖：上一轮变体的三个 .so 留在里面就会被一起打进包（错 ABI 的 .so 进包后
    # 宿主只会跳过，但包要按 ABI 交付，混装等于交付了一个说不清是什么的包）
    if os.path.isdir(LIBS):
        real = os.path.realpath(LIBS)
        # libs 若是指向仓库外的符号链接，清空会删别人家的东西：只接受「仓库根的直接子目录」
        if os.path.dirname(real) != os.path.realpath(ROOT):
            die('libs/ 指向仓库外的目录（%s），拒绝清空' % real)
        for name in os.listdir(LIBS):
            p = os.path.join(LIBS, name)
            if os.path.isdir(p) and not os.path.islink(p):
                shutil.rmtree(p)
            else:
                os.remove(p)
    os.makedirs(LIBS, exist_ok=True)


def stage_one(src, dst_name, want_machine, label, hint):
    if not os.path.isfile(src):
        die('缺 %s：%s\n  %s' % (label, src, hint))
    cls, machine = elf_machine(src)
    if cls is None:
        die('%s 不是 ELF 文件：%s' % (label, src))
    if machine != want_machine:
        die('%s 的架构是 %s，与本次变体要的 %s 不符：%s'
            % (label, MACHINES.get(machine, machine), MACHINES[want_machine], src))
    dst = os.path.join(LIBS, dst_name)
    shutil.copyfile(src, dst)
    return dst, os.path.getsize(dst)


def main(argv):
    profiles = load_profiles()
    variant = pick_variant(argv, profiles)
    prof = profiles[variant]
    vendor = prof.get('vendor')
    if not vendor:
        die('native/profiles.json 的 %s 没写 vendor（vendor 库目录名）' % variant)
    want = expect_machine(prof)
    clean_libs()

    rows = []
    rows.append(stage_one(
        os.path.join(PREBUILT, variant, BRIDGE_NAME), BRIDGE_NAME, want, 'bridge 产物',
        '先跑 bash native/build.sh %s' % variant))
    vlib = os.path.join(VENDOR, vendor, 'lib')
    rows.append(stage_one(
        os.path.join(vlib, CURL_NAME), CURL_NAME, want, 'vendor libcurl',
        '先跑 bash native/fetch-vendor.sh'))
    rows.append(stage_one(
        os.path.join(vlib, SQLITE_NAME), SQLITE_NAME, want, 'vendor libsqlite3',
        '先跑 bash native/fetch-vendor.sh'))

    print('ABI 变体：%s（设备 %s；vendor 族 %s；目标 %s）'
          % (variant, ' / '.join(prof.get('devices') or []) or '?', vendor,
             prof.get('target') or prof.get('toolchain') or '?'))
    for dst, size in rows:
        cls, machine = elf_machine(dst)
        print('  %-24s %8d B  ELF%d %s' % (os.path.basename(dst), size, cls,
                                           MACHINES.get(machine, machine)))
    print('  → %s' % LIBS)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
