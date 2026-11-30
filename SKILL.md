---
name: agent-crew
description: 给一个项目按需拉一支专家小分队。用零依赖的 crew 脚本在项目里建队（.team/）、添加、列出和归档角色、生成不超过 2,000 字的项目速览 BRIEF.md、给另一个角色提交接单并推进到结案归档、做离线自检，还能把整个项目的团队记忆打包成 .tar.gz 导入另一台机器、把一个角色的手艺打包带到下一个同类项目；建队时可以顺手让 Git 忽略 memloom 的本地记忆库。当用户说“启用 agent-crew”“给这个项目建队”“加一个角色”“归档这个角色”“刷新项目速览”“给剪辑提一张交接单”“这张交接单做完了”“跑一下团队自检”“打包这个项目的团队记忆”“导入项目包”“导出手艺包”“把这个手艺包导入”时使用；任何能读写文件、执行命令的 Agent 都能用，只需要 Node 24。
---

# agent-crew：项目级专家团队编排

团队记录全部放在项目自己的 `.team/` 目录里，项目之间互不影响；不绑定任何 Agent，也不预设行业角色。

目前打通三条链路：**建队 → 加角色 → 列出角色 → 生成速览 → 自检**，**给角色提交接单 → 推进状态 → 结案归档 → 归档角色**，以及**导出项目包 → 导入干净目录或已有项目 → 导出一个角色的手艺包 → 追加到另一个项目**。

## 总台派活时选难度

总台看本次任务本身，不按角色名定档，也不额外调用模型分类：**轻量**用于范围清楚、可直接核对的小型提取或机械修改；**常规**用于需要专业判断、实现或排查，但边界和验收明确的工作；**关键**用于高风险、难以撤回、跨多个复杂环节或需要深入推理的决定与实现。按完成目标所必需的难度选择，有不确定或高影响时提高一档，不借提高档位扩大任务范围。

带兼容 `Agent` 工具的 Pi 可显式启用可选选模接入，按档位和用户配置选择模型；配置、边界与命令见 [references/PI-MODEL-ROUTING.md](references/PI-MODEL-ROUTING.md)。其他宿主照常使用自己的派发方式。

## 怎么运行

只需要 Node 24，不联网、不装任何依赖。把 `<仓库路径>` 换成本 Skill 所在的仓库目录，`<项目目录>` 换成你的项目根目录（必须已经存在，脚本不会替你新建项目）。最后 5 行还用到 `<新项目目录>`（一个空着的已有目录，演示把包导进去）、`<项目包>` 和 `<手艺包>`（两个包文件要写到的位置，放在 `.team/` 之外）。

```text
node <仓库路径>/scripts/crew.mjs init --project <项目目录> --name "科技短视频系列" --domain short-video
node <仓库路径>/scripts/crew.mjs role add --project <项目目录> director --title "导演" --scope "负责分镜和画面把控"
node <仓库路径>/scripts/crew.mjs role add --project <项目目录> editor --title "剪辑" --scope "负责剪辑成片"
node <仓库路径>/scripts/crew.mjs role list --project <项目目录>
node <仓库路径>/scripts/crew.mjs brief --project <项目目录>
node <仓库路径>/scripts/crew.mjs brief --project <项目目录> --write
node <仓库路径>/scripts/crew.mjs check --project <项目目录>
node <仓库路径>/scripts/crew.mjs init --project <项目目录> --name "科技短视频系列" --domain short-video --link-agents-md
node <仓库路径>/scripts/crew.mjs init --project <项目目录> --name "科技短视频系列" --domain short-video --with-memloom
node <仓库路径>/scripts/crew.mjs inbox file --project <项目目录> --to editor --from director --slug "ep3-rough-cut" --title "第 3 集粗剪" --body "分镜已定稿，请按 refs/storyboard-ep3.md 出一版粗剪，周五前给我看。"
node <仓库路径>/scripts/crew.mjs inbox status --project <项目目录> --role editor 001 --state in-progress --note "素材已导入时间线"
node <仓库路径>/scripts/crew.mjs inbox status --project <项目目录> --role editor 001 --state resolved --note "粗剪 v1 已出，放在 refs/cut-ep3-v1.md"
node <仓库路径>/scripts/crew.mjs inbox archive --project <项目目录> --role editor 001
node <仓库路径>/scripts/crew.mjs role archive --project <项目目录> editor
node <仓库路径>/scripts/crew.mjs brief --project <项目目录> --write
node <仓库路径>/scripts/crew.mjs check --project <项目目录>
node <仓库路径>/scripts/crew.mjs export --project <项目目录> --out <项目包>
node <仓库路径>/scripts/crew.mjs import --project <新项目目录> <项目包>
node <仓库路径>/scripts/crew.mjs check --project <新项目目录>
node <仓库路径>/scripts/crew.mjs craft-pack export --project <项目目录> --role director --out <手艺包>
node <仓库路径>/scripts/crew.mjs craft-pack import --project <新项目目录> --role director <手艺包>
```

