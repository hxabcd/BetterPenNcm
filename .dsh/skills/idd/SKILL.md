---
name: idd
description: GitHub Issues 驱动的开发流程，通过 /idd 触发。
compatibility: 需要 gh CLI（已登录、repo scope）、git 与 Python 3
disable-model-invocation: true
metadata:
  version: "0.2"
  flow: 认领 → 关系检查 → 判复杂度 → (lite | full) → draft PR → 合并
  scripts: idd_status.py（GitHub issue 状态）、check_presets.py（本机 DSH preset）
---

# Issue 驱动开发（idd）

用户把一条或多条 issue 交给这个会话，你负责把它做到一个**人可以合并的 draft PR**。
合并权在用户手里，你永远不合并、不把 draft 转正。

输入形态：`/idd 39`, `/idd 39 42`
多个编号代表一个修复可能关掉多个 issue，一起处理。
如果输入的几个 issue 跨度较大，提示用户一次只做一个修复。

## 铁律

- **一条 issue 一个分支、一个工作树。** 不就地改，不在主检出改。
- **不猜。** 信息不够就停下问，不要「先做个大概」。
- **状态写进 GitHub，不写进对话，也不写进工作树里的备忘文件。** 对话会被压缩；工作树备忘没人看。

## 1. 认领

scripts/ 里的脚本按**本 skill 目录**解析。加载时 `skill` 工具会给出该目录的绝对路径，下文记作 `<skill>`：

```bash
python <skill>/scripts/idd_status.py claim [--takeover] [--branch <分支名>] <编号>...
```

脚本做四件事：读 REST 视图拿 `state` / `status` / `assignees`、查引用它的 open PR、查有没有未释放的认领评论、全通过就加 assignee 并把状态写到 `Todo`，再发一条带 marker 的认领评论。

冲突时**停下报告，不要自动接管。** 用户明确说「接管」才加 `--takeover`。

其余子命令：

| 命令 | 用途 |
|---|---|
| `statuses` | 打印本仓库的规划状态与 id（排查用） |
| `show <编号>...` | 读状态 / assignee / 标签 / 关联 PR |
| `check [--takeover] <编号>...` | 只做冲突检查，不写任何东西 |
| `release <编号>...` | 释放：状态回 Backlog、摘 assignee、记释放评论 |
| `set <编号>... <状态>` | 显式置状态（`backlog`/`todo`/`in-progress`/`in-review`/`done`/`not-planned`） |
| `claim --dry-run` | 只打印计划，不改动 |

**完成标准**：每个编号都已认领（或明确报告冲突），状态可见。

## 2. 关系检查

三条，逐条给证据：

1. **仓库里是否已有这个能力。** 按领域概念搜，不按 issue 的措辞搜。搜不到要说清搜了哪些词、看了哪些目录。
2. **是否与已关闭 issue 重复**：`gh issue list --state closed --search "<关键词>"`。
3. **是否与其它 open issue 重叠**：重叠就并入本次，PR 里一起 `Closes`。

需要仓库之外的事实（第三方 API、平台行为、上游文档）时，调 `research` skill，让它查一手来源并落一篇带引用的笔记。术语在不同文档里对不上时，调 `domain-modeling`。

结论写成 issue 评论，带上「查了哪里」。三种结局：

- 已实现 → 关 issue 写理由，结束（这条 issue 不再往下走）。
- 重复 → 并入主 issue，在重复的那条上说明归属，然后继续处理主 issue。
- 都通过 → 继续。

**完成标准**：每个编号都有一条带证据的关系结论。

## 3. 判复杂度

逐条比对，命中任意一条就是 **full**：

- 新增或修改对外的接口、契约
- 新增存储字段、改表结构
- 路由 / 导航层改动
- 原生扩展、二进制、编译产物
- 改动落在项目的核心层或服务层（判据见下方「项目事实」）
- 会影响超过一个页面 / 一个入口的行为

全部不命中是 **lite**。拿不准按 full。

结论写一行进 issue 评论，格式：`判为 lite，理由：…` 或 `判为 full，理由：命中「导航层改动」`。

**完成标准**：一行结论 + 理由，已进 issue 评论。

## 4. lite 路径

1. **建工作树**：`create_worktree`，分支名 `<type>/<slug>`，落在仓库的 `.agents/worktrees/` 下。
2. **定位并改**。不写 todo、不做计划、不派 subagent。
3. **最小验证**：项目里能离线跑的自检 + 一次构建。改了界面的补一张前后截图。
4. **自己过一遍 `git diff`**，提交。提交信息遵循项目规范。
5. **开极简 draft PR**：标题 + 一句 what changed + before/after + `Closes #N`。

