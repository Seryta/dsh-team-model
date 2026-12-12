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
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-team-model'

/**
 * 核心服务必需。`webServer` 只在 Web 宿主存在，用 `ctx.inject(['webServer'], ...)`
 * 子级延迟挂载——headless 宿主照常注入路由逻辑（只是没有设置页 API）。
 */
export const inject = ['subagents']

export const Config = z.object({
  provider: z.string().default(''),
  model: z.string().default(''),
  reasoningEffort: z.string().default(''),
  maxTokens: z.number().min(0).default(0),
  includeSubagents: z.boolean().default(false),
  defaultTeamEnabled: z.boolean().default(false),
})

export interface Config {
  provider: string
  model: string
  reasoningEffort: string
  maxTokens: number
  /** 是否让普通子代理（`subagent` / `subagent_fork`）共用 teammate 路由；默认关闭。 */
  includeSubagents: boolean
  /** 是否让新开始的会话默认启用团队协作；默认关闭。 */
  defaultTeamEnabled: boolean
}

/** 一套 teammate 路由。`reasoningEffort` / `maxTokens` 缺省表示交给模型默认。 */
interface ModelRoute {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
}

/**
 * 对话框的一条「模型预设」：命名的 provider/model/(reasoningEffort) 组合。
 * 只作用于点击它的主对话会话，与 teammate 路由互不影响。
 */
interface Preset {
  name: string
  provider: string
  model: string
  reasoningEffort?: string
}

/** 预设条数上限：对话框菜单一眼可扫完，也挡住恶意/误写的超大数组。 */
const PRESET_LIMIT = 12

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
/** 设置页写入的活配置；**插件 Config 只作为初始默认值**。 */
const STORE_FILE = join(DSH_HOME, 'dsh-team-model.json')
const BASE = '/team-model/api'
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 校验并归一化一套路由；provider/model 同时留空 = 跟随主对话（返回 null）。
 * @param raw - 配置对象（文件或请求体）。
 * @returns 归一化路由，或 null 表示不覆写。
 */
function normalizeRoute(raw: unknown): ModelRoute | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const provider = text(record.provider)
  const model = text(record.model)
  if (provider === '' && model === '') return null
  if (provider === '' || model === '') throw new Error('provider 与 model 必须同时填写，或同时留空（跟随主对话）')
  const reasoningEffort = text(record.reasoningEffort)
  const rawMaxTokens = record.maxTokens === undefined || record.maxTokens === null ? 0 : Number(record.maxTokens)
  if (!Number.isFinite(rawMaxTokens) || rawMaxTokens < 0) throw new Error('maxTokens 必须是非负整数')
  const maxTokens = Math.floor(rawMaxTokens)
  return {
    provider,
    model,
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
    ...(maxTokens > 0 ? { maxTokens } : {}),
  }
}

/**
 * 校验并归一化预设列表；缺省（undefined）表示「没有预设」，与空数组等价。
 *
 * 预设只影响点击它的那次主对话模型切换，不参与 teammate 创建，因此这里只做
 * 形状校验（名称 / provider / model 必填、名称唯一、条数封顶）：
 * 预设引用的模型是否仍在线由点击时的宿主 `selectModel` 判定——模型临时下线或
 * 提供商目录加载失败时，保存其余预设不应该被一起挡住。
 * @param raw - 配置文件或请求体里的 presets 字段。
 * @returns 归一化后的预设数组。
 */
function normalizePresets(raw: unknown): Preset[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new Error('presets 必须是数组')
  if (raw.length > PRESET_LIMIT) throw new Error(`presets 最多 ${PRESET_LIMIT} 条`)
  const names = new Set<string>()
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`presets[${index}] 必须是 JSON 对象`)
    }
    const record = entry as Record<string, unknown>
    const name = text(record.name)
    const provider = text(record.provider)
    const model = text(record.model)
    if (name === '') throw new Error(`presets[${index}].name 不能为空`)
    if (name.length > 40) throw new Error(`presets[${index}].name 最多 40 个字符`)
    if (provider === '' || model === '') throw new Error(`presets[${index}] 必须同时给 provider 与 model`)
    if (names.has(name)) throw new Error(`预设名称重复：${name}`)
    names.add(name)
    const reasoningEffort = text(record.reasoningEffort)
    return {
      name,
      provider,
      model,
      ...(reasoningEffort === '' ? {} : { reasoningEffort }),
    }
  })
}

/**
 * 写入活配置（扁平 JSON）：路由字段 + 可选的 `includeSubagents` / `defaultTeamEnabled` /
 * `presets`。范围偏好为 false、预设为空时省略键，保持旧文件兼容。
 * @param route - 生效路由，null 表示跟随主对话。
 * @param includeSubagents - 是否让普通子代理共用该路由。
 * @param defaultTeamEnabled - 是否让新开始的会话默认启用团队协作。
 * @param presets - 对话框模型预设；空数组表示不写该键。
 */
function writeStore(route: ModelRoute | null, includeSubagents: boolean, defaultTeamEnabled: boolean, presets: Preset[] = []): void {
  mkdirSync(dirname(STORE_FILE), { recursive: true })
  const document = {
    ...(route ?? {}),
    ...(includeSubagents ? { includeSubagents: true } : {}),
    ...(defaultTeamEnabled ? { defaultTeamEnabled: true } : {}),
    ...(presets.length === 0 ? {} : { presets }),
  }
  const temp = STORE_FILE + '.tmp'
  writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', 'utf8')
  renameSync(temp, STORE_FILE)
}

/** 配置文件状态：不存在 / 存在且可解析 / 存在但不可用。 */
type StoreFile = 'absent' | 'invalid' | 'present'

/**
 * 一次读取的结果；`route === null` 表示文件显式要求跟随主对话。
 * 两个布尔偏好只在 `present` 时来自文件（旧文件没有键 = false）；
 * `presets` 同样只在 `present` 时来自文件（旧文件没有键 = 没有预设）。
 */