第 8–9 行演示的是：建队之后随时可以补开 `--link-agents-md` 和 `--with-memloom`（重复 `init` 不会改动已有内容）。第 10–16 行演示的是一次完整的交接：导演给剪辑提单 → 剪辑推进到处理中 → 写清结果后结案 → 整夹归档 → 剪辑这个角色不再需要了就归档 → 刷新速览、自检。最后 5 行演示的是打包与迁移：把项目包导出 → 导入一个空目录并自检 → 导演后来又写了手艺（假设写在 `.team/roles/director/CRAFT.md` 里），单独打包 → 追加到新项目里导演的 `CRAFT.md`。

- `init` 只生成 `.team/manifest.json`、`TEAM.md`、`BRIEF.md`，不提前建角色、交接单或事实文件。传入的项目名或领域和已建的不一致会报冲突，什么都不改。
- `--link-agents-md` 是显式开关：在项目根 `AGENTS.md` 末尾追加「## 项目团队速览」和一句引导，只追加一次，不动原有内容。不加就不碰根目录文件。
- `--with-memloom` 也是显式开关：只在 `.team/.gitignore` 里幂等维护一行 `/.mind.db*`（已有就不动，没有才在末尾追加，原有内容和行尾不动；建队时或之后补开都行），让 memloom 的本地记忆库不进 Git。它不安装、不调用 memloom，也不读写 `.mind.db`；不带这个开关，脚本连这两个文件都不会去碰，没装 memloom 照样能用。
- `role add` 只建这个角色的 `ROLE.md`、`STATE.md`，并登记进 `TEAM.md` 名册；角色已存在时保留旧文件、不重复登记。角色名会变成目录名，只用小写字母、数字和短横线（如 `backend`、`scriptwriter`）。
- `brief` 默认只打印；加 `--write` 才刷新 `.team/BRIEF.md`。
- `check` 全部通过返回 0，有问题返回 1 并逐条列出。
- `inbox file` 给同一个项目里的另一个角色提交接单。交接区放在**收件角色**的 `.team/roles/<角色名>/inbox/` 下，首次提单才创建。编号自动取、只增不减，归档后也不复用。标题写成一行的中文短句；正文可以多行，原样保存，不会被执行或当成命令。
- `inbox status` 把一张单往前推：待处理 → 处理中 → 已解决 / 已退回。不能倒退，终态不能再改；改成「已解决」或「已退回」必须带 `--note` 写清结果。每次变更都在 `ISSUE.md` 的「处理记录」下追加一行，你自己补写的行不会被动。
- `inbox archive` 只收已解决 / 已退回的单子：整个目录（`ISSUE.md` 加附件）移进 `inbox/archive/YYYY-MM/`，并从 `ACTIVE.md` 去掉这一行。归档后原文件照常能直接读。
- `role archive` 把整个角色目录移到 `.team/archive/roles/YYYY-MM/<角色名>/`，并从 `TEAM.md` 名册去掉它。还有「待处理 / 处理中」交接单的角色会拒绝归档；同一个月重复归档同名角色会加 `-2`、`-3`，绝不覆盖旧档。它不自动刷新速览，要跟上就再跑一次 `brief --write`。
- `export` 把整个 `.team/` 打成 gzip 压缩的 tar 包，清单里记着种类、项目身份和每个文件的 sha256；缓存数据库、锁、临时文件和疑似凭据按文件名或内容特征排除，并在回执里列出路径（不列内容）。`--out` 必须显式给出、放在 `.team/` 之外，已有同名包时拒绝覆盖。
- `import` 把项目包导回一个已有目录：没有 `.team/` 就原样还原（project_id 不变）；已有 `.team/` 只接受同一个 project_id。默认 `merge` 只新增本地没有的文件和完整角色（名册跟着登记），本地已有的文件一个不覆盖，两边都有的交接区要么完全一样、要么整块不动；合不来的逐处列出来，退出码 1。`--mode replace` 才用包里的内容替换同名文件，包里没有的本地文件不删；会让名册或交接区对不上时整个拒绝、一个字节都不改。
- `craft-pack export` 只带一个角色的 `CRAFT.md`；`craft-pack import` 把它追加到另一个项目里**已经存在**的角色 `CRAFT.md` 末尾：原来写的和多行手艺原样保留，已有的条目不重复追加，加上去会超过 40 条就先拒绝。包里的内容只是文字，不会被执行。

