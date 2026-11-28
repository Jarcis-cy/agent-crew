# Pi 可选派发选模

这是给带 `Agent` 子派发工具的 Pi 宿主使用的可选接入。总台判断任务档位并显式传入；普通 crew 命令始终离线运行，不加载 Pi。

## 启用

在项目根目录手写 `.team/model-routing.json`，由可信启动者设置 `CREW_ROUTING_ROOT` 为该项目根目录的绝对路径，再显式加载本仓的 `integrations/pi/index.ts`。例如支持该工具的 Pi 命令行宿主可用：

```sh
CREW_ROUTING_ROOT=/绝对路径/项目 pi --extension /绝对路径/agent-crew/integrations/pi/index.ts
```

嵌入 Pi 的宿主可在资源加载选项的 `additionalExtensionPaths` 中传该扩展绝对路径，并在加载前给进程设置同一个项目根。加载失败要看 Pi 的启动诊断；通用 Pi 不一定带 `Agent`，需要宿主提供兼容工具。无需安装扩展，也不修改 `~/.pi` 或项目 `.pi`。

下面的名字只是示例，实际必须换成 Pi 当前可用的 `provider/model`。三个档都要写，候选顺序从优先到备选：

```json
{
  "tiers": {
    "basic": { "candidates": ["vendor-a/small", "vendor-b/alternate"] },
    "standard": { "candidates": ["vendor-b/normal"] },
    "critical": { "candidates": ["vendor-c/strong"], "minimumThinking": "high" }
  },
  "deny": { "providers": ["vendor-d"], "models": ["vendor-a/retired"] },
  "prefer": { "providers": ["vendor-b"], "models": ["vendor-c/strong"] }
}
```

供应商名以 Pi 注册表的 provider ID 为准。`deny` 和 `prefer` 可省略，内部字段也可省略。禁用先于一切偏好；偏好先按 `models` 顺序，再按 `providers` 顺序，同等偏好保留档内候选顺序。配置有未知字段、空候选、重复值、无效思考档等错误时直接拒绝派发。模型必须是 Pi 当前可用的实体聊天模型；虚拟模型是请求时还会转派的别名，按 Pi 的 `pi-virtual` 标记排除，不能根据供应商名判断。

`minimumThinking` 可选，默认轻量 `off`、常规 `medium`、关键 `high`。可选值从低到高是 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；实际只选 Pi 对该模型提供的、达到下限的最低一档。候选都不合适时分别提示无可用模型、被规则筛除或思考强度不够。Pi 认为认证可用不代表账户还有额度；本接入不探测供应商 API，也不在请求失败后重试。

## 派发和边界

总台按本次任务选择 `Agent(model: 'crew:basic')`、`crew:standard` 或 `crew:critical`。接入会改写这一次新派发的模型参数，不更改总台当前模型或思考强度。加载接入后，省略档位、手写模型和 `auto:` 等写法都会被阻止；绑定根缺失、不是绝对路径或缺少配置时也会停派。未加载接入时现有行为不变。

绑定根在扩展加载时确定，所有经此扩展的会话都使用这一个根下的策略。例如从该项目子目录或关联工作树发起派发时，仍使用绑定根的配置；即使会话目录是另一项目也一样，因此启动者应为不同项目分别启动并绑定，不能依赖当前目录自动切换。

已启用时，由于无法可靠核对既有子会话的供应商，续跑会被阻止；关闭接入后仍按 Pi 原行为续跑。接入只管加载它的会话中通过 `Agent` 发起的新派发，不约束运行环境里另外安装的、主动改写工具参数或切换子会话模型的可信扩展，也不约束 API 网关内部的转发。每次选模前会让 Pi 离线刷新模型注册表；刷新失败就停派。随后子会话启动也会刷新一次，两次刷新之间如有并发改配置，本接入不保证结果；请保持受控环境和稳定配置。模型 ID 与思考后缀碰撞时会尝试下一个合规候选，否则报错停派。

## 复验

在本仓运行：

```sh
node --test tests/pi-routing.test.mjs
PI_WEB_ROOT=/绝对路径/pi-web node --test tests/pi-routing-real.test.mjs
```

第二条使用该 pi-web 安装的真实 Pi 和真实 `Agent` 实现，供应商及回答是本地合成数据，测试在只传入必要非敏感路径的独立进程中运行，临时隔离 HOME 和 Pi 目录；会验证虚拟模型排除、实体模型与思考强度传到子会话、总台模型不变，以及启动后保存的模型配置发生后缀冲突或思考能力变化时安全选备选或停派。它不继承真实供应商凭据，也不访问供应商服务。Pi 版本变化时应重跑，尤其核对 `pi-virtual` 标记和 Pi 支持思考档的接口。
