---
name: agent-crew
description: 给一个项目按需拉一支专家小分队。用零依赖的 crew 脚本在项目里建队（.team/）、添加、列出和归档角色、生成不超过 2,000 字的项目速览 BRIEF.md、给另一个角色提交接单并推进到结案归档，再做离线自检。当用户说“启用 agent-crew”“给这个项目建队”“加一个角色”“归档这个角色”“刷新项目速览”“给剪辑提一张交接单”“这张交接单做完了”“跑一下团队自检”时使用；任何能读写文件、执行命令的 Agent 都能用，只需要 Node 24。
---

# agent-crew：项目级专家团队编排

团队记录全部放在项目自己的 `.team/` 目录里，项目之间互不影响；不绑定任何 Agent，也不预设行业角色。

目前打通两条链路：**建队 → 加角色 → 列出角色 → 生成速览 → 自检**，以及**给角色提交接单 → 推进状态 → 结案归档 → 归档角色**。

## 怎么运行

只需要 Node 24，不联网、不装任何依赖。把 `<仓库路径>` 换成本 Skill 所在的仓库目录，`<项目目录>` 换成你的项目根目录（必须已经存在，脚本不会替你新建项目）。

```text
node <仓库路径>/scripts/crew.mjs init --project <项目目录> --name "科技短视频系列" --domain short-video
node <仓库路径>/scripts/crew.mjs role add --project <项目目录> director --title "导演" --scope "负责分镜和画面把控"
node <仓库路径>/scripts/crew.mjs role add --project <项目目录> editor --title "剪辑" --scope "负责剪辑成片"
node <仓库路径>/scripts/crew.mjs role list --project <项目目录>
node <仓库路径>/scripts/crew.mjs brief --project <项目目录>
node <仓库路径>/scripts/crew.mjs brief --project <项目目录> --write
node <仓库路径>/scripts/crew.mjs check --project <项目目录>
node <仓库路径>/scripts/crew.mjs init --project <项目目录> --name "科技短视频系列" --domain short-video --link-agents-md
node <仓库路径>/scripts/crew.mjs inbox file --project <项目目录> --to editor --from director --slug "ep3-rough-cut" --title "第 3 集粗剪" --body "分镜已定稿，请按 refs/storyboard-ep3.md 出一版粗剪，周五前给我看。"
node <仓库路径>/scripts/crew.mjs inbox status --project <项目目录> --role editor 001 --state in-progress --note "素材已导入时间线"
node <仓库路径>/scripts/crew.mjs inbox status --project <项目目录> --role editor 001 --state resolved --note "粗剪 v1 已出，放在 refs/cut-ep3-v1.md"
node <仓库路径>/scripts/crew.mjs inbox archive --project <项目目录> --role editor 001
node <仓库路径>/scripts/crew.mjs role archive --project <项目目录> editor
node <仓库路径>/scripts/crew.mjs brief --project <项目目录> --write
node <仓库路径>/scripts/crew.mjs check --project <项目目录>
```

第 8 行演示的是：建队之后随时可以补开 `--link-agents-md`（重复 `init` 不会改动已有内容）。后 7 行演示的是一次完整的交接：导演给剪辑提单 → 剪辑推进到处理中 → 写清结果后结案 → 整夹归档 → 剪辑这个角色不再需要了就归档 → 刷新速览、自检。

- `init` 只生成 `.team/manifest.json`、`TEAM.md`、`BRIEF.md`，不提前建角色、交接单或事实文件。传入的项目名或领域和已建的不一致会报冲突，什么都不改。
- `--link-agents-md` 是显式开关：在项目根 `AGENTS.md` 末尾追加「## 项目团队速览」和一句引导，只追加一次，不动原有内容。不加就不碰根目录文件。
- `role add` 只建这个角色的 `ROLE.md`、`STATE.md`，并登记进 `TEAM.md` 名册；角色已存在时保留旧文件、不重复登记。角色名会变成目录名，只用小写字母、数字和短横线（如 `backend`、`scriptwriter`）。
- `brief` 默认只打印；加 `--write` 才刷新 `.team/BRIEF.md`。
- `check` 全部通过返回 0，有问题返回 1 并逐条列出。
- `inbox file` 给同一个项目里的另一个角色提交接单。交接区放在**收件角色**的 `.team/roles/<角色名>/inbox/` 下，首次提单才创建。编号自动取、只增不减，归档后也不复用。标题写成一行的中文短句；正文可以多行，原样保存，不会被执行或当成命令。
- `inbox status` 把一张单往前推：待处理 → 处理中 → 已解决 / 已退回。不能倒退，终态不能再改；改成「已解决」或「已退回」必须带 `--note` 写清结果。每次变更都在 `ISSUE.md` 的「处理记录」下追加一行，你自己补写的行不会被动。
- `inbox archive` 只收已解决 / 已退回的单子：整个目录（`ISSUE.md` 加附件）移进 `inbox/archive/YYYY-MM/`，并从 `ACTIVE.md` 去掉这一行。归档后原文件照常能直接读。
- `role archive` 把整个角色目录移到 `.team/archive/roles/YYYY-MM/<角色名>/`，并从 `TEAM.md` 名册去掉它。还有「待处理 / 处理中」交接单的角色会拒绝归档；同一个月重复归档同名角色会加 `-2`、`-3`，绝不覆盖旧档。它不自动刷新速览，要跟上就再跑一次 `brief --write`。

