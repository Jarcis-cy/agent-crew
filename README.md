# agent-crew

**给每个复杂项目按需拉一支干活小分队——不绑死任何特定 AI Agent，不把行业角色写死在全局。**

`agent-crew` 是一套跨 Agent 通用的**项目级专家团队编排 Skill**（纯 Markdown 协议 + 极简轻量脚本）。无论是 Pi、Claude Code、Codex、Cursor 还是 Antigravity，只要支持读写文件和跑命令，就能直接用它在一个项目里组建由总台统筹的动态专家班子：

- 做**软件研发**，按需拉出 `backend`（后端）、`frontend`（前端）、`qa`（测试）、`ops`（运维）；
- 做**短视频制作**，按需拉出 `scriptwriter`（编剧）、`director`（导演）、`visual`（画面/生图生视频）、`editor`（剪辑）；
- 做**行业调研或内容策划**，按需拉出 `researcher`（资料检索）、`analyst`（交叉验证）、`writer`（主笔）。

> 配合姐妹项目 [**memloom**](https://github.com/Jarcis-cy/memloom) 使用，可以把“跟人走的个人工作记忆”和“跟项目走的动态专家编排”顺畅连起来；两者也可以各自完全独立安装使用。

---

## 它解决什么问题？

用 AI Agent 推进稍微复杂一点的项目时，经常会撞上四个问题：

1. **一个对话从头干到尾，很快混乱**
   需求、方案、踩坑、排障全混在同一段超长上下文里，Agent 注意力发散，改着后面忘了前面，甚至推翻自己刚才做过的决定。
2. **把专家写死在全局目录，换个领域就串门**
   如果把前后端、运维、安全这些角色硬写进全局 Agent 配置，等你明天开一个短视频项目或调研项目时，整个花名册完全牛头不对马嘴。
3. **团队记忆越记越肥，最后压成“加密电报”**
   状态文件里堆满几周前早就结案的旧账，手艺文件里塞满单次修 bug 的流水账；为了卡住字数上限，模型只好疯狂删主语、造缩写，把记录压得连人都读不懂。
4. **平时随手开个日常会话，项目里的致命坑全看不见**
   有时候你只是在项目里随手问一句或改个小东西，根本不想大张旗鼓启动“总台编排”——结果因为没加载专家目录，又一脚踩进上周刚踩过的坑里。

---

## 核心设计理念

### 1. 跟着项目走，按需生长（小项目不开，大项目一句话建队）
- 所有团队记录全部落在当前项目的 `.team/` 目录下，项目之间完全隔离。
- 简单小任务根本不用开启 `agent-crew`；复杂项目一句话按需拉角色，且**只建当下真用得上的文件**，绝不一上来生成几十个空文件夹。

### 2. 一页速览卡 `BRIEF.md`：日常随手聊也能防踩雷
- 工具自动把本项目**当前在推进的重点**和**最致命的 10~15 条大白话避坑红线**汇总成一份不超过 **2,000 字** 的 `.team/BRIEF.md`。
- 项目根目录的 `AGENTS.md` 里只放两行固定引导：“开工前先读 `.team/BRIEF.md`”。
- 这样哪怕你换了别的 Agent，或者只是随手开一个单人日常会话，进门一眼就能看见这个项目最不能踩的雷。

### 3. 状态只留最新，手艺设上限，彻底禁止压缩黑话
- **`STATE.md` 只记“当下活状态”**：只写还在推进、卡住、等待拍板的事。已经结案的工作完整归档进 `LOG.md` 或 `refs/`，不再逼着模型在状态页里留满屏压缩指针。
- **`CRAFT.md` 只留“真正能复用的手艺”**：取消“硬塞成一行电报”的格式要求，允许写自然、完整的中文大白话短段；同时给每个角色的手艺设定清晰上限（建议 30~40 条），接近上限就往上抽象合并或淘汰过时项。
- **一线干活减负**：干活专家专注把活干漂亮、给出可核验的证据；繁琐的状态收页、手艺合并和去重交给专门的轻量整理步骤或后台引擎去收尾，不让一线干活模型分心背一堆档案管理规则。

### 4. 一句话打包项目记忆 & 领域手艺包
- **打包项目记忆**：对模型说“打包这个项目的团队记忆”，一键把整个 `.team/` 打成便携压缩包，换台电脑或换个 Agent 一句话加载即恢复全套班底和进度。
- **复用领域手艺，不写死固定人**：短视频项目 A 里攒出来的“导演/剪辑手艺”，可以导出成一份极轻的手艺包，开短视频项目 B 时直接导入复用，而软件研发项目完全不受打扰。

---

## 真实运转画面：开一个全新项目只需要 3 步

以开一个全新的**短视频制作项目**为例：

```text
第 1 步：建队（只需一句话）
  你对总台说：“这个项目启用 agent-crew，我们要做一个科技短视频系列，先拉编剧、导演、剪辑三个角色。”
  → 工具自动在当前项目下创建 .team/，并在根目录 AGENTS.md 加上两行 BRIEF 引导。

第 2 步：总台派活（角色轻装上阵）
  总台派“导演”出分镜时，导演只需要读极薄的三样东西：
  ① 个人底线（来自你的个人习惯 / memloom）
  ② 导演的岗位说明与当前活状态（.team/roles/director/ROLE.md + STATE.md）
  ③ 本轮具体任务

第 3 步：收尾与沉淀
  导演交付分镜稿并写下极简结论 → 收尾步骤更新 STATE.md、追加 LOG.md、刷新 .team/BRIEF.md。
  以后你在任何 Agent 里随手打开这个目录，立刻就能接着往下做。
```

---

## `.team/` 目录结构（按需生长）

初始化时只生成标星号的核心骨架，其余文件等到项目真正需要时才创建：

```text
<你的项目根目录>/
├── AGENTS.md                  # 仅加 2 行入口：开工前先读 .team/BRIEF.md
└── .team/
    ├── TEAM.md                # ★ 当前项目的动态角色花名册与分工边界
    ├── BRIEF.md               # ★ 自动汇总的项目速览卡（≤ 2000 字：核心避坑 + 当前重点）
    ├── FACTS.md               #   跨角色共享的项目公共事实（按需创建，唯一事实源）
    ├── CRAFT.md               #   项目级手艺（按需创建；只认「- ★」开头的条目，会进速览）
    ├── .gitignore             #   (按需) init --with-memloom 才维护：让 memloom 的本地记忆库不进 Git
    ├── .mind.db               #   (可选) memloom 的本地记忆库；crew 脚本不读不写、打包不带
    ├── archive/               #   归档区（按需生成，只搬不改）
    │   └── roles/YYYY-MM/<角色名>/   # 归档角色的整个目录（crew role archive）
    └── roles/
        └── <角色名>/           # 如 backend / director / editor
            ├── ROLE.md        # ★ 岗位职责、写边界、大白话写作纪律
            ├── STATE.md       # ★ 当下最新活状态（只留未结事项，结案即清出）
            ├── inbox/         #   交给这个角色的交接单（按需启用，crew inbox 维护）
            │   ├── ACTIVE.md  #     未结案清单 +「下一个序号」
            │   ├── NNN-<标识>/ISSUE.md   # 一张交接单，附件放同一个目录
            │   └── archive/YYYY-MM/      # 已结案的交接单整夹归档
            ├── CRAFT.md       #   本角色可复用手艺（≤ 30~40 条大白话，超限抽象合并）
            ├── DECISIONS.md   #   重要拍板记录与理由（按需创建）
            ├── LOG.md         #   历史流水记录（按需追加）
            └── refs/          #   长材料、证据原件与归档（按需创建）
```

---

## 与 `memloom` 的协作方式（零硬依赖，可选开启）

- **单独使用 `agent-crew`（100% 可用）**：零外部插件依赖，纯 Markdown + 极简 CLI 脚本即可完整运转，放进任何支持 Skill 的 Agent 都能直接跑。不装 `memloom` 不会少任何功能，脚本也不会去探测它装没装。
- **同时安装了 [memloom](https://github.com/Jarcis-cy/memloom)（可选联动）**，两边只靠项目目录里的几份 Markdown 和一个项目身份接在一起，`agent-crew` 这一侧做的是：
  - 建队时加 `init --with-memloom`（建好之后随时可以补开），脚本只在 `.team/.gitignore` 里幂等维护一行 `/.mind.db*`，让 memloom 放在 `.team/` 下的本地记忆库（`.mind.db` 和它的 `-wal` / `-shm` 文件）不进 Git。不带这个开关，脚本不探测、不调用、不安装 memloom，也不碰 `.gitignore` 和 `.mind.db`；
  - 项目级手艺写在可选的 `.team/CRAFT.md` 里，和角色手艺同一套写法。`crew brief` 只认以「- ★」开头的条目，按「`FACTS.md` 的红线 → 项目手艺 → 各角色手艺」的顺序挑进速览，三处共用 15 条、全文不超过 2,000 字；`crew check` 只在这个文件存在时查它的 40 条硬上限、读路径和文件形态，不读数据库，也不会说「memloom 就绪」；
  - 这条通道是单向的：`agent-crew` 只读 Markdown，从不读 SQLite；`.team/manifest.json` 里的 `project_id` 是稳定的项目身份，供 memloom 认项目。手写的项目 Markdown 永远归项目所有。
- **memloom 那一侧现在是什么样（如实说）**：memloom 已经把这一头接通了。它把自己凝结出的原则写成「- ★ 触发场景：行动准则」这样的条目，**单向**写进项目的 `.team/CRAFT.md` 和已有角色的 `.team/roles/<角色名>/CRAFT.md` 里由它自管的一段（`<!-- memloom:craft:start -->` 到 `<!-- memloom:craft:end -->` 之间）：段外你手写的文字一个字节不动，手写加生成合计照样不超过 40 条，放不下就少写并在它自己的回执里说明，不截半句；它从不把这些 Markdown 反写回自己的数据库。`BRIEF.md` 只有 `crew brief --write` 这一个渲染器：memloom 不另写一份速览，只有你明确把可信的 `crew.mjs` 绝对路径配给它（`MEMLOOM_CREW_CLI`）时，它才调用这一条命令来刷新，没配就如实提示你手动刷新。这条联动做过跨仓实测：memloom 仓库的离线测试里有一条用真实 `crew.mjs` 跑的用例（`tests/host-interop.test.ts`），从建队、加角色、生成项目和角色手艺、刷新速览且人工红线区原样，到自检、打包不带数据库，已经对着本仓已发布的版本实跑通过。约定的全文在 memloom 仓库的 `docs/HOST-CONTRACT.md`（第 7 节「和 agent-crew 的单向联动」）。对 `agent-crew` 来说这些都是可选的：它不安装、不调用、不读取 memloom，也不读数据库，没装 memloom 时上面的命令一个不少、照常能用。

## 当前进度：建队自检、角色交接、打包迁移三条链路已经能跑

仓库现在提供三条可用链路（只需要 Node 24，不联网、不装依赖）：用 `scripts/crew.mjs` 在一个已有项目里 `init` 建队（只生成 `manifest.json`、`TEAM.md`、`BRIEF.md`；加 `--with-memloom` 才多一个只含一行忽略规则的 `.gitignore`）、`role add` / `role list` / `role archive` 增列、列出、归档角色、`brief --write` 汇总不超过 2,000 字的项目速览、`check` 做离线自检；`inbox file` / `inbox status` / `inbox archive` 给另一个角色提交接单、推进到结案并整夹归档；`export` 把整个 `.team/` 打成带 sha256 清单的 `.tar.gz`（自动排除缓存、锁、临时文件和疑似凭据）、`import` 还原到干净目录或合并进同一个项目、`craft-pack export` / `import` 把一个角色的手艺带到下一个项目。命令、文件约定和上限都写在 [SKILL.md](SKILL.md)，交接的细则在 [references/INBOX.md](references/INBOX.md)，包的格式、排除规则和合并方式在 [references/PORTABLE.md](references/PORTABLE.md)；`examples/` 里有两份跨领域示例（软件研发班底、短视频制片班底），各自 README 的命令可以原样运行；离线回归是 `node --test tests/crew.test.mjs tests/crew-inbox.test.mjs tests/crew-portable.test.mjs`。

可选的 Pi 派发选模可按任务难度、候选顺序和禁用规则选择子模型；启用方式和限制见 [Pi 选模说明](references/PI-MODEL-ROUTING.md)。普通 crew 命令不依赖 Pi。

这一段刻意只做这些：模板暂时内嵌在脚本里（避免两处维护）。和 memloom 的联动在 `agent-crew` 这一侧只有一个兼容口——`init --with-memloom` 维护 `.team/.gitignore` 里的 `/.mind.db*`，`brief` / `check` 认得可选的 `.team/CRAFT.md`；脚本始终不读写 `.mind.db`、不安装也不调用 memloom，导出时不打包 `.mind.db*`（`.gitignore` 和 `CRAFT.md` 是普通文字，照常随包走）。memloom 往 `.team/CRAFT.md` 单向写它自管的那一段、需要时调用 `crew brief --write`，这些发生在它那一侧，两仓的联动已经实测过（见上一节）；本仓不为此增加任何依赖。

---

## 仓库结构与技术选型

为了保证跨平台、零折腾，`agent-crew` 的核心形态是一个**标准 Skill 包**：
- **协议与模板**：纯 Markdown（`SKILL.md`、`references/`；TEAM / ROLE / STATE / BRIEF 的模板内嵌在脚本里，避免两处维护），任何 Agent 读了就能按规矩干活；
- **管理脚本（`scripts/`）**：Node 24 零外部依赖的 ESM 脚本（`crew.mjs` 是入口，`crew-portable.mjs` 和 `crew-tar.mjs` 管便携包），提供幂等、防撞号、防写花的机械操作（`init`、`role`、`brief`、`check`、`inbox`、`export`、`import`、`craft-pack`）。

```text
agent-crew/
├── SKILL.md                   # 总台与角色共用的极简统一入口
├── docs/
│   └── DESIGN.md              # 完整协议、目录规范、CLI 规格与验收标准
├── references/                # 按需展开的细分协议（交接 inbox.md、打包迁移 PORTABLE.md）
├── scripts/                   # 零依赖本地管理脚本 crew（crew.mjs、crew-portable.mjs、crew-tar.mjs）
├── examples/                  # 跨领域建队示例（软件研发班底 / 短视频制片班底）
├── tests/                     # 离线临时目录自动化回归测试
└── AGENTS.md                  # 给施工 Agent 的项目纪律与验收清单
```

---

## 延伸阅读

- 想看完整的编排协议、CLI 命令规格、`BRIEF.md` 生成逻辑、手艺包导入导出格式以及验收标准，请直接阅读 [docs/DESIGN.md](docs/DESIGN.md)。
- 项目包与手艺包的格式、排除规则、合并方式和恢复步骤在 [references/PORTABLE.md](references/PORTABLE.md)。
- 如果你是来参与开发的 AI Agent，开工前请先读 [AGENTS.md](AGENTS.md)。

## License

MIT © 2026 Jarcis-cy
