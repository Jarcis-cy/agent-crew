---
name: agent-crew
description: 给一个项目按需拉一支专家小分队。用零依赖的 crew 脚本在项目里建队（.team/）、添加和列出角色、生成不超过 2,000 字的项目速览 BRIEF.md 并做离线自检。当用户说“启用 agent-crew”“给这个项目建队”“加一个角色”“刷新项目速览”“跑一下团队自检”时使用；任何能读写文件、执行命令的 Agent 都能用，只需要 Node 24。
---

# agent-crew：项目级专家团队编排

团队记录全部放在项目自己的 `.team/` 目录里，项目之间互不影响；不绑定任何 Agent，也不预设行业角色。
本仓库目前只打通第一条链路：**建队 → 加角色 → 列出角色 → 生成速览 → 自检**。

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
```

最后一行演示的是：建队之后随时可以补开 `--link-agents-md`（重复 `init` 不会改动已有内容）。

- `init` 只生成 `.team/manifest.json`、`TEAM.md`、`BRIEF.md`，不提前建角色、交接单或事实文件。传入的项目名或领域和已建的不一致会报冲突，什么都不改。
- `--link-agents-md` 是显式开关：在项目根 `AGENTS.md` 末尾追加「## 项目团队速览」和一句引导，只追加一次，不动原有内容。不加就不碰根目录文件。
- `role add` 只建这个角色的 `ROLE.md`、`STATE.md`，并登记进 `TEAM.md` 名册；角色已存在时保留旧文件、不重复登记。角色名会变成目录名，只用小写字母、数字和短横线（如 `backend`、`scriptwriter`）。
- `brief` 默认只打印；加 `--write` 才刷新 `.team/BRIEF.md`。
- `check` 全部通过返回 0，有问题返回 1 并逐条列出。

## 文件约定（最小集）

| 文件 | 谁维护 | 约定 |
| --- | --- | --- |
| `.team/manifest.json` | `crew init` | 建队时生成一次，之后不动；`project_id` 移动目录也不变 |
| `.team/TEAM.md` | 脚本只管名册区，其余随手写 | 名册只认 `<!-- crew:roster:start -->` 和 `<!-- crew:roster:end -->` 之间的表格，标记之外的内容脚本原样保留；标题下「项目目标：」一行会进速览抬头 |
| `.team/roles/<角色名>/ROLE.md`、`STATE.md` | 角色自己 | 建角色时生成一次，之后脚本不再改。`STATE.md` 只留还在推进的事；它第一个二级标题下的列表，最前面 5 条会被摘进速览，所以最重要的事写在最上面 |
| `.team/BRIEF.md` | `crew brief --write`，人工区例外 | `<!-- crew:manual:start -->` 和 `<!-- crew:manual:end -->` 之间是人工维护的核心红线，刷新时原样保留；其余部分每次重写 |
| `.team/FACTS.md`（按需，手工建） | 各角色 | 一条事实一行，行首 `FACT-<号>`（可写成列表项），带 `YYYY-MM-DD` 日期；行内写了「【红线】」的会被挑进速览 |
| `.team/roles/<角色名>/CRAFT.md`（按需，手工建） | 角色自己 | 一条手艺一个顶格列表项（`- ` 开头）；以「★」开头的会被挑进速览 |

字数按字符数计（标点、空格、换行都算）。上限：`BRIEF.md` 2,000 字，`STATE.md` 6,000 字，`CRAFT.md` 40 条（30 条以上建议合并）。

## 速览怎么取舍

顺序是：项目与名册（含 `TEAM.md` 里写的项目目标）→ 人工核心红线 → 各角色在办事项 → 自动挑出的红线（`FACTS.md` 带【红线】的事实在前，标星手艺在后，最多 15 条，有几条取几条）。总量超过 2,000 字时，在办事项从每个角色的第 5 条往回少取，放不下的红线整条不要，并在放得下时注明「还有几条没放进来」；不会压缩句子或截半句。人工红线区加上固定抬头本身超限时直接报错，`BRIEF.md` 保持原样。

## 还没有做的

角色归档、交接单（inbox）、项目打包与导入、手艺包、跨领域示例目录、与 memloom 的联动都还在计划里，`check` 也不检查这些。

开发者的离线回归：`node --test <仓库路径>/tests/crew.test.mjs`（只在临时目录里操作）。
