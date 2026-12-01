#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_presets.py — 检查 idd 依赖的子级 preset 在本机 DSH profile 里装没装。

用法：
    python .dsh/skills/idd/scripts/check_presets.py [--profile web] [名字...]

默认检查 explorer 与 reviewer。退出码：
    0  都在
    1  有缺（按降级路径继续）
    2  判不了（没有 dsh 命令 / dump-config 失败）——同样按未装处理

为什么用 `dsh --dump-config` 而不是别的：
preset 是 profile 里的 Loader 行，不是磁盘上的文件，没有更直接的读法。
dump 会打印组合后的完整 profile 树（约 2000 行），在里面找 `- id: preset-<名字>`
就是权威判据——比"试着派一次 subagent 看报不报错"便宜得多，也不会污染会话。
注意那 2000 行只进管道，不进模型上下文。
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, OSError):
    pass


def dsh_command(profile: str):
    """拼出能跑的 `dsh --profile <p> --dump-config`，找不到 dsh 时返回 None。

    Windows 上 `subprocess.run(["dsh", ...])` 不会执行 .cmd/.ps1 包装脚本：
    CreateProcess 只认 .exe/.com，而 shutil.which('dsh') 返回的是 dsh.CMD，
    直接拿去 Popen 会 FileNotFoundError。显式按扩展名分流，.cmd/.bat 走 cmd /c。
    """
    exe = shutil.which("dsh")
    if exe and exe.lower().endswith((".cmd", ".bat")):
        return [os.environ.get("COMSPEC", "cmd.exe"), "/c", exe,
                "--profile", profile, "--dump-config"]
    if exe:
        return [exe, "--profile", profile, "--dump-config"]
    return None


def installed_presets(profile: str):
    """返回 profile 里已定义的 preset 名集合；跑不了时抛 RuntimeError。"""
    cmd = dsh_command(profile)
    if cmd is None:
        raise RuntimeError("找不到 dsh 命令")
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True, encoding="utf-8", errors="replace", text=True,
        )
    except OSError as exc:
        raise RuntimeError(f"跑不了 dsh --dump-config：{exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()[:3]
        raise RuntimeError("dsh --dump-config 失败：" + ("; ".join(detail) or "无输出"))
    # YAML 列表项带前导 `-`，漏了它会把所有 preset 判成未装。
    return {
        m.group(1)
        for m in re.finditer(r"^\s*-\s*id:\s*preset-([A-Za-z0-9-]+)\s*$", proc.stdout, re.M)
    }


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="check_presets.py",
        description="检查 idd 依赖的子级 preset 装没装",
    )
    parser.add_argument("names", nargs="*", help="要检查的 preset 名，默认 explorer reviewer")
    parser.add_argument("--profile", default="web", help="dsh profile 名，默认 web")
    parser.add_argument("--quiet", action="store_true", help="只在有缺时输出")
    args = parser.parse_args(argv)

    wanted = args.names or ["explorer", "reviewer"]
    try:
        found = installed_presets(args.profile)
    except RuntimeError as exc:
        print(f"{exc}；无法判断 preset 是否已装，按未装处理。", file=sys.stderr)
        return 2

    missing = [w for w in wanted if w not in found]
    if not args.quiet:
        for w in wanted:
            print(f"  {w:10} {'已装' if w in found else '未装'}")
    if missing:
        print(f"缺 {len(missing)} 个：{', '.join(missing)}"
              f"——按降级路径继续（派 subagent 时不传 agent_preset）。")
        return 1
    if not args.quiet:
        print("齐了，可以带 agent_preset 派 subagent。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