## 文件约定（最小集）

| 文件 | 谁维护 | 约定 |
| --- | --- | --- |
| `.team/manifest.json` | `crew init` | 建队时生成一次，之后不动；`project_id` 移动目录也不变 |
| `.team/TEAM.md` | 脚本只管名册区，其余随手写 | 名册只认 `<!-- crew:roster:start -->` 和 `<!-- crew:roster:end -->` 之间的表格，标记之外的内容脚本原样保留；标题下「项目目标：」一行会进速览抬头 |
| `.team/roles/<角色名>/ROLE.md`、`STATE.md` | 角色自己 | 建角色时生成一次，之后脚本不再改。`STATE.md` 只留还在推进的事；它第一个二级标题下的列表，最前面 5 条会被摘进速览，所以最重要的事写在最上面 |
| `.team/BRIEF.md` | `crew brief --write`，人工区例外 | `<!-- crew:manual:start -->` 和 `<!-- crew:manual:end -->` 之间是人工维护的核心红线，刷新时原样保留；其余部分每次重写 |
| `.team/FACTS.md`（按需，手工建） | 各角色 | 一条事实一行，行首 `FACT-<号>`（可写成列表项），带 `YYYY-MM-DD` 日期；行内写了「【红线】」的会被挑进速览 |
| `.team/roles/<角色名>/CRAFT.md`（按需，手工建） | 角色自己 | 一条手艺一个顶格列表项（`- ` 开头）；以「★」开头的会被挑进速览 |
| `.team/roles/<角色名>/inbox/ACTIVE.md`（按需） | `crew inbox`，备注区随手写 | `<!-- crew:inbox:start -->` 和 `<!-- crew:inbox:end -->` 之间是「下一个序号」和未结案表格，脚本只做整行的增删改；标记之外的内容原样保留 |
| `.team/roles/<角色名>/inbox/NNN-<标识>/ISSUE.md`（按需） | `crew inbox file` / `status`，正文和附件归角色 | 头部一对 `<!-- crew:issue:head:start -->`、`<!-- crew:issue:head:end -->` 之间是编号、标识、状态等六行，脚本只改「状态」那一行、只在「## 处理记录」下追加；正文和同目录的附件原样不动 |
| `.team/roles/<角色名>/inbox/archive/YYYY-MM/`（按需） | `crew inbox archive` | 已结案的交接单整夹放这里，只搬不改 |
| `.team/archive/roles/YYYY-MM/<角色名>/`（按需） | `crew role archive` | 归档角色的整个目录，只搬不改 |

字数按字符数计（标点、空格、换行都算）。上限：`BRIEF.md` 2,000 字，`STATE.md` 6,000 字，`CRAFT.md` 40 条（30 条以上建议合并）。

交接的细则（状态怎么走、编号为什么不回收、几个人同时提单时的锁、出了问题怎么恢复）见 [references/INBOX.md](references/INBOX.md)。

## 速览怎么取舍

顺序是：项目与名册（含 `TEAM.md` 里写的项目目标）→ 人工核心红线 → 各角色在办事项 → 自动挑出的红线（`FACTS.md` 带【红线】的事实在前，标星手艺在后，最多 15 条，有几条取几条）。总量超过 2,000 字时，在办事项从每个角色的第 5 条往回少取，放不下的红线整条不要，并在放得下时注明「还有几条没放进来」；不会压缩句子或截半句。人工红线区加上固定抬头本身超限时直接报错，`BRIEF.md` 保持原样。

## 还没有做的

项目打包与导入、手艺包、跨领域示例目录、与 memloom 的联动都还在计划里，`check` 也不检查这些。

开发者的离线回归：`node --test <仓库路径>/tests/crew.test.mjs <仓库路径>/tests/crew-inbox.test.mjs`（只在临时目录里操作）。