type StoreState =
  | { file: 'absent' }
  | { file: 'invalid'; diagnostic: string }
  | { file: 'present'; route: ModelRoute | null; includeSubagents: boolean; defaultTeamEnabled: boolean; presets: Preset[] }

/**
 * 生效配置。`/state` 与 teammate/普通子代理创建共用这一份解析，避免页面显示与实际
 * 路由分叉。
 *  - `store`：文件里有完整路由
 *  - `config`：文件不存在，用插件 Config 作为初始默认值
 *  - `inherit`：文件不存在且 Config 为空，或文件显式写成 `{}`
 *  - `invalid`：文件存在但不是 JSON 对象、JSON 解析失败或字段非法；此时不覆写路由并给诊断
 *
 * `includeSubagents` / `defaultTeamEnabled` 是独立的偏好：文件不存在时取插件 Config，
 * 旧文件缺键取 false，无效文件取 false；它们不随 `route === null` 消失。
 * `presets` 只来自文件（不设插件 Config 默认值）：无效文件读作空列表。
 */
interface ResolvedConfig {
  route: ModelRoute | null
  includeSubagents: boolean
  defaultTeamEnabled: boolean
  presets: Preset[]
  source: 'store' | 'config' | 'inherit' | 'invalid'
  file: StoreFile
  diagnostic?: string
}

