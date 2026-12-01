#!/usr/bin/env python3
"""Issue 驱动开发的认领、状态读写与冲突检查。

用法：python scripts/idd_status.py <statuses|show|check|claim|release|set> [参数]
只依赖 Python 标准库与 GitHub CLI（gh）；各命令参数见 --help。
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys

# Windows 上 pytest / 重定向到管道时 stdout 可能是 GBK（简中系统），
# 输出里的中文与箭头会直接炸。强制 UTF-8，失败就退回原样。
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, OSError):
    pass

CLAIM_MARKER = "<!-- idd:claim -->"

# 规划状态的本名 → 别名。GitHub 用 "In progress" 这种带空格的名字，
# 命令行里敲空格难受，所以两种都收。
STATUS_ALIASES = {
    "backlog": "Backlog",
    "todo": "Todo",
    "in progress": "In progress",
    "in-progress": "In progress",
    "inprogress": "In progress",
    "in review": "In review",
    "in-review": "In review",
    "inreview": "In review",
    "done": "Done",
    "not planned": "Not planned",
    "not-planned": "Not planned",
    "notplanned": "Not planned",
}

# 认领冲突的判定：这些状态说明已经有人在做了。
CLAIMED_STATUSES = {"Todo", "In progress"}


class IddError(Exception):
    """可以原样打给用户看的失败。"""


# ------------------------------------------------------------------ gh 调用

def run_gh(args, *, check=True, stdin_text=None):
    """跑一条 gh 命令，返回 stdout 文本。

    显式用 utf-8 解码：Windows 上默认会用 ANSI 代码页（简中 = GBK），
    issue 标题里的中文会变成乱码或直接抛 UnicodeDecodeError。
    """
    cmd = ["gh", *args]
    try:
        proc = subprocess.run(
            cmd,
            input=stdin_text,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            text=True,
        )
    except FileNotFoundError:
        raise IddError(
            "找不到 gh 命令。装 GitHub CLI 并登录后再试：\n"
            "  winget install --id GitHub.cli\n"
            "  gh auth login"
        ) from None
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise IddError(f"gh {' '.join(args)} 失败：\n{detail}")
    return proc.stdout


def run_gh_json(args):
    """跑 gh 并解析 JSON。空输出按 null 处理。"""
    out = run_gh(args).strip()
    if not out:
        return None
    try:
        return json.loads(out)
    except json.JSONDecodeError as exc:
        raise IddError(f"gh {' '.join(args)} 的输出不是 JSON：{exc}") from None


# ------------------------------------------------------------------ 仓库与元信息

def resolve_repo(explicit=None):
    """返回 (owner, name)。

    gh 在非 git 目录或没配 remote 时会失败，这里把失败翻译成人话。
    """
    if explicit:
        if "/" not in explicit:
            raise IddError(f"--repo 要写成 owner/name，收到 {explicit!r}")
        owner, name = explicit.split("/", 1)
        return owner, name
    try:
        data = run_gh_json(["repo", "view", "--json", "nameWithOwner"])
    except IddError as exc:
        raise IddError(
            "判断不出当前仓库。确认在 git 仓库里且 origin 指向 GitHub，"
            "或用 --repo owner/name 指定。\n" + str(exc)
        ) from None
    full = (data or {}).get("nameWithOwner", "")
    if "/" not in full:
        raise IddError(f"gh repo view 没给出 nameWithOwner：{data!r}")
    owner, name = full.split("/", 1)
    return owner, name


def fetch_planning_statuses(owner, name):
    """读本仓库的规划状态表：{本名: 图节点 id}。

    每次现查而不是硬编码：这是 GitHub 的预览功能，id 形状可能变；
    而且不同仓库的 id 本来就不一样。查不到就返回 None（降级）。
    """
    query = (
        "query($owner:String!,$name:String!){"
        "repository(owner:$owner,name:$name){"
        "planningStatuses(first:50){nodes{id name}}}}"
    )
    try:
        out = run_gh(
            ["api", "graphql", "-f", f"query={query}",
             "-f", f"owner={owner}", "-f", f"name={name}"],
            check=False,
        )
    except IddError:
        return None
    raw = (out or "").strip()
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if data.get("errors"):
        # 仓库没开这个特性时，GraphQL 会报字段不存在
        return None
    repo = (data.get("data") or {}).get("repository") or {}
    nodes = ((repo.get("planningStatuses") or {}).get("nodes")) or []
    if not nodes:
        return None
    return {node["name"]: node["id"] for node in nodes if node.get("id")}


def fetch_issue(owner, name, number):
    """读一个 issue 的 REST 视图：state / status / assignees / node_id。"""
    data = run_gh_json(["api", f"repos/{owner}/{name}/issues/{number}"])
    if not isinstance(data, dict):
        raise IddError(f"读不到 issue #{number}")
    return {
        "number": data.get("number", number),
        "title": data.get("title") or "",
        "state": (data.get("state") or "").lower(),
        "state_reason": data.get("state_reason"),
        # 预览特性没开时没有这个字段，值为 None
        "status": ((data.get("status") or {}).get("name")),
        "assignees": [a.get("login") for a in (data.get("assignees") or []) if a.get("login")],
        "labels": [l.get("name") for l in (data.get("labels") or []) if l.get("name")],
        "node_id": data.get("node_id"),
    }


def viewer_login():
    """当前 gh 登录的账号。取不到就返回空串（不阻断流程）。"""
    try:
        data = run_gh_json(["api", "user"])
    except IddError:
        return ""
    return (data or {}).get("login", "") if isinstance(data, dict) else ""


def open_prs_mentioning(owner, name, number):
    """找出正在引用这个 issue 的 open PR。

    gh 的 --search 是标题/正文全文检索，够用；再用正则确认是 #N 而不是 #N1。
    """
    try:
        prs = run_gh_json([
            "pr", "list", "--state", "open", "--limit", "100",
            "--json", "number,title,body,headRefName,url,isDraft",
        ])
    except IddError:
        return []
    if not isinstance(prs, list):
        return []
    pattern = re.compile(r"#%d(?![0-9])" % number)
    hits = []
    for pr in prs:
        haystack = f"{pr.get('title') or ''}\n{pr.get('body') or ''}"
        if pattern.search(haystack):
            hits.append(pr)
    return hits


def has_open_claim_comment(owner, name, number, viewer):
    """是否已有一条未撤回的认领评论。

    认领评论带固定 marker，释放时会在同一 marker 下回一条「已释放」，
    所以这里只认最后一条 marker 评论的内容。
    """
    try:
        comments = run_gh_json([
            "api", f"repos/{owner}/{name}/issues/{number}/comments",
            "--paginate",
        ])
    except IddError:
        return None
    if not isinstance(comments, list):
        return None
    last = None
    for c in comments:
        body = c.get("body") or ""
        if CLAIM_MARKER in body:
            last = (c.get("user") or {}).get("login"), body
    if last is None:
        return None
    login, body = last
    if "已释放" in body or "released" in body.lower():
        return None
    return login or "?"


# ------------------------------------------------------------------ 写操作

def set_status(owner, name, issue, status_name, statuses):
    """把 issue 置为指定状态。仓库没开预览特性时抛错（由调用方决定是否忽略）。"""
    if statuses is None:
        raise IddError("这个仓库没有 planning statuses（预览特性未启用），无法设置状态")
    canonical = STATUS_ALIASES.get(status_name.strip().lower())
    if canonical is None:
        aliases = "、".join(sorted(STATUS_ALIASES))
        raise IddError(f"不认识的状态 {status_name!r}；可用：{aliases}")
    status_id = statuses.get(canonical)
    if status_id is None:
        raise IddError(f"本仓库没有 {canonical!r} 这个状态；现有：{'、'.join(statuses)}")
    query = (
        "mutation($issueId:ID!,$statusId:ID!){"
        "setIssueStatus(input:{issueId:$issueId,statusId:$statusId}){"
        "issue{number status{name}}}}"
    )
    # 两个变量都必须是 ID!：写成 String! 会得到 variableMismatch。
    out = run_gh([
        "api", "graphql",
        "-f", f"query={query}",
        "-f", f"issueId={issue['node_id']}",
        "-f", f"statusId={status_id}",
    ])
    data = json.loads(out or "{}")
    got = (((data.get("data") or {}).get("setIssueStatus") or {}).get("issue") or {}).get("status") or {}
    return got.get("name") or canonical


def add_assignee(owner, name, number):
    # 注意：`@me` 要作为独立 argv 传，不能走 shell；PowerShell 里直接敲
    # `--add-assignee @me` 会被当成 splatting 语法，必须加引号。
    run_gh(["issue", "edit", str(number), "--add-assignee", "@me"])


def remove_assignee(owner, name, number):
    run_gh(["issue", "edit", str(number), "--remove-assignee", "@me"])


def comment(owner, name, number, body):
    run_gh(["issue", "comment", str(number), "--body", body])


# ------------------------------------------------------------------ 展示

def describe(issue, prs, viewer):
    lines = [f"#{issue['number']}  [{issue['state']}]  {issue['title']}"]
    lines.append(f"    状态      {issue['status'] or '（无，仓库未启用 planning statuses）'}")
    who = ", ".join(issue["assignees"]) or "（无）"
    lines.append(f"    认领      {who}")
    if issue["labels"]:
        lines.append(f"    标签      {', '.join(issue['labels'])}")
    if issue["state"] == "closed":
        lines.append(f"    关闭原因  {issue['state_reason'] or '未知'}")
    if prs:
        for pr in prs:
            draft = "draft" if pr.get("isDraft") else "ready"
            lines.append(f"    PR        #{pr.get('number')} [{draft}] {pr.get('headRefName') or ''}")
            lines.append(f"              {pr.get('url')}")
    else:
        lines.append("    PR        （没有 open PR 引用它）")
    return "\n".join(lines)


def conflicts(issue, prs, claim_login, viewer):
    """返回冲突原因列表。空列表 = 可以认领。"""
    reasons = []
    status = issue["status"]
    if status in CLAIMED_STATUSES:
        reasons.append(f"状态已经是 {status}（说明有人在做）")
    if prs:
        nums = ", ".join(f"#{p.get('number')}" for p in prs)
        reasons.append(f"已有 open PR 引用它：{nums}")
    if claim_login:
        reasons.append(f"已有一条未释放的认领评论（{claim_login}）")
    if issue["state"] == "closed":
        reasons.append(f"issue 已关闭（{issue['state_reason'] or '原因未知'}）")
    if issue["assignees"] and viewer and viewer not in issue["assignees"]:
        reasons.append(f"已被 {', '.join(issue['assignees'])} 指派")
    return reasons


# ------------------------------------------------------------------ 命令

def cmd_statuses(args, owner, name):
    statuses = fetch_planning_statuses(owner, name)
    if statuses is None:
        print(f"{owner}/{name} 没有 planning statuses（预览特性未启用）。")
        print("认领会降级成：加 assignee + 发评论，状态字段不动。")
        return 0
    width = max(len(s) for s in statuses)
    for status_name, status_id in statuses.items():
        print(f"  {status_name:<{width}}  {status_id}")
    return 0


def cmd_show(args, owner, name):
    statuses = fetch_planning_statuses(owner, name)
    del statuses
    viewer = viewer_login()
    for number in args.numbers:
        issue = fetch_issue(owner, name, number)
        prs = open_prs_mentioning(owner, name, number)
        print(describe(issue, prs, viewer))
        print()
    return 0


def cmd_check(args, owner, name):
    viewer = viewer_login()
    statuses = fetch_planning_statuses(owner, name)
    del statuses
    blocked = False
    for number in args.numbers:
        issue = fetch_issue(owner, name, number)
        prs = open_prs_mentioning(owner, name, number)
        claim_login = has_open_claim_comment(owner, name, number, viewer)
        reasons = conflicts(issue, prs, claim_login, viewer)
        if reasons and not args.takeover:
            blocked = True
            print(f"#{number} 冲突：")
            for reason in reasons:
                print(f"  - {reason}")
        else:
            note = "（--takeover：忽略上述冲突）" if reasons else ""
            print(f"#{number} 可以认领 {note}".rstrip())
        print()
    return 1 if blocked else 0


def cmd_claim(args, owner, name):
    viewer = viewer_login()
    statuses = fetch_planning_statuses(owner, name)

    plan = []
    for number in args.numbers:
        issue = fetch_issue(owner, name, number)
        prs = open_prs_mentioning(owner, name, number)
        claim_login = has_open_claim_comment(owner, name, number, viewer)
        reasons = conflicts(issue, prs, claim_login, viewer)
        if reasons and not args.takeover:
            print(f"#{number} 认领被拒绝：")
            for reason in reasons:
                print(f"  - {reason}")
            print("  确认要接管就加 --takeover（会覆盖别人的进行中任务，先想清楚）。")
            return 1
        plan.append((issue, reasons))

    for issue, reasons in plan:
        number = issue["number"]
        if args.dry_run:
            print(f"#{number} 会认领（dry-run，未改动）")
            if reasons:
                print(f"  忽略冲突：{'；'.join(reasons)}")
            continue

        add_assignee(owner, name, number)
        # 加 assignee 通常会把状态推到 Todo；显式写一次保证一致，
        # 但仓库没开 planning statuses 时跳过。
        if statuses is not None and issue["status"] not in CLAIMED_STATUSES:
            try:
                set_status(owner, name, issue, "todo", statuses)
            except IddError as exc:
                print(f"  ⚠ #{number} 状态没写成 Todo：{exc}")

        if not args.no_comment:
            branch_line = f"\n分支：`{args.branch}`" if args.branch else ""
            body = (
                f"{CLAIM_MARKER}\n"
                f"🤖 **已认领**（idd）{branch_line}\n\n"
                f"接下来的动作会以评论形式记在这条 issue 上；"
                f"要释放认领：`python scripts/idd_status.py release {number}`"
            )
            comment(owner, name, number, body)

        print(f"#{number} 已认领"
              + (f"（忽略了 {len(reasons)} 条冲突）" if reasons else ""))
    return 0


def cmd_release(args, owner, name):
    statuses = fetch_planning_statuses(owner, name)
    for number in args.numbers:
        issue = fetch_issue(owner, name, number)
        if issue["status"] in {"Done", "Not planned", "Duplicate"} and not args.force:
            print(f"#{number} 状态是 {issue['status']}，不像是进行中的任务；"
                  f"确实要改回 Backlog 就加 --force。")
            continue
        try:
            # 先写状态再摘人：只摘人会留下「没人认领但状态是 Todo」的孤儿。
            if statuses is not None:
                set_status(owner, name, issue, "backlog", statuses)
            remove_assignee(owner, name, number)
        except IddError as exc:
            print(f"#{number} 释放失败：{exc}")
            continue
        # 回一条带同一 marker 的释放评论。marker 评论里最后一条是「已释放」时
        # 才算没被认领——只改状态不记评论的话，下一次 claim 仍会被旧认领挡住。
        comment(owner, name, number, (
            f"{CLAIM_MARKER}\n"
            f"🤖 **已释放**（idd）—— 状态已回 Backlog，assignee 已摘除。"
        ))
        print(f"#{number} 已释放（状态回 Backlog，assignee 已摘，已记释放评论）")
    return 0


def cmd_set(args, owner, name):
    statuses = fetch_planning_statuses(owner, name)
    if statuses is None:
        raise IddError("这个仓库没有 planning statuses，set 无从执行；"
                       "用 claim / release 的降级路径，或直接 gh issue edit 加 assignee")
    for number in args.numbers:
        issue = fetch_issue(owner, name, number)
        got = set_status(owner, name, issue, args.status, statuses)
        print(f"#{number} → {got}")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(
        prog="idd_status.py",
        description="Issue 驱动开发：认领、规划状态读写、冲突检查",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--repo", help="owner/name；默认取当前目录的 gh repo view")
    sub = parser.add_subparsers(dest="command", required=True)

    p_statuses = sub.add_parser("statuses", help="打印本仓库的规划状态与 id")
    p_statuses.set_defaults(func=cmd_statuses)

    p_show = sub.add_parser("show", help="读状态 / assignee / 标签 / 关联 PR")
    p_show.add_argument("numbers", nargs="+", type=int)
    p_show.set_defaults(func=cmd_show)

    p_check = sub.add_parser("check", help="只做冲突检查，不写任何东西")
    p_check.add_argument("numbers", nargs="+", type=int)
    p_check.add_argument("--takeover", action="store_true")
    p_check.set_defaults(func=cmd_check)

    p_claim = sub.add_parser("claim", help="认领 issue")
    p_claim.add_argument("numbers", nargs="+", type=int)
    p_claim.add_argument("--takeover", action="store_true", help="忽略冲突强行接管")
    p_claim.add_argument("--branch", default="", help="写进认领评论的分支名")
    p_claim.add_argument("--no-comment", action="store_true", help="只改状态，不发评论")
    p_claim.add_argument("--dry-run", action="store_true", help="只打印计划，不改动")
    p_claim.set_defaults(func=cmd_claim)

    p_release = sub.add_parser("release", help="释放认领")
    p_release.add_argument("numbers", nargs="+", type=int)
    p_release.add_argument("--force", action="store_true", help="状态是 Done 之类时也强行释放")
    p_release.set_defaults(func=cmd_release)

    p_set = sub.add_parser("set", help="置为指定状态")
    p_set.add_argument("numbers", nargs="+", type=int)
    p_set.add_argument("status", help="backlog|todo|in-progress|in-review|done|not-planned")
    p_set.set_defaults(func=cmd_set)

    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)

    # statuses 子命令不需要 numbers，单独处理
    if not hasattr(args, "func"):
        parser.print_help()
        return 2

    try:
        owner, name = resolve_repo(args.repo)
        return args.func(args, owner, name)
    except IddError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("已中断", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
