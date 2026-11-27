# 示例：短视频制片班底（scriptwriter / director / editor）

一个「科技短视频系列」怎么用 agent-crew 拉出最小班底。把 `<仓库路径>` 换成 agent-crew 仓库的位置，在这个目录的一份拷贝里按顺序运行。

## 建队、分工、提单、自检

```bash
node <仓库路径>/scripts/crew.mjs init --project . --name "科技短视频系列" --domain short-video
node <仓库路径>/scripts/crew.mjs role add --project . scriptwriter --title "编剧" --scope "负责选题和口播稿"
node <仓库路径>/scripts/crew.mjs role add --project . director --title "导演" --scope "负责分镜和画面把控"
node <仓库路径>/scripts/crew.mjs role add --project . editor --title "剪辑" --scope "负责剪辑成片和字幕"
cp -r files/. .team/
cp FACTS.md .team/FACTS.md
node <仓库路径>/scripts/crew.mjs brief --project . --write
node <仓库路径>/scripts/crew.mjs inbox file --project . --to editor --from director --slug ep3-rough-cut --title "第 3 集粗剪" --body "分镜已定稿，请按 refs/storyboard-ep3.md 出一版粗剪，周五前给我看。"
node <仓库路径>/scripts/crew.mjs check --project .
```

跑完之后看 `.team/BRIEF.md`：三个角色最靠前的在办事项、`FACTS.md` 里带【红线】的片头规定、导演和剪辑标★的手艺都在这一页上，总量不超过 2,000 字。[BRIEF.sample.md](BRIEF.sample.md) 是它的样子（速览里的「核心红线」人工区可以像样例那样自己补几行，脚本刷新时原样保留）。

公共事实都在 [FACTS.md](FACTS.md)，放进 `.team/` 之后其它文件只引用 `FACT-<号>`，不复制值：

- 画幅、片头时长、字幕字号这类「换一集也不会变」的规格写在这里，每条带日期和维护角色；
- 选题、分镜、剪辑进度写在各角色自己的 `STATE.md` 里，结了案就移到 `LOG.md`。

## 把导演的手艺带进下一个短视频项目

```bash
node <仓库路径>/scripts/crew.mjs craft-pack export --project . --role director --out ../director-craft.tar.gz
mkdir -p ../cooking-channel
node <仓库路径>/scripts/crew.mjs init --project ../cooking-channel --name "美食频道" --domain short-video
node <仓库路径>/scripts/crew.mjs role add --project ../cooking-channel director --title "导演" --scope "负责分镜和画面把控"
node <仓库路径>/scripts/crew.mjs craft-pack import --project ../cooking-channel --role director ../director-craft.tar.gz
node <仓库路径>/scripts/crew.mjs check --project ../cooking-channel
```

`../cooking-channel` 是另一个项目，只是导演这个角色多了几条从科技系列带过去的手艺。想连进度一起搬，就把第一段命令里的 `craft-pack export` 换成 `export`，再用 `import` 导入一个空目录。
