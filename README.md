# dsh-team-model

[![license](https://img.shields.io/badge/license-BSD--3--Clause-blue.svg)](LICENSE)

Agent Teams（`@deepseek-ai/dsh-experimental-agent-team-profile`）的**协作与模型路由插件**：
可以让**新开始的会话默认启用团队协作**（默认关闭）；Lead 永远跟随主对话，所有非 Lead teammate
共用一套「提供商 / 模型 / 思考强度 / 输出上限」配置；可选地（默认关闭）把**同一套配置**也套用到
普通后台 subagent 与 fork。

此外提供**对话框模型预设**：在设置页保存若干命名的「提供商 + 模型 + 思考强度」组合后，主对话输入框
下方的模型选择器会被替换成预设列表，点一下整套配置一次到位，不再逐项选择（没有预设时保持宿主原生选择器）。

## 安装

包自带 bundle 补丁（`dsh.bundle.patch` → `cordis.patch.yml`），装进 profile 时由宿主安装器
自动选中并插入唯一 Host entry（`id: dsh-team-model`），无需手工改 profile 的入口列表：

```bash
# 方式一：装进 profile（推荐）
dsh plugin --profile web add github:Seryta/dsh-team-model

# 方式二：直接给运行中的实例注入（dsh-super-injector，开发用）
dev_inject_plugin {"dir": "/path/to/dsh-team-model"}
```

`lib/` 是随仓库提交的构建产物，git 依赖即可直接跑。官方 HMR 支持在 profile 重新装配时加载链接插件的构建产物变化，无需重启；未启用 HMR 时才需重启。加载后打开 Web → 设置 → **团队协作**。
团队路由本身需要启用官方团队组合包：`@deepseek-ai/dsh-experimental-agent-team-profile`
（设置 → 插件 → 智能体团队）；**只给普通 subagent 用**时不需要它。

配置入口在 profile 的 `cordis.patch.yml` 里按 id 覆写即可（`config` 整体替换，不会深合并）：

```yaml
- id: dsh-team-model
  config:
    provider: magpie
    model: group/ds-flash
    includeSubagents: false     # 可选；默认 false
    defaultTeamEnabled: false   # 可选；默认 false；新会话默认启用团队协作
```

这些值只作**初始默认值**；设置页写入的 `$DSH_HOME/dsh-team-model.json` 优先。

## 依赖与构建

- 运行时依赖由宿主提供：`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`react`
- 构建：`npm run build:all`（host 用 checkout 里的 tsc，client 用 tsdown）
- 门禁：`bash scripts/check.sh`（见「构建与验证」）

| 角色 | 模型来源 |
|---|---|
| Team Lead（主对话） | **始终跟随主对话**：Lead 就是主对话 agent 本身，路由由当前会话的模型选择决定，本插件从不改写它 |
| 所有非 Lead teammate（`context: fresh`） | **默认继承 Lead（= 主对话）**；一旦在设置页配置了 provider/model，全部新建 teammate 共用这一套配置（走 `agentOptions`） |
| 所有非 Lead teammate（`context: fork`） | 同上，配置路由同样生效：fork 会继承 Lead 的对话，种子里的 Lead 选择会被插件在末尾补的一帧 `model/selection` 压过（见「实现」） |
| 普通后台 subagent（`subagent` / `subagent_fork`） | **默认不受影响**（跟随宿主原生继承）；只有打开「普通子代理也使用此配置」后才用上面这套配置 |

## 路由范围（team / 普通 subagent）

开关 `includeSubagents` 决定这套配置覆盖到哪一层：

| | `includeSubagents: false`（默认） | `includeSubagents: true` |
|---|---|---|
| 团队 teammate（0.2 `spawn_teammate`；0.3 团队模式下的 `subagent` / `subagent_fork`） | 用插件配置（0.3 已给出模型选项时保留宿主决议） | 用插件配置（不变） |
| 普通 `subagent` / `subagent_fork` 后台委派 | 宿主原生继承（Lead 路由） | 也改用插件配置 |
| Lead 自己 | 永不改写 | 永不改写 |
| `workflow` 的 PTC 委派 | 不受影响 | 不受影响 |
| 外部后端（`agentOptions: false` 的 provider） | 不受影响 | 不受影响 |

“普通后台委派”指**内置后端 `spawn` / `fork`** 发起的委派，后端名是判定主体；此外还要求
`delivery: 'parent'`、调用方**原本不预留 childId**（0.2 团队 spawn 会预留），并把后端声明的
`agentOptions` 与本地可继续能力（0.3 `continuable: true`，0.2 `prepareContinuable`）作为附加条件
（外部后端通常在这里被排除）。
因此 `workflow`（caller 交付）与不支持模型覆盖的外部后端永远是透传，不会被这条开关波及。
这条路径**不依赖 `agentTeams` 服务**：没启用团队模式也能用。

优先级分两种情形，**整次请求的语义不会被拼装**：

- `request.agentOptions` 里已经给了 provider/model 或 reasoningEffort：**保留宿主原生的整次请求语义**，
  请求原样透传，插件不改这次委派的模型选择；0.2 fork 另补一帧「本次实际有效选择」
  （显式值 + 父会话继承的结果），避免种子里的 Lead 选择把它压回去
- 没有模型参数：才套用共享路由，并显式清空父会话的 `reasoningEffort` / `maxTokens`，
  这样「模型默认」不会悄悄继承 Lead 的档位或预算
- 只给 `maxTokens` 不算模型选择（它只是单次预算）：仍套用共享路由，并保留调用方给的预算

0.3 起宿主官方 `subagentModelSelection.defaultModel`（以及工具实例的 `agentOptions` 默认值）会先写进
`spec.agentOptions`：这些**宿主已决议的选项**一律原样保留，插件只在整次委派完全没有模型字段时填空。
通用默认值因此优先交给官方配置，插件不再反推来源、也不改写已给出的路由。

0.2 团队 spawn 不受上面的范围开关影响：它们始终共用配置，未指定的参数照样显式清空。0.3 团队模式
复用普通 `subagent` / `subagent_fork`（没有单独的团队工具），所以调用方显式给出的模型（以及官方
默认路由）优先，插件只为没有模型字段的委派套用 teammate 路由。0.3 移除了 `prepareContinuable`，
fork 的 `model/selection` 由 subagent 管理器在继承前缀之后追加，插件不再补帧。
旧配置（文件里没有 `includeSubagents`）读作 `false`，升级本身不扩大路由范围；
只有在设置页打开开关并保存后才生效。已存在的成员不会被热切换。

## 对话框模型预设

宿主原生的模型选择器要逐项选择：先选模型，再选思考强度（`conversation.input.model` 槽位里的两层菜单）。
本插件允许把常用组合存成**命名预设**，然后接管这个槽位：对话框里只列预设，选中即一次性提交
`provider / model / reasoningEffort`。

- 预设只作用于**点击它的当前主对话会话**；不改写 teammate 路由，也不会热切换已存在的队友
- 没有预设时**不接管**：对话框仍显示宿主原生的完整模型选择器；预设读取失败时同样回退（不会留下空菜单）
- 预设之外的模型仍然可用：`/model` 命令走的是宿主自己的 popup，不受本插件影响
- 任务需要（队友模型、输出上限等）仍由设置页的「队友模型路由」负责；预设不包含这些字段
- 实现依赖宿主模型选择插件暴露的 per-session `modelDirectories` 客户端服务（与 `/model` 命令、原生
  选择器共享同一份目录与同一条 `session.selectModel` 提交路径）：拿不到该服务时插件不注册、不接管

## 设置

Web → 设置 → **团队协作**（`settings.section` 槽位）。页面分三张卡片，说明文字（作用范围、字段含义、
配置文件位置）都收在标题旁的「?」里：悬停或键盘聚焦展开、点击固定，再点一次 / 点页面别处 / Esc 收起；
状态、诊断与「选了提供商没选模型」这类即时反馈仍直接显示在页面上。「?」点一下固定、再点一下取消固定；
点页面别处或按 Esc 收起（焦点不在「?」上时 Esc 仍关闭设置面板）。

**协作模式**

- **新对话默认启用团队协作**（`defaultTeamEnabled`，默认关闭）：打开后，之后**新开始**的会话自动
  启用团队协作（共享任务板；复杂任务效果更好，token 开销也相应更高）。开关点击即保存
- 即时开关走 `POST /team-model/api/preference`，**只写偏好**：服务端读当前生效路由后合并，不携带
  页面里的路由快照。因此它既不会把表单里未保存的草稿写盘，也不会回退页面外对该 JSON 的修改，
  更不会被「已保存路由引用的模型已下线」这类无关校验挡住
- 对全新根会话和复用的空白草稿生效（Web「新会话」可能复用尚未开始对话的旧会话）：
  日志已有 `turn/start` 或显式 `team/mode` 时保留原选择；清除（clear）、压缩（compact）不处理，
  用户显式关掉的团队模式不会被重新打开
- 需要当前部署具备团队协作能力（设置 → 插件 → 智能体团队组合包）。没有 `agentTeams` 服务时开关
  **禁用并常显说明**，不会给出「已保存」的假成功；配置文件无效时同样禁用（先修复文件）
- 宿主内置 `agent-team` 若配置了 `defaultEnabled: true`，会话本来就会默认启用，与本开关无关

**队友模型路由**

- Lead（主对话）永远跟随自己的模型选择，本页不改写它；它的说明收在「队友模型路由」标题的「?」里
- 队友 **提供商 / 模型 / 思考强度** 三个下拉，和主对话模型选择器同源（`GET /team-model/api/catalog`，
  即 `llm.listProviders()` → `listModels()` → `resolveModelInfo()` 的 efforts）：
  - 提供商选「跟随主对话（不覆写）」= 不覆写，队友继承 Lead 路由
  - 模型：选定提供商后列出该提供商的全部模型；只有选了提供商没选模型时不能保存
  - 思考强度：「模型默认（不指定）」或该模型声明支持的档位（无 reasoning 元数据的模型只有「不指定」）
  - 已保存的 provider/model 若不在当前目录里，会以「已保存：…（未列出）」兜底显示，不会被静默清空
- **普通子代理也使用此配置** 开关（`includeSubagents`）：默认关闭；打开后普通后台 subagent / fork
  也走这套配置（见「路由范围」）。它属于表单草稿，**与「保存」一起提交**（行内有提示）
- 「保存」只在表单有改动时可用；提交后立即对**之后新建**的队友与 subagent 生效，已存在的成员保持
  创建时的模型。表单有未保存改动时按钮显示「保存并跟随主对话」，表明这次点击会连同表单里的范围偏好
  草稿一起提交（不想提交就先还原改动或直接保存）
- `maxTokens`（输出上限）没有页面控件，只能通过配置文件 / 插件 `Config` 设置
- 「跟随主对话」只在当前不是跟随态、或表单有未保存改动时可用：清空路由，**保留两个偏好**
- 页面底部「配置文件」旁的「?」显示实际写入的文件路径

**模型预设**

- 每一行是一个预设：**名称 + 提供商 + 模型 + 思考强度**（思考强度可留空 = 交给模型默认）；最多 12 条，
  名称不能重复；新增/删除/修改都只在草稿里，点「保存预设」才整体提交
- 提供商/模型/思考强度下拉与「队友模型路由」同源（`GET /team-model/api/catalog`）；已保存但当前目录里
  不存在的值会以「已保存：…（未列出）」兜底显示，不会被静默清空
- 「保存预设」只在有改动、且每行都填好名称/提供商/模型时可用；保存成功后对话框选择器立刻换新，
  不需要刷新页面
- 预设只做形状校验（名称/provider/model 必填、名称唯一、条数封顶），不在保存时校验模型是否在线：
  模型临时下线或提供商目录加载失败不应挡住其他预设的保存，真正不可用的模型在**点击时**由宿主报错
- `GET /presets` 不可用时（旧 Host、客户端先于 Host 热更新）页面其余部分照常可用，只禁用预设卡片并说明
  需要重启 dsh-web

### 加载与保存语义

- **读取未完成就不能写**：页面同时读 `/catalog` 与 `/state`，两者都成功前所有下拉、开关、保存、跟随主对话全部禁用；
  读取失败进入只读错误态并显示原因。晚到的响应（组件已卸载）直接丢弃，不会把旧值写回界面
- **保存提交路由 + 范围偏好**：`POST /config` 体为
  `{ provider, model, reasoningEffort, maxTokens, includeSubagents }`；`defaultTeamEnabled`
  **不由这里提交**（缺省即保留当前值），团队偏好只由 `/preference` 维护，避免保存路由时用页面旧快照
  覆盖别的标签页 / 页面外对该偏好的修改
- **偏好有专用写入路径**：`POST /preference` 只接受 `{ includeSubagents?, defaultTeamEnabled? }`
  （未知字段 `400`），服务端在**请求时**读当前生效配置后合并；配置文件无效时拒绝写入（不覆盖
  待修复内容）；不做模型路由校验。写失败时客户端回读 `/state` 对账：确实没落盘才回滚，落盘了则显示成功
- `/config` 与 `/preference` 的响应都会回传写后重新解析的 `source` / `file` / `diagnostic` /
  `teamAvailable`，页面据此刷新「需要修复」告警与开关可用性，不会停在死胡同里
- `POST /config` 不带偏好字段时**保留当前偏好**，不会被隐式重置；显式传了非布尔值则按请求错误拒绝
  （`400`）；请求体不是 JSON 对象同样 `400`（不会把路由清空）
- 服务端会归一化（`maxTokens` 向下取整、`0` 视为不指定，`provider`/`model` 必须同时给或同时留空），
  并以响应里的 `route` 回填路由基线、以响应顶层的 `includeSubagents` 回填开关
- 任一写入进行期间，按钮、下拉和两个开关都禁用，另有同步写闸挡住连点重复提交；「跟随主对话」
  失败时回滚到点击前的值；即时开关失败先对账再决定回滚，并用错误语气显示原因
- 读取失败时页面顶部用错误块显示原因并提供「重试」；配置文件无效时同样顶部提示诊断与「重试」，
  也可以直接保存一次合法配置覆盖它，或用「保存并跟随主对话」把配置重置为跟随态
- 首次在设置页写入后，`$DSH_HOME/dsh-team-model.json` 即成为生效配置；profile `cordis.patch.yml`
  里的初始路由不再参与回退（这是「文件优先」的既有语义）

### 配置解析（`/state` 的 `source` / `file`）

生效路由与 teammate 创建共用同一份解析，页面显示不会和实际路由分叉：

| `source` | 条件 | 实际行为 |
|---|---|---|
| `store` | 文件存在且有完整路由 | 用文件 |
| `config` | 文件不存在、插件 `Config` 有值 | 用 `Config`（初始默认值） |
| `inherit` | 文件不存在且 `Config` 为空，或文件显式写成 `{}` | 跟随主对话 |
| `invalid` | 文件读不出/不是 JSON 对象/字段非法 | **不覆写路由**（跟随主对话）、两个布尔偏好按关闭处理，并带 `diagnostic`（日志只报告一次） |

`file` 额外用 `absent` / `present` / `invalid` 区分「没有文件」和「文件明确要求跟随」。
范围开关和模型字段**存在同一层**（扁平存储），`/state` 的 `route` 仍是纯路由对象，开关在顶层：

```json
{
  "provider": "magpie",
  "model": "group/ds-flash",
  "reasoningEffort": "high",
  "maxTokens": 0,
  "includeSubagents": true,
  "defaultTeamEnabled": true,
  "presets": [
    { "name": "快速", "provider": "magpie", "model": "group/ds-flash", "reasoningEffort": "low" },
    { "name": "深度", "provider": "magpie", "model": "group/ds-pro", "reasoningEffort": "high" }
  ]
}
```

- `{}`：跟随主对话，两个偏好都关闭
- `{ "includeSubagents": true }`：没有覆写路由，一切照旧原生继承；这只是把「以后启用路由时也覆盖普通子代理」的偏好记住
- `{ "defaultTeamEnabled": true }`：文件整体表示「不覆写路由 + 新会话默认启用团队」；设置页的即时
  开关通过 `/preference` 写入，会在保留当前路由的前提下改这一个字段
- `includeSubagents` / `defaultTeamEnabled` 的 `false` 都可以省略，与旧文件（没有该字段）等价
- `presets` 缺省 = 没有预设（对话框保持宿主原生选择器）；空数组不会被写盘。预设的 `reasoningEffort`
  省略表示「不指定（模型默认）」。该字段非法（不是数组、条目缺名称/提供商/模型、名称重复、超过 12 条）
  时整份文件按 `invalid` 处理：与路由/偏好字段同一口径，失败关闭并给出诊断

## 实现

服务方法用**自有属性 wrapper** 安装（`installMethod`）：Cordis 每次读取服务方法都返回新的代理函数，
函数身份比较不可靠，卸载时必须回到服务实例的属性描述符还原，否则旧拦截会残留到下一个插件实例
（配置重载后 fresh 用旧路由、fork 用新路由这种分流就是这么来的）。

对话框接管：客户端半部用 `priority: -1` 注册宿主的 `conversation.input.model`（single 槽，同 priority
注册会抛错、低 priority 胜出，宿主原生 seat 是默认 0）；只有读到非空预设列表时才注册，读不到就完全不碰。
数据与提交都走宿主模型选择插件的 `modelDirectories`（`directoryFor(sessionId)` 的共享快照 + `select()`），
所以触发按钮显示的就是宿主认定的当前选择，切换失败/持久化语义与原生选择器一致。菜单 portal 到
`document.body` 并用触发按钮的矩形做固定定位（composer 卡片会裁剪溢出）。

注入点零：监听宿主 `agent/created` 的 startup/resume，并在 Web
`sessionController.create` 完成后处理实际返回的会话（存活草稿复用不触发创建事件）。
打开「新对话默认启用团队协作」后，仅对没有 `turn/start`、没有任何显式 `team/mode`、
`session.header.origin !== 'subagent'` 且 `subagents.rootOf(agent) === agent` 的根会话调用
`ctx.agentTeams.setEnabled(agent, true)`。恢复的旧对话、显式关闭、clear/compact 保持原状；
恢复路径无法读取日志时不猜测空白状态。团队选择由宿主写入会话日志，插件不另存状态。
没有 `agentTeams` 服务时静默跳过（设置页会显式禁用开关），写入失败只告警，绝不让
`agent/created` 变成会话创建失败；取消信号已中止时直接跳过。

偏好写入单独走 `POST /preference`：服务端在请求时用 `currentConfig()` 读当前路由后合并，这样
「只改偏好」不会触碰路由，也不需要客户端持有可能过期的快照。

注入点一：包一层 `ctx.subagents.startActivation`，对**团队 spawn**生效；打开范围开关后，对**普通后台委派**也生效：

- 当前 DSH 的启动参数是扁平的 `spec.parent` / `spec.agentOptions`；插件在这一层写入覆盖，宿主才能把它传给子会话创建与 descriptor。旧版 `spec.request.*` 结构不适用。
- 0.2 团队 spawn 的可判别特征：预留 `childId` + `delivery: 'parent'`（`subagent` 工具与 workflow 子代理都不预留 childId），
  再用 `ctx.agentTeams.membership(parent).role === 'lead'` 二次确认
- 0.3 没有单独的团队工具：`ctx.agentTeams.isEnabled(parent) === true` + `delivery: 'parent'` + 本地可继续后端
  （`continuable: true` 或旧版 `prepareContinuable`）即 teammate 创建；此时调用方已经给出的模型选项优先
- 普通委派没有预留 childId，走的是范围开关这条独立判定，不需要 `agentTeams`：
  `delivery: 'parent'` + 后端声明 `agentOptions` 且具备本地可继续能力
- 独立路由里没选的参数会**显式写 `undefined`**：宿主的 `resolveChildAgentOptions` 先继承父会话的
  provider/model/effort/maxTokens，只有显式清空才不会被 Lead 的选择透传下来，
  「模型默认」在 fresh / fork 上才会一致
- 普通委派里调用方已经给了模型参数时，请求原样透传给宿主（不改写），插件只登记 fork 种子的实际选择；
  `workflow` 的 caller 委派与外部后端直接透传
- 注入的 `agentOptions` 会写进子会话的 subagent descriptor：provider/model/effort 冷恢复同样生效；
  `maxTokens` 按宿主协议是**单次 activation 预算**，不写进 descriptor，也不跨冷恢复保留（宿主有意如此）
- 没有覆写配置时，插件是纯透传

注入点二（仅 0.2 宿主）：在路由委派开始前，包一层当前 provider 的 `prepareContinuable(request)`，解决 `context: fork` 的覆盖问题。0.2 宿主直接调用 provider，不经过旧版 `ctx.subagents.prepareContinuable`；wrapper 按 provider 实例安装，新增或替换后端会在下一次委派时自动接入，移除后端或卸载插件会还原。0.3 移除了该方法，由 subagent 管理器在继承前缀之后追加 `model/selection`；插件检测不到 `prepareContinuable` 就不登记种子选择，不把已移除的 API 当成必需依赖。

- `dsh-agent` 的模型选择投影是 `pending ?? lastUsed`（`model/selection` → pending，`request/header` → lastUsed），
  而 fork 子会话**种子里就带着 Lead 的这两类事件**，所以光写 `agentOptions` 永远轮不到 —— fork 会一直跑 Lead 的路由
- 0.2 团队 spawn 在 `startActivation` 里按**预留 childId** 登记注入路由（激活结束即删）；普通 subagent 没有预留 id，
  插件为这次委派生成会话 id 并同样登记，`prepareContinuable` 命中该 id 时在返回的种子**末尾补一帧
  `model/selection`**（seq = 原种子长度，保持从 0 连续），于是 pending = 本次实际选择，子会话第一步就走它
- 命中非空种子时**一律补帧**（不比对种子里已有的选择，也不复制宿主投影）；空种子（没有已完成回合的 fork）
  不补，那种情况本来就会回落到 `agentOptions`
- Lead 自己的 `subagent_fork` / `workflow` 委派在开关关闭时不登记，种子原样透传

## HTTP API

六个路由（`/state`、`/catalog`、`/models`、`/config`、`/preference`、`/presets`）都**复用宿主鉴权** ——
0.3 用 `connection.admit()` 的 Host/Origin 与凭证校验，并要求返回的 Peer 是
`peer.principal.kind === 'owner'`；0.2 回退 `connection.requestRejection`。插件路由不是宿主
`/api` 通道，宿主不会替它们做 owner 授权：

- 未登录 → `401 {"ok":false,"error":"unauthorized"}`
- 来源/Host 不被信任 → `403 {"ok":false,"error":"forbidden"}`
- 已认证但不是 owner（Remote 配对设备、委托访问等）→ `403 {"ok":false,"error":"forbidden"}`
- 没有 `connection` 服务（拿不到鉴权依据）→ `503 connection-unavailable`，失败关闭，绝不放开写入口

因此命令行调试要带上与浏览器一致的凭据（同源 Cookie）；不要指望匿名 `curl` 能改配置。
先用 curl 支持的格式导出一份 cookie jar（例如从浏览器/宿主登录流程取到凭据后写成 Netscape cookie 文件），
把路径设成 `DSH_COOKIE_JAR` 并用 `-b "$DSH_COOKIE_JAR"` 复用：

```bash
# 生效配置：route 是纯路由对象，includeSubagents 在顶层；另有 source/file/diagnostic 与 provider 列表
curl -s -b "$DSH_COOKIE_JAR" localhost:3080/team-model/api/state

curl -s -b "$DSH_COOKIE_JAR" "localhost:3080/team-model/api/models?provider=magpie"

# 只改路由、保留当前范围偏好
curl -s -b "$DSH_COOKIE_JAR" -X POST localhost:3080/team-model/api/config \
  -H 'content-type: application/json' -d '{"provider":"magpie","model":"group/ds-flash"}'

# 连普通 subagent 一起套用
curl -s -b "$DSH_COOKIE_JAR" -X POST localhost:3080/team-model/api/config \
  -H 'content-type: application/json' \
  -d '{"provider":"magpie","model":"group/ds-flash","includeSubagents":true}'

# 只清路由、保留范围开关
curl -s -b "$DSH_COOKIE_JAR" -X POST localhost:3080/team-model/api/config \
  -H 'content-type: application/json' -d '{"provider":"","model":""}'

# 只改偏好（新会话默认团队开），不动路由与范围
curl -s -b "$DSH_COOKIE_JAR" -X POST localhost:3080/team-model/api/preference \
  -H 'content-type: application/json' -d '{"defaultTeamEnabled":true}'

# 读对话框模型预设
curl -s -b "$DSH_COOKIE_JAR" localhost:3080/team-model/api/presets

# 整体替换预设列表（空数组 = 清空预设并恢复原生模型选择器）
curl -s -b "$DSH_COOKIE_JAR" -X POST localhost:3080/team-model/api/presets \
  -H 'content-type: application/json' \
  -d '{"presets":[{"name":"快速","provider":"magpie","model":"group/ds-flash","reasoningEffort":"low"}]}'
```

`/presets` 的 `GET` 与 `POST` 共用同一路径：`GET` 返回文件里的预设（`presets` 为空数组表示没有预设），
`POST` 只替换 `presets` 并保留路由与两个偏好（无需携带配置快照）；配置文件无效时拒绝写入。

`/state` 额外返回 `teamAvailable`（当前部署是否具备团队能力）、`source` / `file` / `diagnostic`
与 `providers`；`/config` 与 `/preference` 都返回归一化后的 `route`、两个偏好与配置文件路径。

端到端：配置后团队 teammate（0.2 `spawn_teammate` 的 fresh / fork；0.3 团队模式下的 `subagent` / `subagent_fork`）
与（开关打开时）普通 `subagent` / `subagent_fork`，
判断实际路由要读**子会话日志里它自己的 `request/header`**：
`~/.dsh/sessions/<workspace>/<childId>/session.v4.jsonl.zstd`，`zstdcat` 后取 `config.provider/model`。
注意 `list_agents` 的 `model` 列读的是 agent 的 `options`（成员 inactive 时还会回落到 Lead 的 model），不能当作实际路由。

## 构建与验证

```bash
bash scripts/check.sh                  # 容器门禁：build:all → tsc --noEmit → npm test
bash scripts/check.sh --write-artifacts  # 全部门禁通过后才把容器内的 lib/ 写回工作区
```

`check.sh` 不污染工作区：仓库以只读方式挂进容器，在 `/work` 的副本里构建和测试；构建产物只在
`--write-artifacts` 且门禁全绿时回写 `lib/`。环境变量：

| 变量 | 用途 |
|---|---|
| `DSH_CHECKOUT` | 含 `tsc`/`tsdown` 的 dsh 源码 checkout（构建与类型检查） |
| `DSH_RUNTIME` | 已安装的 `@deepseek-ai/dsh` 包目录（测试反射真实 bundle 装载逻辑） |
| `DSH_CHECK_IMAGE` | 门禁镜像，默认 `node:24-slim` |
| `TM_PNPM` | `test-package.mjs` 用的 pnpm 可执行文件（默认探测 dsh 同级的全局 pnpm） |
| `TM_SKIP_INSTALL` | 显式跳过 `test-package.mjs` 的一次性 profile 安装（门禁环境不要设） |

以上条件在门禁里都是**必需项**：拿不到运行时、`npm pack` 失败、找不到 pnpm 或安装/`--dump-config`
退出码非 0 一律判失败；只有显式设 `TM_SKIP_INSTALL=1` 才会出现 skipped，并在结论里标出。

`npm test` 串行跑七个脚本：

| 脚本 | 覆盖 |
|---|---|
| `scripts/test.mjs` | 种子注入与团队调用判定的单元行为 |
| `scripts/test-host.mjs` | Host 半的配置解析、HTTP 鉴权（含偏好专用写入与预设读写）、`agent/created` 默认团队钩子、方法安装与还原、卸载 |
| `scripts/test-runtime.mjs` | 真实宿主投影 / child options 合并下的路由结果 |
| `scripts/test-client.mjs` | 设置页读取/重试、脏状态、即时偏好开关（对账与回滚）、无效配置修复、保存/跟随、失败回滚、「?」说明固定与读屏等价说明、模型预设增删改与校验、对话框预设选择器的命中/切换/失败/锁定/回退 |
| `scripts/test-subagents.mjs` | 普通 subagent / fork 的范围开关、显式参数优先、0.2/0.3 团队路径与旧配置兼容 |
| `scripts/test-activation-contract.mjs` | 安装版真实 SubagentRuntime → manager → 官方 spawn/fork → 创建参数、descriptor、模型选择投影和 cold restore；只在 Agent factory/inbox、目录和内存存储边界使用替身，不发 LLM 请求 |
| `scripts/test-package.mjs` | 分发包契约：bundle 声明与补丁、真实安装器识别、真实 profile 装载、locale/图标、`npm pack` 清单 |

子代理宿主契约由 `scripts/test-activation-contract.mjs` 验证。契约测试不调用 LLM。

`test-package.mjs` 不读源码猜契约：它先真实 `npm pack` 到临时目录并解包，对着**实际会被发布的那份产物**调用
运行时自己的 `bundlePatchPaths` / `loadOverlayPatches` / `composeEntries` / `loadProfileDirectory` /
`readPluginMeta` / `evaluatePluginCompatibility`（以及安装器的 `bundleManifest`），再在临时 `DSH_HOME` 里用解包产物
做一次真实 `dsh plugin add`（一次性 profile，不碰在线 profile），按退出码核对 bundle 是否被选中、entry 是否唯一、
`--dump-config` 是否输出该 entry。

## 边界

- 新会话默认团队影响全新根会话及恢复/复用的空白草稿；已有 `turn/start` 或显式 `team/mode`
  时保留原选择（包括关闭），`clear` / `compact` 不处理；
  没有团队能力（无 `agentTeams` 服务）时设置页禁用该开关并常显说明；配置文件无效时同样禁用
- 即时开关只写偏好，不重写路由：偏好接口不做模型路由校验；配置文件无效时拒绝写入而不是覆盖
- 只改**新建**成员/普通 subagent 的创建路由：不会热切换已存在成员的模型；重建才有新模型
- 不改 Lead，也不改 `workflow` 的 PTC 委派、不支持 `agentOptions` 的外部后端
- `includeSubagents` 默认关闭，旧配置文件（没有该字段）读作关闭：升级本身不扩大路由范围
- 普通 subagent 的路由只在打开开关后生效；调用方已指定 provider/model 或 reasoningEffort 时整次请求按宿主
  原生语义走（插件只补 fork 种子），未指定时才用共享路由并清父 effort/maxTokens
- `context: fork` 的支持方式是在种子里补一帧 `model/selection`（不是改 provider 实现）；fork 的**对话**继承不受影响，
  但子会话日志里会多出这一帧插件事件，`session/end-seed` 之前的历史仍是 Lead 的原文
- 未启用团队（没有 `agentTeams`）时团队路由不生效，但开关打开后普通 subagent 路由照旧可用；
  配置为空（`{}`）时插件纯透传，fork 照旧跟随 Lead
- `maxTokens` 是单次 activation 的预算：只约束新建成员/子代理的那一次运行，冷恢复后按模型默认重新计算
- 插件停用/卸载会还原服务方法；卸载后新建成员回到宿主原生继承行为
- 对话框模型预设只影响点击它的当前主对话会话，不改 Lead 之外的任何路由；没有预设时不接管宿主原生选择器，
  预设接口不可用（旧 Host）时同样回退。预设**不做**保存期模型校验：点击时由宿主判定并报错
- 对话框选择器依赖宿主模型选择插件的 `modelDirectories` 客户端服务（非公开插件契约）：宿主升级若改名/移除，
  插件不接管槽位，用户看到的仍是原生选择器（设置页预设卡片仍可编辑，只是不生效）
- 设置页**界面文案目前只有中文**（插件标题/描述提供中英两份 locale，供插件管理页使用）；
  `maxTokens` 没有页面控件，只能通过配置文件 / 插件 `Config` 设置
