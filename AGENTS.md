# agent-crew 开发与施工指南

在开始实现之前，请先通读 [README.md](README.md) 和 [docs/DESIGN.md](docs/DESIGN.md)。

## 核心施工原则

1. **坚持零绑定与零依赖**
   - `agent-crew` 是一个跨 Agent 通用的 Skill，绝不依赖 Pi、Claude Code 或任何特定宿主的私有 API。
   - `scripts/` 中的管理脚本必须零外部依赖（选定 Python 3.9+ 纯标准库或 Node 24 纯内置模块即可），不要求用户 `pip install` 或 `npm install`。
   - 绝不修改用户的全局 Agent 配置、Git 全局设置或宿主扩展目录。

2. **保持极简与按需生长**
   - 初始化只生成最小骨架（`manifest.json`、`TEAM.md`、`BRIEF.md` 及实际创建的角色文件），绝不预先创建一堆空目录和空文件。
   - `SKILL.md` 保持短小精悍、高信号，让不同强度的模型都能轻松读懂并遵守；细节规则下沉到 `references/` 按需查阅。

3. **死守大白话与反压缩红线**
   - 所有协议文档、角色模板、示例和脚本提示均使用自然、直白的中文，禁止电报体和自造黑话。
   - `STATE.md` 只留当下活状态（结案即移入 `LOG.md`），`BRIEF.md` 严控 ≤ 2,000 字，`CRAFT.md` 严控条数上限并引导上位抽象合并。

4. **全离线自动化验收**
   - 为 `scripts/` 的全部子命令（`init`、`role`、`brief`、`inbox`、`check`、`export`、`import`、`craft-pack`）编写基于临时目录的离线回归测试，包括超限检测、撞号防护、路径穿越拒绝和导出排除缓存/凭据等边界用例。
   - 所有面向 `SKILL.md` 文档里的示例命令，必须用文档原样命令在测试中实跑通过。