**完成标准**：draft PR 已开，正文里有 `Closes`。

## 5. full 路径

### 5.1 探索（可选）

改动面不明朗时，派 1~3 个只读 subagent 并行摸底，每个给出：要查的问题、能查到答案的入口（文件路径 / 文档名）。
派的时候显式带 `agent_preset: explorer`。

**分工**：最终回答只写结论——查到什么、在哪、还有哪里没查。**回答里带路径指针**，需要核实某条结论时再按路径去读，别为了「了解一下」整篇读。

### 5.2 写 brief

需求或设计还不清楚时，**先调 `grilling`** 把决策树问清，再写 brief。brief 本身按 `writing-for-agents` 的判据写：只说 agent 不知道的，不重复代码能表达的，能指路径就不复制内容。

brief 是实现合同，发成 issue 评论，四段：

```
## 范围
改哪几块，不碰什么。

## 验收条件
怎样算做完。可验证的句子，不是「工作正常」。

## 验证矩阵
要跑的具体命令，一行一条，带预期结果。例：
- `npm test -- search` → 全绿
- `python scripts/lint.py` → exit 0
- 人工：窄屏下侧栏不遮挡主列表（留给用户）

## 明确不做
防止顺手扩张。
```

**验证矩阵的硬要求**：写命令，不写「跑一下测试」。命令从项目里现读（见「项目事实从哪来」），读不到的项标 `人工` 并写明谁来验。这份清单是后面 5.6 逐项打勾的凭据，也是 PR 里 Evidence 的来源——写的时候就得是能照做的。

**完成标准**：brief 已在 issue 评论里，验证矩阵每行都是可执行的命令或明确的「留给用户」。

### 5.3 等确认 ← 唯一中途闸门

**结束这一轮，不进入实现。**

用户回「可以」或指出要改的。要改就重写评论，再等一次。

### 5.4 建工作树

与 lite 相同。

### 5.5 实施

派 subagent 实施，给三样东西：brief 的路径（「先读这个，它是需求」）、前面已定的接口、你对疑问的裁决。

一个实施 subagent 做完、报告、验证，再派下一个。**同一工作树里实施不并行**——共享一个 git 索引，并发 `add` / `commit` 会抢锁，`commit -a` 还会把对方刚写的文件卷进自己的提交。

只有在**写入面不相交、且验证能全部写完后一次性做**的时候，才考虑拆并行。

遇到「改了没生效」「偶尔失败」「性能退化」这类问题，调 `diagnosing-bugs`：它要求先造一个能变红的反馈环再谈假设，正好是 idd 铁律「不猜」的执行版。

实施 subagent 的回答要短：**做了什么、改了哪些文件、提交区间、验证结果、顾虑**。五样之外的东西不要写——回答会一直留在你的上下文里，而你需要的是能立刻判断「能不能往下走」的那几行。状态不是 DONE（有疑虑 / 缺上下文 / 卡住）时，追问它缺什么，别硬推下一个。

### 5.6 验证

**照着 brief 的验证矩阵逐项跑，一项不跳。** 每跑完一行就在 issue 评论里记一行：命令、结果、成败。这份记录直接搬进 PR 的 Evidence，所以别写「一切正常」，写实际输出。

三条规矩：

- **命令必须真跑，不许推断。** 「这个改动很小，应该没问题」不算验证。
- **跑不了就说跑不了。** 需要真机、需要人工判断、需要某种环境而当前没有的，在 issue 评论里标 `留给用户` 并写清要验什么、验到什么算过。**不要假装跑过。**
- **矩阵外的发现要补进去。** 跑的过程中发现漏了一个检查项，加进 brief 的矩阵再跑，别只在心里记一笔。

**完成标准**：矩阵每一行都有结论（通过 / 失败 / 留给用户），记录已进 issue 评论。

### 5.7 独立 review

派 subagent 审查，**显式带 `agent_preset: reviewer`**。审查按 `code-review` 的两轴来：Standards（是否守本仓库的规矩 + 常见坏味道）与 Spec（是否忠实实现 brief），两个轴各开一个并行子 agent，互不污染上下文。

给它的输入：brief 的路径、`git diff <base> HEAD` 的输出（写成文件后给路径，或直接看分支）。
**diff 不要整段贴进你的对话**，它会被永久占住；reviewer 自己读。

review 报 Critical / Important 或与 spec 不符 → 修 → 定向复审 → 再看。修完必须复审。
有轮次上限；到上限就停，把剩余项写进 issue 评论交给用户裁决，不要无限循环。

### 5.8 开 draft PR

PR 体用 `pr` 的模板：Summary（最小可视化：调用树 / 文件树 / diff）+ Evidence（before/after）+ Merge Danger（单向门还是双向门、影响半径）+ `Closes #N`。