function readStoreState(): StoreState {
  let raw: string
  try {
    raw = readFileSync(STORE_FILE, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { file: 'absent' }
    return { file: 'invalid', diagnostic: `无法读取配置文件 ${STORE_FILE}：${String((error as Error)?.message ?? error)}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { file: 'invalid', diagnostic: `配置文件不是合法 JSON（${STORE_FILE}）：${String((error as Error)?.message ?? error)}` }
  }
  // `{}` 是合法的「跟随主对话」，但 null / 数组 / 标量不是配置文档：判为 invalid 而不是静默 inherit。
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { file: 'invalid', diagnostic: `配置文件必须是 JSON 对象（{} 表示跟随主对话）：${STORE_FILE}` }
  }
  const record = parsed as Record<string, unknown>
  for (const key of ['includeSubagents', 'defaultTeamEnabled'] as const) {
    if (record[key] !== undefined && typeof record[key] !== 'boolean') {
      return { file: 'invalid', diagnostic: `配置文件字段 ${key} 必须是布尔值（${STORE_FILE}）` }
    }
  }
  try {
    return {
      file: 'present',
      route: normalizeRoute(record),
      includeSubagents: record.includeSubagents === true,
      defaultTeamEnabled: record.defaultTeamEnabled === true,
      presets: normalizePresets(record.presets),
    }
  } catch (error) {
    return { file: 'invalid', diagnostic: `配置文件内容无效（${STORE_FILE}）：${String((error as Error)?.message ?? error)}` }
  }
}

/**
 * 解析生效配置：文件优先，文件不存在时用插件 Config；`{}` = 跟随主对话；
 * 无效文件失败关闭（不覆写路由、偏好关闭）并带明确诊断。
 * @param fallback - 插件 Config 归一化后的路由，null 表示没有默认路由。
 * @param fallbackIncludeSubagents - 插件 Config 的范围偏好（只在文件不存在时生效）。
 * @param fallbackDefaultTeamEnabled - 插件 Config 的新会话团队偏好（只在文件不存在时生效）。
 * @param state - 本次读取到的文件状态。
 * @returns 生效路由、两个偏好、来源与文件状态。
 */
function resolveConfig(
  fallback: ModelRoute | null,
  fallbackIncludeSubagents: boolean,
  fallbackDefaultTeamEnabled: boolean,
  state: StoreState,
): ResolvedConfig {
  if (state.file === 'absent') {
    return {
      route: fallback,
      includeSubagents: fallbackIncludeSubagents,
      defaultTeamEnabled: fallbackDefaultTeamEnabled,
      presets: [],
      source: fallback === null ? 'inherit' : 'config',
      file: 'absent',
    }
  }
  if (state.file === 'invalid') {
    return {
      route: null,
      includeSubagents: false,
      defaultTeamEnabled: false,
      presets: [],
      source: 'invalid',
      file: 'invalid',
      diagnostic: state.diagnostic,
    }
  }
  return {
    route: state.route,
    includeSubagents: state.includeSubagents,
    defaultTeamEnabled: state.defaultTeamEnabled,
    presets: state.presets,
    source: state.route === null ? 'inherit' : 'store',
    file: 'present',
  }
}

/**
 * 团队 spawn 判定，区分两代宿主的调用形态：
 *  - `legacy`：0.2 团队工具预留 childId，且父 agent 在团队里的角色是 lead；
 *  - `modern`：0.3 团队模式复用普通 `subagent`/`subagent_fork`（无预留 childId），
 *    父 agent 的团队模式开启，后端是支持 agentOptions 的可继续本地后端。
 * 两代团队语义不同：0.2 一律套用 teammate 路由；0.3 尊重调用方的显式模型选择。
 * @param ctx - 插件上下文。
 * @param spec - 待启动的激活规格。
 * @returns 团队调用形态，或 undefined 表示不是团队 spawn。
 */
type TeamSpawnKind = 'legacy' | 'modern'

function teamSpawnKind(ctx: Context, spec: any): TeamSpawnKind | undefined {
  if (spec === null || typeof spec !== 'object') return undefined
  if (spec.delivery !== 'parent') return undefined
  const parent = spec.parent
  if (parent === undefined) return undefined
  const teams: any = (ctx as any).get('agentTeams')
  if (teams === undefined) return undefined
  try {
    if (typeof teams.membership === 'function') {
      return spec.childId !== undefined && teams.membership(parent)?.role === 'lead' ? 'legacy' : undefined
    }
    if (typeof teams.isEnabled === 'function') {
      if (teams.isEnabled(parent) !== true) return undefined
      const subagents: any = (ctx as any).get('subagents')
      if (typeof subagents?.getProvider === 'function') {
        const provider = subagents.getProvider(spec.provider)
        const supported = provider?.capabilities?.agentOptions === true
          && (provider?.continuable === true || typeof provider?.prepareContinuable === 'function')
        return supported ? 'modern' : undefined
      }
      return spec.provider === 'spawn' || spec.provider === 'fork' ? 'modern' : undefined
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 在 fork 种子末尾补一帧 `model/selection`。
 *
 * fork 子会话的模型选择投影是 `pending ?? lastUsed`（`@deepseek-ai/dsh-agent` 的
 * modelSelection 投影），而种子里带着 Lead 的 `model/selection`（→ pending）和
 * `request/header`（→ lastUsed）事件；只写 `agentOptions` 永远轮不到它。补在种子末尾
 * 即成为 pending，子会话第一步就按配置路由走。
 *
 * @param seed - fork provider 返回的事件前缀（seq 从 0 连续）。
 * @param route - 要注入的 teammate 路由。
 * @returns 追加了一帧选择事件的新种子。
 */
function seedWithSelection(seed: readonly any[], route: ModelRoute): any[] {
  const tail = seed[seed.length - 1]
  const seq = Number.isSafeInteger(tail?.seq) ? tail.seq + 1 : seed.length
  return [
    ...seed,
    {
      type: 'model/selection',
      seq,
      time: Date.now(),
      data: {
        provider: route.provider,
        model: route.model,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      },
    },
  ]
}

/**
 * 宿主侧「父 agent 交给子 agent 的选项」：最新 request header 拥有 provider/model/effort，
 * 创建选项保留 maxTokens（与 `parentAgentOptionsForDelegation` 同语义）。
 * @param parent - 发起委派的父 agent。
 * @returns 父会话的生效选项子集。
 */
function parentOptionsOf(parent: any): Record<string, any> | undefined {
  const options: any = parent?.options
  if (options === null || typeof options !== 'object') return undefined
  const base: any = {
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
  }
  const header = parent?.session?.requestHeader?.()?.config
  if (header === undefined) return base
  const { provider: _provider, model: _model, reasoningEffort: _effort, ...created } = base
  return {
    ...created,
    ...(header.provider === undefined ? {} : { provider: header.provider }),
    ...(header.model === undefined ? {} : { model: header.model }),
    ...(header.reasoningEffort === undefined ? {} : { reasoningEffort: header.reasoningEffort }),
  }
}

/**
 * 调用方是否显式选择了**模型**（provider / model / reasoningEffort 任一出现）。
 * `maxTokens` 只是单次预算，不构成模型选择：仅给 maxTokens 的调用仍套用共享路由。
 * @param explicit - 工具解析出的 `spec.agentOptions`。
 * @returns 是否含至少一个已定义的模型字段。
 */
function hasExplicitModelSelection(explicit: any): boolean {
  if (explicit === null || typeof explicit !== 'object') return false
  return explicit.provider !== undefined
    || explicit.model !== undefined
    || explicit.reasoningEffort !== undefined
}

/**
 * 把路由写成请求选项：provider/model/effort 取路由，未指定 effort/maxTokens 时显式写
 * undefined 压过宿主父参数继承（与 teammate 一致）。调用方只给了预算时保留其
 * maxTokens，其它 agentOptions 字段原样保留。
 * @param route - 生效的 teammate 路由。
 * @param explicit - 调用方原始 `spec.agentOptions`（可为 undefined）。
 * @returns 要注入 `spec.agentOptions` 的对象。
 */
function routeOptions(route: ModelRoute, explicit?: any): Record<string, unknown> {
  const extra: Record<string, any> = explicit !== null && typeof explicit === 'object' ? { ...explicit } : {}
  const { provider: _provider, model: _model, reasoningEffort: _effort, maxTokens: explicitMaxTokens, ...rest } = extra
  return {
    ...rest,
    provider: route.provider,
    model: route.model,
    reasoningEffort: route.reasoningEffort,
    maxTokens: explicitMaxTokens ?? route.maxTokens,
  }
}

/**
 * 宿主 `resolveChildAgentOptions` 的同语义合并：父选项打底、请求覆盖；路由变化且请求没
 * effort 时删除 effort。只用于给 fork 种子算 effective 选择，不回写请求。
 * @param parent - 父会话选项（可为 undefined）。
 * @param requested - 请求覆盖项。
 * @returns 子会话最终选项。
 */
function effectiveOptions(parent: any, requested: any): Record<string, any> {
  const resolved: any = {
    ...(parent?.provider === undefined ? {} : { provider: parent.provider }),
    ...(parent?.model === undefined ? {} : { model: parent.model }),
    ...(parent?.reasoningEffort === undefined ? {} : { reasoningEffort: parent.reasoningEffort }),
    ...(parent?.maxTokens === undefined ? {} : { maxTokens: parent.maxTokens }),
    ...requested,
  }
  const routeChanged = resolved.provider !== parent?.provider || resolved.model !== parent?.model
  if (routeChanged && requested?.reasoningEffort === undefined) delete resolved.reasoningEffort
  return resolved
}

/**
 * 显式调用在宿主语义下的有效选择（provider/model/effort），用于 fork 种子。
 * provider/model 不完整时返回 null（没有可写的选择）。
 * @param parent - 父会话选项。
 * @param explicit - 会话请求选项。
 * @returns 种子选择，或 null。
 */
function explicitSelection(parent: any, explicit: any): ModelRoute | null {
  const effective = effectiveOptions(parent, explicit)
  if (typeof effective.provider !== 'string' || effective.provider === '') return null
  if (typeof effective.model !== 'string' || effective.model === '') return null
  return {
    provider: effective.provider,
    model: effective.model,
    ...(effective.reasoningEffort === undefined ? {} : { reasoningEffort: String(effective.reasoningEffort) }),
  }
}

/**
 * 普通子代理判定：严格限定内置本机后端 `spawn` / `fork`，要求 `delivery:'parent'`
 * 且调用方没有预留 childId，并核对后端能力（agentOptions + prepareContinuable）。
 * workflow 用 `delivery:'caller'`，外部后端 `capabilities.agentOptions === false`，
 * 团队 spawn 已经预留 childId —— 三者都不在这里。
 * @param subagents - 原始子代理服务实例。
 * @param spec - 待启动的激活规格。
 * @returns 是否属于本插件接管的普通子代理。
 */
function isPlainSubagent(subagents: any, spec: any): boolean {
  if (spec?.childId !== undefined || spec?.delivery !== 'parent') return false
  if (spec.provider !== 'spawn' && spec.provider !== 'fork') return false
  if (typeof subagents?.getProvider !== 'function') return false
  let provider: any
  try {
    provider = subagents.getProvider(spec.provider)
  } catch {
    return false
  }
  if (provider === undefined || provider === null) return false
  if (provider.capabilities?.agentOptions !== true) return false
  return provider.continuable === true || typeof provider.prepareContinuable === 'function'
}
/**
 * Cordis 服务读取返回可追踪代理；`Symbol.for('cordis.original')` 指向被代理的原始
 * 服务实例，写到原始实例上的自有属性对宿主调用链同样可见。
 * @param value - `ctx.<service>` 读到的值。
 * @returns 可安全安装自有属性的原始实例。
 */
function serviceTarget(value: any): any {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined
  const raw = value[Symbol.for('cordis.original')]
  return raw === undefined || raw === null ? value : raw
}

/**
 * 在服务实例上安装一层方法 wrapper，返回幂等清理函数。
 *
 * Cordis 每次读取服务方法都会返回新的代理函数，`当前值 === patched` 永远为假，
 * 因此这里直接操作服务实例的自有属性描述符：清理时只在「当前自有属性仍是本 wrapper」
 * 时还原到安装前的描述符；若别的插件在本 wrapper 之后又叠加了一层，就保留对方的
 * wrapper，并让本 wrapper 退化为纯透传，避免卸载后继续改写路由。
 *
 * @param target - 原始服务实例。
 * @param method - 方法名。
 * @param create - 用被包裹的方法构造 wrapper，并返回 detach 用于失效化。
 * @returns 清理函数；目标方法不存在时返回 undefined。
 */
function installMethod(target: any, method: string, create: (previous: any) => { value: any; detach: () => void }): (() => void) | undefined {
  if (target === null || target === undefined || typeof target[method] !== 'function') return undefined
  const previous = target[method]
  const previousOwn = Object.getOwnPropertyDescriptor(target, method)
  const { value, detach } = create(previous)
  Object.defineProperty(target, method, { configurable: true, writable: true, enumerable: previousOwn?.enumerable ?? false, value })
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    detach()
    const current = Object.getOwnPropertyDescriptor(target, method)
    // 别人在我们之后叠加了 wrapper：保留对方的，本 wrapper 已退化为透传。
    if (current?.value !== value) return
    if (previousOwn === undefined) delete target[method]
    else Object.defineProperty(target, method, previousOwn)
  }
}

export function apply(ctx: Context, config: Config): void {
  const fallback: ModelRoute | null = (() => {
    try {
      return normalizeRoute(config)
    } catch {
      return null
    }
  })()
  const fallbackIncludeSubagents = config?.includeSubagents === true
  const fallbackDefaultTeamEnabled = config?.defaultTeamEnabled === true

  // 每次 spawn 读一次文件（同步读，配置只有几百字节），这样直接改 JSON 立刻生效。
  let lastDiagnostic: string | undefined
  /**
   * 生效配置：`/state`、teammate 与普通子代理创建共用同一份解析。
   * 无效文件只在诊断变化时告警一次，避免每次 spawn 刷日志。
   */
  function currentConfig(): ResolvedConfig {
    const resolved = resolveConfig(fallback, fallbackIncludeSubagents, fallbackDefaultTeamEnabled, readStoreState())
    if (resolved.diagnostic === undefined) lastDiagnostic = undefined
    else if (resolved.diagnostic !== lastDiagnostic) {
      lastDiagnostic = resolved.diagnostic
      ctx.logger?.warn?.(`[dsh-team-model] ${resolved.diagnostic}；本次不覆写路由（跟随主对话）`)
    }
    return resolved
  }

  /**
   * 新会话默认启用团队协作。
   *
   * 同时覆盖全新会话与恢复的空白草稿；Web 的「新会话」可能复用旧草稿。
   * 日志里已有 turn/start 或 team/mode 时保留原选择（含显式关闭）。
   * clear / compact 不处理；子代理由 Lead 的团队模式覆盖，不单独改写。
   *
   * 团队选择由宿主 `agentTeams` 服务写入会话日志，插件不另存状态；没有该服务
   * （未启用团队能力）时静默跳过。失败只告警，绝不让 `agent/created` 变成会话创建失败。
   */
  const enableTeamOnNewSession = async ({ agent, source, signal }: any): Promise<void> => {
    if ((source !== 'startup' && source !== 'resume') || signal?.aborted === true) return
    try {
      if (agent?.session?.header?.origin === 'subagent') return
      if (!currentConfig().defaultTeamEnabled) return
      const events = agent?.session?.snapshotEvents?.()
      // 恢复路径必须能核实空白状态；任何显式选择（包括 false）都优先于默认值。
      if (events === undefined && source !== 'startup') return
      if (events?.some((event: any) => event.type === 'turn/start' || event.type === 'team/mode')) return
      const subagentsService: any = (ctx as any).get('subagents')
      if (subagentsService !== undefined && typeof subagentsService.rootOf === 'function' && subagentsService.rootOf(agent) !== agent) return
      const teams: any = (ctx as any).get('agentTeams')
      if (teams === undefined || typeof teams.setEnabled !== 'function') return
      if (typeof teams.isEnabled === 'function' && teams.isEnabled(agent) === true) return
      await teams.setEnabled(agent, true, signal)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-team-model] 新会话默认启用团队协作未确认（若会话日志已写入，团队模式仍会生效）：${String(error)}`)
    }
  }
  // 极简宿主 mock（没有事件总线）下保持可用；真实 Cordis Context 一定有 on。
  if (typeof (ctx as any).on === 'function') (ctx as any).on('agent/created', enableTeamOnNewSession)

  // Web 复用存活的空白会话时不会再次派发 agent/created。等创建/复用完成后，
  // 对实际返回的会话应用同一规则；headless 宿主不依赖这两个 Web 服务。
  ctx.inject(['sessionController', 'agents'], (sub: any) => {
    const dispose = installMethod(serviceTarget(sub.sessionController), 'create', (original) => {
      let active = true
      return {
        value: async function (this: unknown, ...args: any[]) {
          const created = await original.apply(this, args)
          if (active) {
            const agent = sub.agents.get(created.sessionId)
            if (agent !== undefined) await enableTeamOnNewSession({ agent, source: 'resume' })
          }
          return created
        },
        detach: () => { active = false },
      }
    })
    if (dispose !== undefined) sub.effect(() => dispose)
  })

  /**
   * 正在创建中的 childId → fork 种子要写的选择。
   * startActivation 登记，provider.prepareContinuable 按 sessionId 消费，激活结束即删。
   * 团队写配置路由；普通子代理显式调用时写按宿主语义算出的有效选择。
   */
  const pendingSelections = new Map<string, ModelRoute>()
  const providerPreparations = new Map<any, () => void>()
  const subagents: any = serviceTarget((ctx as any).subagents)

  /** 当前宿主直接调用 provider；在本次启动绑定 prepare 方法之前安装 wrapper。 */
  function prepareProviderSelection(providerName: string): void {
    const provider = serviceTarget(subagents.getProvider(providerName))
    if (provider === undefined || providerPreparations.has(provider)) return
    const dispose = installMethod(provider, 'prepareContinuable', (originalPrepare) => {
      let active = true
      return {
        value: async function (this: unknown, request: any) {
          const prepared: any = await originalPrepare.call(this, request)
          if (!active) return prepared
          const selection = pendingSelections.get(String(request?.sessionId ?? ''))
          if (selection === undefined || prepared === null || typeof prepared !== 'object') return prepared
          const seed = prepared.seed
          // fresh / 尚无已完成回合的 fork 直接使用 agentOptions，不凭空造种子。
          if (!Array.isArray(seed) || seed.length === 0) return prepared
          return { ...prepared, seed: seedWithSelection(seed, selection) }
        },
        detach: () => { active = false },
      }
    })
    if (dispose !== undefined) providerPreparations.set(provider, dispose)
  }

  if (typeof (ctx as any).on === 'function') {
    (ctx as any).on('subagent/provider-removed', (name: string) => {
      for (const [provider, dispose] of providerPreparations) {
        if (provider.name !== name) continue
        dispose()
        providerPreparations.delete(provider)
      }
    })
  }
  ctx.effect(() => () => {
    pendingSelections.clear()
    for (const dispose of providerPreparations.values()) dispose()
    providerPreparations.clear()
  })

  // ── 拦截子代理创建，写入宿主实际读取的顶层 agentOptions ──────────────
  const disposeStart = installMethod(subagents, 'startActivation', (original) => {
    let active = true
    const patched = function (this: unknown, spec: any) {
      if (!active) return original.call(this, spec)

      // 原方法调用放在 try 之外，避免同步抛错触发二次启动。
      let plan: { spec: any; childId?: string; selection?: ModelRoute } | undefined
      try {
        const resolved = currentConfig()
        const provider = typeof subagents?.getProvider === 'function' ? subagents.getProvider(spec?.provider) : undefined
        const needsSeedPatch = typeof provider?.prepareContinuable === 'function'
        const teamKind = teamSpawnKind(ctx, spec)
        if (teamKind !== undefined) {
          if (resolved.route !== null) {
            // 0.3 团队复用普通委派：宿主已经决议出模型选项（调用方显式选择、官方
            // defaultModel 或工具默认值）就原样保留，插件只为完全没指定的委派填空。
            // 0.2 团队 spawn 保持一律覆盖。
            const explicit = spec.agentOptions
            if (teamKind === 'modern' && hasExplicitModelSelection(explicit)) {
              if (needsSeedPatch) {
                const childId = randomUUID()
                const selection = explicitSelection(parentOptionsOf(spec.parent), explicit)
                if (selection !== null) plan = { spec: { ...spec, childId }, childId, selection }
              }
            } else {
              const nextSpec = { ...spec, agentOptions: { ...spec.agentOptions, ...routeOptions(resolved.route) } }
              plan = needsSeedPatch
                ? { spec: nextSpec, childId: String(spec.childId ?? randomUUID()), selection: resolved.route }
                : { spec: nextSpec }
            }
          }
        } else if (resolved.includeSubagents && resolved.route !== null && isPlainSubagent(subagents, spec)) {
          const explicit = spec.agentOptions
          if (hasExplicitModelSelection(explicit)) {
            if (needsSeedPatch) {
              const childId = randomUUID()
              const selection = explicitSelection(parentOptionsOf(spec.parent), explicit)
              if (selection !== null) plan = { spec: { ...spec, childId }, childId, selection }
            }
          } else if (needsSeedPatch) {
            const childId = randomUUID()
            plan = { spec: { ...spec, childId, agentOptions: routeOptions(resolved.route, explicit) }, childId, selection: resolved.route }
          } else {
            plan = { spec: { ...spec, agentOptions: routeOptions(resolved.route, explicit) } }
          }
        }
        if (plan?.selection !== undefined) prepareProviderSelection(spec.provider)
      } catch (error) {
        ctx.logger?.warn?.(`[dsh-team-model] 路由注入失败，按主对话继承：${String(error)}`)
        plan = undefined
      }
      if (plan === undefined) return original.call(this, spec)
      if (plan.childId === undefined || plan.selection === undefined) return original.call(this, plan.spec)
      return runWithSelection(original, this, plan.spec, plan.childId, plan.selection, pendingSelections)
    }
    return { value: patched, detach: () => { active = false } }
  })
  if (disposeStart !== undefined) ctx.effect(() => disposeStart)
  else ctx.logger?.warn?.('[dsh-team-model] 未找到 ctx.subagents.startActivation，插件未生效')

  /**
   * 登记一次激活的种子选择，并在激活结束后清理（成功、失败、同步抛错都清理）。
   * 原方法调用发生在本函数内、调用方的 try 之外，同步抛错只会传播一次。
   * @param original - 被包裹的 startActivation。
   * @param receiver - 原始调用接收者。
   * @param spec - 交给宿主的激活规格。
   * @param childId - 本次激活的会话 id（团队由调用方预留，普通子代理由插件生成）。
   * @param selection - fork 种子要写的选择。
   * @param pending - 待消费的选择表。
   * @returns 宿主返回的激活结果。
   */
  function runWithSelection(
    original: any,
    receiver: unknown,
    spec: any,
    childId: string,
    selection: ModelRoute,
    pending: Map<string, ModelRoute>,
  ): any {
    pending.set(childId, selection)
    let started: any
    try {
      started = original.call(receiver, spec)
    } catch (error) {
      pending.delete(childId)
      throw error
    }
    const cleanup = (): void => {
      pending.delete(childId)
    }
    if (started !== null && typeof started?.then === 'function') {
      return started.then(
        (value: any) => {
          cleanup()
          return value
        },
        (error: any) => {
          cleanup()
          throw error
        },
      )
    }
    cleanup()
    return started
  }

  // ── Web 设置页 API（子级延迟注入：headless 宿主没有 webServer 也照常工作）─────
  function send(res: any, status: number, body: unknown): void {
    res.writeHead(status, JSON_HEADERS)
    res.end(JSON.stringify(body))
  }

  /**
   * 只接受 Host owner principal。
   *
   * 0.3 的 `PeerScope.principal.kind` 区分 owner 与其它已认证主体（Remote 配对设备、
   * 委托访问等）。本插件的设置页能改写 teammate 路由与对话框预设，属于 owner 级操作：
   * 「已通过登录校验」不等于「可以改 Owner 配置」。宿主自己的 `/api` 投放同样只接受
   * owner Peer（`dsh-api-gateway` / `dsh-client-connection` 的网关检查）。
   * @param peer - 宿主已准入的 Peer，或 undefined。
   * @returns 是否是 owner。
   */
  function isOwnerPeer(peer: any): boolean {
    return peer !== null && typeof peer === 'object' && peer.principal?.kind === 'owner'
  }

  /**
   * 复用宿主的 Host/Origin 与登录校验，并补一道 owner 判定；没有 connection 服务时失败关闭。
   * 设置页路由不是宿主 `/api` 通道，宿主不会替它们做 owner 授权，必须在这里显式执行。
   * `peer` 由宿主 webserver 准入后传入；未传时回退到 `connection.admit()`（0.3）或
   * `connection.requestRejection()`（0.2 兼容）。
   * @returns true 表示已写出拒绝响应，调用方应立即返回。
   */
  function rejectUnauthenticated(req: any, res: any, peer?: unknown): boolean {
    if (peer !== undefined) {
      if (isOwnerPeer(peer)) return false
      send(res, 403, { ok: false, error: 'forbidden' })
      return true
    }
    const connection: any = (ctx as any).get('connection')
    if (connection === undefined) {
      send(res, 503, { ok: false, error: 'connection-unavailable' })
      return true
    }
    let rejection: unknown
    let admittedPeer: unknown
    let usedAdmit = false
    try {
      if (typeof connection.admit === 'function') {
        usedAdmit = true
        const admitted = connection.admit({
          headers: req?.headers ?? {},
          method: req?.method,
          url: req?.url,
          socket: req?.socket,
        })
        if (admitted !== null && typeof admitted === 'object' && 'rejection' in admitted) rejection = admitted.rejection
        else admittedPeer = (admitted as any)?.peer
      } else if (typeof connection.requestRejection === 'function') {
        rejection = connection.requestRejection({ headers: req?.headers ?? {} })
      } else {
        send(res, 503, { ok: false, error: 'connection-unavailable' })
        return true
      }
    } catch (error) {
      send(res, 503, { ok: false, error: `connection-unavailable: ${String((error as Error)?.message ?? error)}` })
      return true
    }
    if (rejection === undefined) {
      // `admit()` 返回 Peer 时同样要求 owner；0.2 的 requestRejection 没有 Peer 可查。
      if (usedAdmit && !isOwnerPeer(admittedPeer)) {
        send(res, 403, { ok: false, error: 'forbidden' })
        return true
      }
      return false
    }
    const status = rejection === 403 ? 403 : rejection === 503 ? 503 : 401
    const code = status === 403 ? 'forbidden' : status === 503 ? 'connection-unavailable' : 'unauthorized'
    send(res, status, { ok: false, error: code })
    return true
  }

  async function readBody(req: any): Promise<any> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw === '' ? {} : JSON.parse(raw)
  }

  /** 写响应携带的配置元信息：让客户端在一次往返里刷新 source/诊断/能力，而不是猜。 */
  function configMeta(): Record<string, unknown> {
    const resolved = currentConfig()
    return {
      source: resolved.source,
      file: resolved.file,
      teamAvailable: hasTeamService(),
      ...(resolved.diagnostic === undefined ? {} : { diagnostic: resolved.diagnostic }),
    }
  }

  /** 当前部署是否提供团队能力（`agentTeams.setEnabled`）。 */
  function hasTeamService(): boolean {
    const teams: any = (ctx as any).get('agentTeams')
    return teams !== undefined && typeof teams.setEnabled === 'function'
  }

  function providers(): Array<{ id: string; name: string }> {
    const llm: any = (ctx as any).get('llm')
    if (llm === undefined || typeof llm.listProviders !== 'function') return []
    try {
      return llm.listProviders().map((candidate: any) => ({
        id: String(candidate?.id ?? candidate?.provider ?? ''),
        name: String(candidate?.displayName ?? candidate?.name ?? candidate?.id ?? candidate?.provider ?? ''),
      })).filter((entry: any) => entry.id !== '')
    } catch {
      return []
    }
  }

  /**
   * 与浏览器模型选择器同源的模型目录：provider → models → reasoning efforts。
   * 语义照 `@deepseek-ai/dsh-api-session-controller` 的 buildModelCatalog（provider 失败隔离、
   * 空 model 列表丢弃），只是不涉及默认选中项。
   */
  async function buildCatalog(llm: any): Promise<any[]> {
    if (llm === undefined || typeof llm.listProviders !== 'function') return []
    const groups: any[] = []
    for (const provider of llm.listProviders() as any[]) {
      const id = String(provider?.id ?? '')
      if (id === '') continue
      let models: any[]
      try {
        models = await llm.listModels(id)
      } catch {
        continue
      }
      const entries: any[] = []
      for (const model of models) {
        const entry: any = { id: String(model?.id ?? ''), name: String(model?.name ?? model?.id ?? '') }
        if (entry.id === '') continue
        try {
          const info = await llm.resolveModelInfo(id, entry.id)
          const reasoning = info?.reasoning
          if (reasoning !== undefined) {
            entry.reasoning = {
              efforts: (reasoning.efforts ?? [])
                .map((effort: any) => ({ id: String(effort?.id ?? ''), name: String(effort?.name ?? effort?.id ?? '') }))
                .filter((effort: any) => effort.id !== ''),
              ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: String(reasoning.defaultEffort) }),
            }
          }
        } catch {
          /* 单个模型解析失败不影响整份目录 */
        }
        entries.push(entry)
      }
      if (entries.length === 0) continue
      groups.push({ id, name: String(provider?.displayName ?? provider?.name ?? id), models: entries })
    }
    return groups
  }

  let catalogCache: { at: number; groups: any[] } | undefined

  ctx.inject(['webServer'], (sub: any) => {
  const webServer: any = sub.webServer
  const handlers: Array<() => void> = []
  handlers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/state`,
    handler: (req: any, res: any, peer?: unknown) => {
      if (rejectUnauthenticated(req, res, peer)) return
      const resolved = currentConfig()
      send(res, 200, {
        ok: true,
        lead: 'follow-main',
        route: resolved.route,
        includeSubagents: resolved.includeSubagents,
        defaultTeamEnabled: resolved.defaultTeamEnabled,
        source: resolved.source,
        file: resolved.file,
        ...(resolved.diagnostic === undefined ? {} : { diagnostic: resolved.diagnostic }),
        store: STORE_FILE,
        providers: providers(),
        // 当前部署是否具备团队能力（内置 agent-team 服务）；没有时设置页禁用默认团队开关。
        teamAvailable: hasTeamService(),
      })
    },
  }))

  handlers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/catalog`,
    handler: async (req: any, res: any, peer?: unknown) => {
      if (rejectUnauthenticated(req, res, peer)) return
      try {
        const now = Date.now()
        if (catalogCache === undefined || now - catalogCache.at > 60_000) {
          catalogCache = { at: now, groups: await buildCatalog((ctx as any).get('llm')) }
        }
        send(res, 200, { ok: true, groups: catalogCache.groups })
      } catch (error) {
        send(res, 200, { ok: false, groups: [], error: String((error as Error)?.message ?? error) })
      }
    },
  }))

  handlers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/models`,
    handler: async (req: any, res: any, peer?: unknown) => {
      if (rejectUnauthenticated(req, res, peer)) return
      const url = new URL(String(req.url ?? ''), 'http://localhost')
      const provider = text(url.searchParams.get('provider'))
      const llm: any = (ctx as any).get('llm')
      if (provider === '' || llm === undefined || typeof llm.listModels !== 'function') {
        send(res, 200, { ok: true, models: [] })
        return
      }
      try {
        const models = await llm.listModels(provider)
        send(res, 200, {
          ok: true,
          models: (models as any[]).map((model) => ({
            id: String(model?.id ?? ''),
            name: String(model?.name ?? model?.id ?? ''),
          })).filter((model) => model.id !== ''),
        })
      } catch (error) {
        send(res, 200, { ok: false, error: String(error), models: [] })
      }
    },
  }))

  handlers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/config`,
    handler: async (req: any, res: any, peer?: unknown) => {
      if (rejectUnauthenticated(req, res, peer)) return
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, error: 'POST only' })
        return
      }
      try {
        const body = await readBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是 JSON 对象')
        const record: any = body
        // 两个偏好都可以独立于路由存在：route=null 时也能保留。
        for (const key of ['includeSubagents', 'defaultTeamEnabled'] as const) {
          if (record[key] !== undefined && typeof record[key] !== 'boolean') {
            throw new Error(`${key} 必须是布尔值`)
          }
        }
        const route = normalizeRoute(body)
        if (route !== null) {
          const llm: any = (ctx as any).get('llm')
          if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
            // 路由必须能被当前适配器解析，避免把错别字写进 teammate 创建路径。
            const info = await llm.resolveModelInfo(route.provider, route.model)
            if (route.reasoningEffort !== undefined) {
              const reasoning = info?.reasoning
              if (reasoning === undefined) {
                throw new Error(`模型 ${route.provider}/${route.model} 没有可选的思考强度，请把「思考强度」留空`)
              }
              const allowed = (reasoning.efforts ?? []).map((effort: any) => String(effort?.id ?? ''))
              if (!allowed.includes(route.reasoningEffort)) {
                throw new Error(`模型 ${route.provider}/${route.model} 不支持思考强度 "${route.reasoningEffort}"（可用：${allowed.length === 0 ? '无' : allowed.join(' / ')}）`)
              }
            }
          }
        }
        // 偏好必须紧邻写盘读取：上面的路由校验可能 await（适配器 IO），提前读会把
        // 并发 /preference 的更新覆盖回旧值。
        const current = currentConfig()
        const includeSubagents = record.includeSubagents === undefined ? current.includeSubagents : record.includeSubagents
        const defaultTeamEnabled = record.defaultTeamEnabled === undefined ? current.defaultTeamEnabled : record.defaultTeamEnabled
        writeStore(route, includeSubagents, defaultTeamEnabled, current.presets)
        send(res, 200, { ok: true, route, includeSubagents, defaultTeamEnabled, store: STORE_FILE, ...configMeta() })
      } catch (error) {
        send(res, 400, { ok: false, error: String((error as Error)?.message ?? error) })
      }
    },
  }))

  /**
   * 只写偏好（`includeSubagents` / `defaultTeamEnabled`），不重写模型路由。
   *
   * 即时开关不能走完整的 `/config`：那会要求带一份路由快照，可能把页面外对
   * `$DSH_HOME/dsh-team-model.json`（README 明确支持直接编辑）的并发修改回滚，也会
   * 被与偏好无关的路由校验（模型已下线等）挡住。这里在服务端读当前生效配置，只替换
   * 请求里给出的偏好；配置文件本身无效时拒绝写入，避免把用户待修复的内容覆盖掉。
   */
  handlers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/preference`,
    handler: async (req: any, res: any, peer?: unknown) => {
      if (rejectUnauthenticated(req, res, peer)) return
      if (req.method !== 'POST') {
        send(res, 405, { ok: false, error: 'POST only' })
        return
      }
      try {
        const body = await readBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是 JSON 对象')
        const record: any = body
        const allowed = ['includeSubagents', 'defaultTeamEnabled'] as const
        for (const key of Object.keys(record)) {
          if (!(allowed as readonly string[]).includes(key)) throw new Error(`未知字段 ${key}；偏好接口只接受 includeSubagents / defaultTeamEnabled`)
        }
        let changed = false
        for (const key of allowed) {
          if (record[key] === undefined) continue
          if (typeof record[key] !== 'boolean') throw new Error(`${key} 必须是布尔值`)
          changed = true
        }
        if (!changed) throw new Error('至少要提供一个偏好字段（includeSubagents / defaultTeamEnabled）')
        const current = currentConfig()
        if (current.source === 'invalid') {
          throw new Error(`配置文件无效，请先修复后再修改偏好：${current.diagnostic ?? STORE_FILE}`)
        }
        const includeSubagents = record.includeSubagents === undefined ? current.includeSubagents : record.includeSubagents
        const defaultTeamEnabled = record.defaultTeamEnabled === undefined ? current.defaultTeamEnabled : record.defaultTeamEnabled
        writeStore(current.route, includeSubagents, defaultTeamEnabled, current.presets)
        send(res, 200, { ok: true, route: current.route, includeSubagents, defaultTeamEnabled, store: STORE_FILE, ...configMeta() })
      } catch (error) {
        send(res, 400, { ok: false, error: String((error as Error)?.message ?? error) })
      }
    },
  }))

  /**
   * 对话框「模型预设」读写。
   *
   * GET 供客户端半部（对话框选择器与设置页）读取；POST 提交完整列表，服务端只替换
   * `presets`，路由与两个偏好沿用当前生效值——预设保存不会顺手改写 teammate 路由，
   * 也不需要客户端持有一份可能过期的配置快照。配置文件本身无效时拒绝写入，避免把
   * 待修复的内容覆盖掉（与 /preference 同一口径）。
   */
  handlers.push(webServer.register({
    kind: 'exact',
    path: `${BASE}/presets`,
    handler: async (req: any, res: any, peer?: unknown) => {
      if (rejectUnauthenticated(req, res, peer)) return
      const method = String(req.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        const resolved = currentConfig()
        send(res, 200, {
          ok: true,
          presets: resolved.presets,
          store: STORE_FILE,
          ...(resolved.diagnostic === undefined ? {} : { diagnostic: resolved.diagnostic }),
        })
        return
      }
      if (method !== 'POST') {
        send(res, 405, { ok: false, error: 'GET or POST only' })
        return
      }
      try {
        const body = await readBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是 JSON 对象')
        const record: any = body
        const allowed = ['presets']
        for (const key of Object.keys(record)) {
          if (!allowed.includes(key)) throw new Error(`未知字段 ${key}；预设接口只接受 presets`)
        }
        if (record.presets === undefined) throw new Error('请在 presets 里提交完整预设列表（空数组表示清空）')
        const presets = normalizePresets(record.presets)
        const current = currentConfig()
        if (current.source === 'invalid') {
          throw new Error(`配置文件无效，请先修复后再保存预设：${current.diagnostic ?? STORE_FILE}`)
        }
        writeStore(current.route, current.includeSubagents, current.defaultTeamEnabled, presets)
        send(res, 200, { ok: true, presets, route: current.route, store: STORE_FILE, ...configMeta() })
      } catch (error) {
        send(res, 400, { ok: false, error: String((error as Error)?.message ?? error) })
      }
    },
  }))

  sub.effect(() => () => {
    for (const dispose of handlers) {
      try {
        dispose()
      } catch {
        /* 路由已随宿主销毁 */
      }
    }
  }, 'dsh-team-model: routes')
  })

  const initial = currentConfig()
  ctx.logger?.info?.(`[dsh-team-model] 已生效：Lead 跟随主对话；teammate 覆写=${initial.route === null ? `否（${initial.source === 'invalid' ? '配置文件无效，跟随主对话' : '继承主对话'}）` : `是（${initial.source}）`}；普通子代理=${initial.includeSubagents ? '共用路由' : '不覆写'}；新会话团队=${initial.defaultTeamEnabled ? '默认启用' : '不预设'}；store=${STORE_FILE}`)
}
