# 跨领域示例

两份极简的建队示例，让新用户和 Agent 一眼看懂 agent-crew 不挑行业。每份示例目录里有：

- `README.md`：一串可以原样运行的命令。把 `<仓库路径>` 换成 agent-crew 仓库的位置，在**这个目录的一份拷贝**里运行（`.team/` 和导出的包都是生成物，仓库不追踪）。
- `files/`：各角色的 `STATE.md`、`CRAFT.md` 和项目公共事实的样例。命令里用 `cp` 把它们放进 `.team/`，不用把模板在仓库里再抄一遍。
- 短视频示例还带 `FACTS.md`（放进 `.team/` 的公共事实）和 `BRIEF.sample.md`（跑完命令后 `.team/BRIEF.md` 的样子）。

- [`software-project/`](software-project/)：`backend`（后端）、`frontend`（前端）、`qa`（测试验收）三角色最小班底。
- [`short-video-studio/`](short-video-studio/)：`scriptwriter`（编剧）、`director`（导演分镜）、`editor`（剪辑成片）三角色最小班底。

命令和文件约定的完整说明在仓库的 [SKILL.md](../SKILL.md)。