## 文件约定（最小集）

| 文件 | 谁维护 | 约定 |
| --- | --- | --- |
| `.team/manifest.json` | `crew init` | 建队时生成一次，之后不动；`project_id` 移动目录也不变 |
| `.team/TEAM.md` | 脚本只管名册区，其余随手写 | 名册只认 `<!-- crew:roster:start -->` 和 `<!-- crew:roster:end -->` 之间的表格，标记之外的内容脚本原样保留；标题下「项目目标：」一行会进速览抬头 |
| `.team/roles/<角色名>/ROLE.md`、`STATE.md` | 角色自己 | 建角色时生成一次，之后脚本不再改。`STATE.md` 只留还在推进的事；它第一个二级标题下的列表，最前面 5 条会被摘进速览，所以最重要的事写在最上面 |
| `.team/BRIEF.md` | `crew brief --write`，人工区例外 | `<!-- crew:manual:start -->` 和 `<!-- crew:manual:end -->` 之间是人工维护的核心红线，刷新时原样保留；其余部分每次重写 |
| `.team/FACTS.md`（按需，手工建） | 各角色 | 一条事实一行，行首 `FACT-<号>`（可写成列表项），带 `YYYY-MM-DD` 日期；行内写了「【红线】」的会被挑进速览 |
| `.team/CRAFT.md`（按需，手工建） | 项目里的人（memloom 只写它自管的那一段） | 项目级手艺，和角色手艺同一套写法：一条手艺一个顶格列表项（`- ` 开头）；以「- ★」开头的会被挑进速览，排在 `FACTS.md` 红线之后、各角色手艺之前，和它们共用 15 条。装了 memloom 时，它会把凝结出的条目以「- ★」单向写进这里由它自管的一段（`<!-- memloom:craft:start -->` 到 `<!-- memloom:craft:end -->`），段外归你手写；在脚本看来都是普通的行，只认「- ★」 |
| `.team/roles/<角色名>/CRAFT.md`（按需，手工建） | 角色自己 | 一条手艺一个顶格列表项（`- ` 开头）；以「★」开头的会被挑进速览 |
| `.team/roles/<角色名>/inbox/ACTIVE.md`（按需） | `crew inbox`，备注区随手写 | `<!-- crew:inbox:start -->` 和 `<!-- crew:inbox:end -->` 之间是「下一个序号」和未结案表格，脚本只做整行的增删改；标记之外的内容原样保留 |
| `.team/roles/<角色名>/inbox/NNN-<标识>/ISSUE.md`（按需） | `crew inbox file` / `status`，正文和附件归角色 | 头部一对 `<!-- crew:issue:head:start -->`、`<!-- crew:issue:head:end -->` 之间是编号、标识、状态等六行，脚本只改「状态」那一行、只在「## 处理记录」下追加；正文和同目录的附件原样不动 |
| `.team/roles/<角色名>/inbox/archive/YYYY-MM/`（按需） | `crew inbox archive` | 已结案的交接单整夹放这里，只搬不改 |
| `.team/archive/roles/YYYY-MM/<角色名>/`（按需） | `crew role archive` | 归档角色的整个目录，只搬不改 |

