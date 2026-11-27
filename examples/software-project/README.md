# 示例：软件研发班底（backend / frontend / qa）

一个「订单中台」项目怎么用 agent-crew 拉出最小班底。把 `<仓库路径>` 换成 agent-crew 仓库的位置，在这个目录的一份拷贝里按顺序运行。

## 建队、分工、提单、自检

```bash
node <仓库路径>/scripts/crew.mjs init --project . --name "订单中台" --domain software
node <仓库路径>/scripts/crew.mjs role add --project . backend --title "后端" --scope "负责订单接口、数据库迁移和对账任务"
node <仓库路径>/scripts/crew.mjs role add --project . frontend --title "前端" --scope "负责订单页面和交互"
node <仓库路径>/scripts/crew.mjs role add --project . qa --title "测试验收" --scope "负责回归用例和上线前验收"
cp -r files/. .team/
node <仓库路径>/scripts/crew.mjs brief --project . --write
node <仓库路径>/scripts/crew.mjs inbox file --project . --to qa --from backend --slug order-api-v2 --title "订单接口第 2 版可以验收了" --body "分页和导出都做完了，部署在测试环境。请按 FACT-2 的测试入口跑回归，周五前给结论。"
node <仓库路径>/scripts/crew.mjs check --project .
```

跑完之后：

- `.team/TEAM.md` 名册里有三个角色；`.team/BRIEF.md` 是不超过 2,000 字的速览：三个角色各自最靠前的在办事项、`files/FACTS.md` 里带【红线】的事实、`qa` 标★的手艺都在这一页上。
- `qa` 的交接区里有一张待处理的单子：`.team/roles/qa/inbox/001-order-api-v2/ISSUE.md`。推进它用 `crew inbox status`，写法见仓库的 [SKILL.md](../../SKILL.md)。
- 角色日常只读自己的 `ROLE.md`、`STATE.md` 和 `BRIEF.md`；干完活更新 `STATE.md`，再跑一次 `brief --write`。
- 端口、测试入口、唯一键这类「换个任务也不会变」的事实只写在 `FACTS.md`，每条带 `FACT-<号>`、日期和维护角色，别的文件只引用编号。

## 打包带走，换台机器还原，再把测试手艺带进下一个项目

```bash
node <仓库路径>/scripts/crew.mjs export --project . --out ../order-platform.tar.gz
mkdir -p ../order-platform-copy
node <仓库路径>/scripts/crew.mjs import --project ../order-platform-copy ../order-platform.tar.gz
node <仓库路径>/scripts/crew.mjs check --project ../order-platform-copy
node <仓库路径>/scripts/crew.mjs craft-pack export --project . --role qa --out ../qa-craft.tar.gz
mkdir -p ../data-platform
node <仓库路径>/scripts/crew.mjs init --project ../data-platform --name "数据中台" --domain software
node <仓库路径>/scripts/crew.mjs role add --project ../data-platform qa --title "测试验收" --scope "负责数据接口的验收"
node <仓库路径>/scripts/crew.mjs craft-pack import --project ../data-platform --role qa ../qa-craft.tar.gz
node <仓库路径>/scripts/crew.mjs check --project ../data-platform
```

`../order-platform-copy` 里得到一份 project_id 不变的完整副本。`../data-platform` 是另一个项目，只是 `qa` 这个角色多了从订单中台带过来的几条手艺，其它一概不受影响；项目包和手艺包都放在项目目录之外，不会被打进下一次导出。