**完成标准**：draft PR 已开，正文里有 `Closes`。

## 6. 收官

PR 交出去后**结束这一轮**，把链接给用户。

用户合并后：

- 确认 issue 状态是否已变为 `Done`（多数情况会自动），没变就 `set <编号> done`。
- 若 issue 被 reopen，状态会**重置回 Backlog**，需要重新认领。

用户不接受：

- 方案错 → `set <编号> not-planned` 并关 issue，写清理由。
- 实现差 → 在同一分支继续迭代，不重开工作树。

最后**提示用户**跑一次 `/retro`——它只能由人触发，你调不动。

## 配套 skill 与降级

idd 负责**编排**，下面这些负责**每一步的纪律**。它们没装时按本 skill 正文的最小要求做，**不要因为找不到 skill 就停下或改用别的做法**。

| 步骤 | skill | 做什么 |
|---|---|---|
| 5.2 写 brief | `grilling` | 需求不清时把决策树问清 |
| 5.2 写 brief | `writing-for-agents` | 指针优先、去 no-op、单源真相 |
| 二、关系检查 | `research` | 查仓库外的一手事实 |
| 二、关系检查 | `domain-modeling` | 收敛术语，维护术语表 |
| 5.5 实施 | `diagnosing-bugs` | 先造能变红的反馈环再假设 |
| 5.7 review | `code-review` | 双轴并行 review |
| 5.8 开 PR | `pr` | PR 体的形状 |
| 六、收官 | `retro` | 只能由人触发，提示用户跑 |

**不要装**：`triage`、`to-tickets`、`to-spec`、`implement`、`implement-spec`、`wayfinder`。
它们各自带完整编排（状态机、拆 ticket、派 subagent、开 PR），和 idd 抢同一个位置；
同一条会话里出现两套编排，agent 会挑着执行，结果是两套都不是。
`tdd` 只在有可跑红绿的测试框架的项目里才有意义。

## 子级 preset：explorer 与 reviewer

* `explorer`：读 + 搜索 + 网页
* `reviewer`：读 + 搜索 + 只读 shell

**先查再派**：

```bash
python <skill>/scripts/check_presets.py
```

`0` = 两个都在，可以带 `agent_preset`；`1` = 有缺，不传 `agent_preset`。

要装的话看 [assets/subagent-presets.md](assets/subagent-presets.md)——**先征求用户同意**再写配置并实测验证。

## 项目事实从哪来

本 skill 只固定**流程骨架**；下面这些每次都要从项目里读，读不到问用户，不要猜：

| 事实 | 从哪读 |
|---|---|
| 提交信息规范 | `AGENTS.md` / `CONTRIBUTING.md` / 近 20 条 `git log` |
| 代码分层与「核心层」在哪 | `AGENTS.md` 的结构章节 / 目录布局 |
| 自检与构建命令 | `package.json` scripts / `scripts/` / `Makefile` / `AGENTS.md` |
| 硬约束（禁止的写法、必须走的入口） | `AGENTS.md` 的「硬性约束」类章节 |
| 工作树放哪 | 已有 `.agents/worktrees/` 或 `.worktrees/` 惯例；都没有就问 |

## 停止条件

**停下来问用户**，只在：

- full 的 brief 待确认
- 信息不足，无法判断
- PR 待合并
- 不可逆操作、安全相关、工作树之外的副作用（推送共享分支、发布）
- review 修复循环到轮次上限

**不要停下来**：

- 实施中途的小歧义 → 自己裁决，理由进 issue 评论
- 构建 / 截图 / 设备排队 → 等
- review 挑出问题且没到上限 → 自己修再审
- 「要不要我继续」→ 不问

## 脚本的已知坑

- **planning statuses 是预览特性。** 仓库没开时脚本降级为「只加 assignee + 发评论」，`set` 会直接报错。这时状态只能靠 assignee 和评论判断。
- **状态 id 每次现查，不硬编码。** 不同仓库的 id 不同，形状也可能随预览特性变。
- **`setIssueStatus` 的两个变量都是 `ID!`。** 写成 `String!` 会得到 `variableMismatch`——脚本里已经是对的，别手改。
- **关 issue 会自动改状态**（`completed` → `Done`，`not planned` → `Not planned`），但 **reopen 会重置回 `Backlog`**。
- **认领冲突按状态判，不按人判。** 状态是 `Todo` / `In progress` 就拒绝，哪怕 assignee 是你自己；会话中断后接着做用 `--takeover`。
- **`@me` 要作为独立参数传。** 手敲 PowerShell 时 `--add-assignee @me` 会被当成 splatting，要加引号。