字数按字符数计（标点、空格、换行都算）。上限：`BRIEF.md` 2,000 字，`STATE.md` 6,000 字，`CRAFT.md` 40 条（30 条以上建议合并）。

交接的细则（状态怎么走、编号为什么不回收、几个人同时提单时的锁、出了问题怎么恢复）见 [references/INBOX.md](references/INBOX.md)。

## 速览怎么取舍

顺序是：项目与名册（含 `TEAM.md` 里写的项目目标）→ 人工核心红线 → 各角色在办事项 → 自动挑出的红线（`FACTS.md` 带【红线】的事实在前，项目 `CRAFT.md` 的标星手艺居中，各角色 `CRAFT.md` 的标星手艺在后，三处共用 15 条，有几条取几条）。总量超过 2,000 字时，在办事项先按「每个角色的前 k 条」一起从 5 往回少取；连每个角色 1 条都放不下时，改按名册顺序逐个角色试它的完整首条，放不下的角色跳过，能容下的其他角色照样展示，不会为了绕开超长首条去挑这个角色后面的条目。只要有事没放进来，正文里一定保留一句遗漏说明并指向各角色的 `STATE.md`：这句说明先占预算，红线挤不掉它；红线整条进出，放得下的才进，并在放得下时注明「还有几条没放进来」。不会压缩句子或截半句。人工红线区加上固定抬头本身超过上限，或者虽然没超过、但剩下的地方连一句最短的在办事项遗漏提示也放不下时，直接报错、一个字节都不写，`BRIEF.md` 保持原样。

## 打包、迁移与手艺包

包是标准的 gzip 压缩 tar（`tar -tzf <包>` 能列出条目），第一个条目是清单 `crew-package.json`。导出时排除 `.mind.db*`、其它数据库和缓存目录、`.crew.lock`、`*.tmp` 这类临时文件，以及 `.env`、`*.pem`、`id_rsa*` 这类按名字看就像凭据的文件和含私钥块、固定形状令牌的内容——脚本认不出普通手写文字里的密钥，分享前请自己再看一眼。导入前所有检查（路径不越界、没有链接和重复条目、sha256、内外 project_id 一致）都做完才开始写，中途失败按相反顺序撤回。`.team/.gitignore` 和 `.team/CRAFT.md` 是普通文字，照常随包走。细节见 [references/PORTABLE.md](references/PORTABLE.md)。

## 和 memloom 的联动现在是什么样

已经接通，也做过跨仓实测。memloom 把凝结出的原则写成「- ★ 触发场景：行动准则」，单向写进 `.team/CRAFT.md` 和已有角色的 `.team/roles/<角色名>/CRAFT.md` 里由它自管的一段（`<!-- memloom:craft:start -->` 到 `<!-- memloom:craft:end -->`）：段外的手写条目原样保留，手写加生成合计不超过 40 条，放不下就少写、不截句，也绝不从 Markdown 反写回它的数据库。速览只有 `crew brief --write` 这一个渲染器：memloom 只在你把可信的 `crew.mjs` 绝对路径配给它（`MEMLOOM_CREW_CLI`）时才调用这一条命令，没配就提示你手动刷新。memloom 仓库的离线测试里有一条用真实 `crew.mjs` 跑的联动用例（`tests/host-interop.test.ts`），已经对着本仓已发布的版本实跑通过；约定的全文在它的 `docs/HOST-CONTRACT.md` 第 7 节。

本仓这一侧照旧不安装、不调用、不读取 memloom，也不读数据库：`check` 只检查 `.team/CRAFT.md` 存不存在、形态对不对、条数超不超 40，不检查 memloom 装没装。没装 memloom，这一页里的命令全都照常能用。

开发者的离线回归：`node --test <仓库路径>/tests/crew.test.mjs <仓库路径>/tests/crew-inbox.test.mjs <仓库路径>/tests/crew-portable.test.mjs`（只在临时目录里操作）。两份跨领域示例（软件研发班底、短视频制片班底）在仓库的 `examples/` 下，各自 README 里的命令可以原样运行。
