/**
 * dsh-team-model —— Agent Teams 的模型路由插件。
 *
 * 两条规则：
 *  1. **Lead 跟随主对话**：Team Lead 就是主对话 agent 本身，路由由当前会话的模型选择
 *     决定（会话请求头 → 子智能体继承）。本插件**从不**改写 Lead 的模型，因此 Lead
 *     永远等于主对话配置。
 *  2. **非 Lead 的 teammate 共用一套配置**：默认继承 Lead（= 主对话）的路由；一旦在
 *     设置页配好 provider/model（可选 reasoningEffort / maxTokens），所有新建 teammate
 *     都改用这套配置，Lead 不受影响。
 *
 * 注入点：
 *  1. 包一层 `ctx.subagents.startActivation`。团队 spawn 的可判别特征是「预留 childId +
 *     delivery:'parent'」（`subagent` 工具与 workflow 子代理都不预留 childId），再用
 *     `ctx.agentTeams.membership(parent).role === 'lead'` 二次确认。注入的 agentOptions
 *     会写进子会话的 subagent descriptor（provider/model/effort），冷恢复同样生效；
 *     `maxTokens` 按宿主协议是单次 activation 预算，不跨冷恢复保留。
 *  2. 包一层当前 provider 的 `prepareContinuable`。`context: fork` 的子会话种子带着
 *     Lead 的 `model/selection` / `request/header`，而模型选择投影是 `pending ?? lastUsed`，
 *     光写 agentOptions 永远轮不到 —— 所以在种子里补一帧 `model/selection`。
 *
 * 另外，设置页可以打开「新对话默认启用团队协作」：插件在 `agent/created` 和 Web
 * `sessionController.create` 完成后，为全新会话或复用的空白草稿写入团队模式。已有
 * 对话、显式团队选择、清除 / 压缩会话保持原状，不会把用户显式关掉的团队模式重新打开。
 *
 * 团队之外的普通子代理（`subagent` / `subagent_fork` 工具）默认**不**受本插件影响；
 * 打开 `includeSubagents`（默认 false）后，它们共用同一套 teammate 路由，但单次调用
 * 显式给出的 provider/model/effort 优先。普通子代理路径按宿主真实合并语义（
 * `requestedAgentOptions` + `resolveChildAgentOptions`）算出 effective 路由：0.2 宿主
 * 没有 `prepareContinuable` 之外的种子接口，fork 的种子选择由插件补帧；0.3 宿主由
 * subagent 管理器在继承前缀之后写入 `model/selection`，不再需要（也无法）补帧。
 * workflow 子代理（`delivery:'caller'`）与外部后端（不支持 agentOptions）不在范围内。
 *
 * 0.3 的团队模式复用普通 `subagent` / `subagent_fork` 工具创建 teammate，没有单独的
 * 团队 spawn 调用。因此 0.3 团队路径只复用宿主已经决议出的 `agentOptions`：只要有
 * 模型字段（调用方显式选择、官方 `subagentModelSelection.defaultModel` 或工具默认值）
 * 就原样保留，插件只为完全没指定的委派填空。0.2 团队路径保持历史行为：团队 spawn
 * 一律套用本插件配置。
 *
 * 服务方法用自有属性 wrapper 安装：Cordis 每次读取服务方法都会返回新的代理函数，
 * 函数身份比较不可靠，清理必须回到服务实例的属性描述符（见 `installMethod`）。
 *
 * 设置页六个 HTTP 路由复用宿主 `connection.requestRejection` 的 Host/Origin 与登录
 * 校验；没有 connection 服务时失败关闭，绝不让插件路由成为绕过鉴权的入口。
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
export declare const name = "dsh-team-model";
/**
 * 核心服务必需。`webServer` 只在 Web 宿主存在，用 `ctx.inject(['webServer'], ...)`
 * 子级延迟挂载——headless 宿主照常注入路由逻辑（只是没有设置页 API）。
 */
export declare const inject: string[];
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    provider: z<string, string, "defined">;
    model: z<string, string, "defined">;
    reasoningEffort: z<string, string, "defined">;
    maxTokens: z<number, number, "defined">;
    includeSubagents: z<boolean, boolean, "defined">;
    defaultTeamEnabled: z<boolean, boolean, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    provider: z<string, string, "defined">;
    model: z<string, string, "defined">;
    reasoningEffort: z<string, string, "defined">;
    maxTokens: z<number, number, "defined">;
    includeSubagents: z<boolean, boolean, "defined">;
    defaultTeamEnabled: z<boolean, boolean, "defined">;
}>>, "plain">;
export interface Config {
    provider: string;
    model: string;
    reasoningEffort: string;
    maxTokens: number;
    /** 是否让普通子代理（`subagent` / `subagent_fork`）共用 teammate 路由；默认关闭。 */
    includeSubagents: boolean;
    /** 是否让新开始的会话默认启用团队协作；默认关闭。 */
    defaultTeamEnabled: boolean;
}
export declare function apply(ctx: Context, config: Config): void;
