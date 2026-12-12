/**
 * 普通子代理（`subagent` / `subagent_fork` 工具）路由范围回归测试。
 *
 * 覆盖 task-6：
 *   - `includeSubagents` 开关（默认 false）：关闭时纯透传；打开后普通子代理共用 teammate 路由。
 *   - 判定条件：内置 `spawn` / `fork` 后端 + `delivery:'parent'` + 调用方未预留 childId；
 *     workflow（delivery caller）、外部后端（capabilities.agentOptions=false）、团队 spawn 均不受影响。
 *   - 单次显式 provider/model/effort/maxTokens 优先；fork 种子写的是按宿主合并语义算出的
 *     effective 路由，因此显式模型在 fork 上真正生效。
 *   - 同路由无 effort / effort-only 的父继承语义与 fresh 一致。
 *   - 生成 childId 关联种子、并发隔离、错误清理、卸载与重挂。
 *
 * 运行：node scripts/test-subagents.mjs（DSH_RUNTIME 指向 dsh 包根目录或其 node_modules）
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const here = dirname(new URL(import.meta.url).pathname)

/** 解析宿主运行时中 @deepseek-ai/* 的所在目录（含 @deepseek-ai 的那一层）。 */
function resolveScope() {
  const candidates = []
  const runtime = process.env.DSH_RUNTIME
  if (runtime !== undefined && runtime !== '') {
    candidates.push(join(runtime, 'node_modules', '@deepseek-ai'), join(runtime, '@deepseek-ai'))
  }
  candidates.push(join(here, '..', 'node_modules', '@deepseek-ai'))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'cordis', 'lib', 'index.js'))) return candidate
  }
  try {
    return dirname(dirname(createRequire(join(here, 'noop.js')).resolve('@deepseek-ai/cordis/package.json')))
  } catch {
    throw new Error('找不到 @deepseek-ai/cordis：请设置 DSH_RUNTIME 指向 dsh 包根目录（含 node_modules/@deepseek-ai）')
  }
}

const scope = resolveScope()
const { Context, Service } = await import(pathToFileURL(join(scope, 'cordis', 'lib', 'index.js')).href)

const home = mkdtempSync(join(tmpdir(), 'dtm-subagents-'))
process.env.DSH_HOME = home
const STORE = join(home, 'dsh-team-model.json')
const plugin = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)

const CONFIG = { provider: '', model: '', reasoningEffort: '', maxTokens: 0, includeSubagents: false }
const ROUTE = { provider: 'fixture', model: 'fixture-model' }

let failures = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${name} — ${error?.message ?? error}`)
    if (process.env.DTM_VERBOSE === '1') console.log(error?.stack)
  }
}

const LEAD_SEED = [
  { type: 'session', seq: 0, time: 1, data: { id: 'lead' } },
  { type: 'model/selection', seq: 1, time: 2, data: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } },
  { type: 'request/header', seq: 2, time: 3, data: { header: { config: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } } } },
  { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
]

/** 与宿主同形的子代理服务：provider 注册表 + 先 prepareContinuable 再记录创建参数。 */
class FakeSubagents extends Service {
  constructor(ctx) {
    super(ctx, 'subagents')
    this.calls = []
    this.prepareRequests = []
    this.providers = new Map()
    this.generated = 0
    this.seed = LEAD_SEED.map((event) => ({ ...event }))
    this.emptySeed = false
    this.throwOnStart = undefined
    this.registerProvider({ name: 'spawn', capabilities: { agentOptions: true }, prepareContinuable: async () => ({}) })
    this.registerProvider({
      name: 'fork',
      capabilities: { agentOptions: true },
      prepareContinuable: async () => (this.emptySeed ? {} : { seed: this.seed.map((event) => ({ ...event })) }),
    })
    // 外部后端：不支持 agentOptions，也没有 prepareContinuable。
    this.registerProvider({ name: 'codex', capabilities: { agentOptions: false } })
  }

  registerProvider(provider) {
    assert.equal(this.providers.has(provider.name), false, '注册前必须移除旧 provider')
    this.providers.set(provider.name, provider)
    this.ctx.emit('subagent/provider-added', provider)
    return () => {
      if (this.providers.get(provider.name) !== provider) return
      this.providers.delete(provider.name)
      this.ctx.emit('subagent/provider-removed', provider.name)
    }
  }

  getProvider(name) {
    return this.providers.get(name)
  }


  async startActivation(spec) {
    const childId = spec.childId ?? `generated-${++this.generated}`
    const provider = this.getProvider(spec.provider)
    const prepared = provider?.prepareContinuable === undefined ? {} : await provider.prepareContinuable({ sessionId: childId, parent: spec.parent, cwd: '/' })
    this.prepareRequests.push({ provider: spec.provider, sessionId: childId })
    this.calls.push({ spec, prepared, childId })
    if (this.throwOnStart !== undefined) throw this.throwOnStart
    return { childId }
  }
}

class FakeTeams extends Service {
  constructor(ctx) {
    super(ctx, 'agentTeams')
  }

  membership(agent) {
    return agent?.role === 'lead' ? { role: 'lead' } : { role: 'teammate' }
  }
}

/**
 * 0.3 宿主子代理服务：本地 provider 只声明 `continuable`，没有 `prepareContinuable`；
 * 普通委派（无预留 childId）就是团队 teammate 的创建路径。
 */
class FakeSubagentsV03 extends FakeSubagents {
  constructor(ctx) {
    super(ctx)
    this.providers.clear()
    this.registerProvider({ name: 'spawn', capabilities: { agentOptions: true }, continuable: true })
    this.registerProvider({
      name: 'fork',
      capabilities: { agentOptions: true },
      continuable: true,
      inheritsParentContext: true,
    })
    this.registerProvider({ name: 'codex', capabilities: { agentOptions: false } })
  }

  async startActivation(spec) {
    const childId = spec.childId ?? `generated-${++this.generated}`
    this.prepareRequests.push({ provider: spec.provider, sessionId: childId })
    this.calls.push({ spec, prepared: {}, childId })
    if (this.throwOnStart !== undefined) throw this.throwOnStart
    return { childId }
  }
}

/** 0.3 团队服务：只有 isEnabled/setEnabled，没有 0.2 的 membership。 */
class FakeTeamsV03 extends Service {
  constructor(ctx) {
    super(ctx, 'agentTeams')
    this.enabled = true
    this.calls = []
  }

  isEnabled(agent) {
    return agent !== undefined && this.enabled === true
  }

  async setEnabled(agent, enabled) {
    this.calls.push({ id: agent?.id, enabled })
    this.enabled = enabled
  }
}

/** 官方子代理模型选择设置（0.3）：只为 defaultModel 提供读取。 */
class FakeModelSelection extends Service {
  constructor(ctx, route) {
    super(ctx, 'subagentModelSelection')
    this.route = route
  }

  defaultRoute() {
    return this.route === undefined ? undefined : { ...this.route }
  }
}

function store(value) {
  if (value === undefined) rmSync(STORE, { force: true })
  else writeFileSync(STORE, typeof value === 'string' ? value : JSON.stringify(value) + '\n')
}

async function boot({ config = CONFIG, stored, teams = true, host = 'v02', officialDefault } = {}) {
  store(stored)
  const ctx = new Context()
  const subagents = host === 'v03' ? new FakeSubagentsV03(ctx) : new FakeSubagents(ctx)
  const teamsService = teams === true ? (host === 'v03' ? new FakeTeamsV03(ctx) : new FakeTeams(ctx)) : undefined
  if (officialDefault !== undefined) new FakeModelSelection(ctx, officialDefault)
  const fiber = await ctx.plugin({ name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config }, config)
  return { ctx, fiber, subagents, teams: teamsService }
}

const leadParent = () => ({
  role: 'lead',
  options: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high', maxTokens: 2048 },
  session: { requestHeader: () => ({ config: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } }) },
})

/** 与 `subagent` 工具同形：无 childId、delivery:'parent'。 */
const plain = (provider, overrides = {}) => ({
  provider,
  delivery: 'parent',
  label: 'task',
  signal: new AbortController().signal,
  prompt: [], parent: leadParent(),
  ...overrides,
})

const lastSeed = (call) => call.prepared?.seed?.at(-1)

/** 存储文件存在时，范围偏好取自文件；测试里显式带上。 */
const scoped = (route) => ({ ...route, includeSubagents: true })
/** 比较前去掉显式 undefined 键（路由语义相同即视为相同）。 */
const defined = (value) => Object.fromEntries(Object.entries(value ?? {}).filter(([, item]) => item !== undefined))

console.log('开关与判定')
await test('默认关闭：普通 spawn/fork 原样透传', async () => {
  const env = await boot({ stored: ROUTE })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).spec.childId, undefined, '关闭时不应预留 childId')
    await env.subagents.startActivation(plain('fork'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).prepared.seed.length, LEAD_SEED.length)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('文件不存在时范围取插件 Config', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'fixture-model' }, stored: undefined })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions.model, 'fixture-model')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('文件存在但缺 includeSubagents：范围按旧文件取 false，Config 不覆盖', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true }, stored: ROUTE })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('打开后普通 spawn 共用路由、显式清空未指定参数并预留 UUID childId', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('spawn'))
    const call = env.subagents.calls.at(-1)
    const options = call.spec.agentOptions
    assert.deepEqual(defined(options), { provider: 'fixture', model: 'fixture-model' })
    assert.equal('reasoningEffort' in options, true, '未指定 effort 要写成显式 undefined')
    assert.equal(options.reasoningEffort, undefined, '压过父会话 effort，保持模型默认')
    assert.equal('maxTokens' in options, true)
    assert.equal(options.maxTokens, undefined, '压过父会话 maxTokens')
    assert.match(String(call.spec.childId), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    assert.equal(call.spec.delivery, 'parent')
    assert.equal(call.spec.provider, 'spawn', 'spec.provider（后端名）不得被改成 LLM provider')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('打开但路由为空（跟随主对话）：不覆写', async () => {
  const env = await boot({ stored: { includeSubagents: true } })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).spec.childId, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('fork 种子（显式选择真正生效）')
await test('普通 fork：路由不同→种子末尾补路由选择', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('fork'))
    const call = env.subagents.calls.at(-1)
    const tail = lastSeed(call)
    assert.equal(tail?.type, 'model/selection')
    assert.deepEqual(defined(tail.data), { provider: 'fixture', model: 'fixture-model' })
    assert.equal(tail.data.reasoningEffort, undefined, '换路由且未指定 effort = 模型默认')
    assert.equal(tail.seq, call.prepared.seed.length - 1, 'seq 连续')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('普通 fork：显式 provider/model 原样透传，种子写显式路由', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'explicit-provider', model: 'explicit-model' } }))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, { provider: 'explicit-provider', model: 'explicit-model' }, '不再塞入路由默认值')
    const tail = lastSeed(call)
    assert.deepEqual([tail.data.provider, tail.data.model], ['explicit-provider', 'explicit-model'])
    assert.equal(tail.data.reasoningEffort, undefined, '路由变化且未指定 effort = 模型默认')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('普通 fork：显式 effort-only 保持宿主语义（模型继承父会话）', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('fork', { agentOptions: { reasoningEffort: 'low' } }))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, { reasoningEffort: 'low' })
    const tail = lastSeed(call)
    assert.equal(tail.data.reasoningEffort, 'low')
    assert.deepEqual([tail.data.provider, tail.data.model], ['lead-provider', 'lead-model'], 'effort-only 不改模型')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('普通 fork：同路由无 effort→种子补一帧清空父 effort（与 fresh 一致）', async () => {
  const env = await boot({ stored: scoped({ provider: 'lead-provider', model: 'lead-model' }) })
  try {
    await env.subagents.startActivation(plain('fork'))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(defined(call.spec.agentOptions), { provider: 'lead-provider', model: 'lead-model' })
    assert.equal(call.spec.agentOptions.reasoningEffort, undefined)
    const tail = lastSeed(call)
    assert.equal(tail?.type, 'model/selection', '必须补帧，否则种子里的父 effort 会漏进来')
    assert.equal(tail.data.reasoningEffort, undefined)
    assert.equal(call.prepared.seed.length, LEAD_SEED.length + 1)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('普通 fork：同路由但路由指定 effort → 补一帧覆盖父 effort', async () => {
  const env = await boot({ stored: scoped({ provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'low' }) })
  try {
    await env.subagents.startActivation(plain('fork'))
    const call = env.subagents.calls.at(-1)
    assert.equal(call.spec.agentOptions.reasoningEffort, 'low')
    assert.equal(lastSeed(call).data.reasoningEffort, 'low')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('普通 fork：空种子（无已完成回合）不造种子，仍注入 agentOptions', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  env.subagents.emptySeed = true
  try {
    await env.subagents.startActivation(plain('fork'))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.prepared, {}, '不应凭空造种子')
    assert.equal(call.spec.agentOptions.model, 'fixture-model')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('显式模型 / maxTokens')
await test('显式 provider/model 优先于路由（spawn）且不夹带路由字段', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('spawn', { agentOptions: { provider: 'explicit-provider', model: 'explicit-model' } }))
    assert.deepEqual(env.subagents.calls.at(-1).spec.agentOptions, { provider: 'explicit-provider', model: 'explicit-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('显式改模型但未给 effort：请求原样，种子不含 effort（模型默认）', async () => {
  const env = await boot({ stored: scoped({ ...ROUTE, reasoningEffort: 'high', maxTokens: 256 }) })
  try {
    await env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'explicit-provider', model: 'explicit-model' } }))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, { provider: 'explicit-provider', model: 'explicit-model' })
    assert.equal(lastSeed(call).data.reasoningEffort, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('路由 maxTokens 生效；显式 maxTokens 不改模型、只改预算', async () => {
  const env = await boot({ stored: scoped({ ...ROUTE, maxTokens: 256 }) })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions.maxTokens, 256)
    await env.subagents.startActivation(plain('spawn', { agentOptions: { maxTokens: 64 } }))
    const options = env.subagents.calls.at(-1).spec.agentOptions
    assert.equal(options.provider, 'fixture')
    assert.equal(options.model, 'fixture-model')
    assert.equal(options.maxTokens, 64)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('partial 显式字段（只有 provider）：请求原样，种子按宿主合并语义补 model', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'only-provider' } }))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, { provider: 'only-provider' })
    const tail = lastSeed(call)
    assert.deepEqual([tail.data.provider, tail.data.model], ['only-provider', 'lead-model'], 'model 继承父会话')
    assert.equal(tail.data.reasoningEffort, undefined, '路由变化且未指定 effort = 模型默认')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('maxTokens-only：仍套用共享路由，并保留调用方预算与其它字段', async () => {
  const env = await boot({ stored: scoped({ ...ROUTE, maxTokens: 256 }) })
  try {
    await env.subagents.startActivation(plain('spawn', { agentOptions: { maxTokens: 64, extra: 'keep' } }))
    const options = env.subagents.calls.at(-1).spec.agentOptions
    assert.equal(options.provider, 'fixture', '仅给预算不应绕过共享模型')
    assert.equal(options.model, 'fixture-model')
    assert.equal(options.maxTokens, 64, '调用方预算优先于路由预算')
    assert.equal(options.extra, 'keep', '其它 agentOptions 字段原样保留')
    assert.equal(options.reasoningEffort, undefined)
    assert.equal('reasoningEffort' in options, true, '未指定 effort 显式清空父继承')

    await env.subagents.startActivation(plain('fork', { agentOptions: { maxTokens: 64 } }))
    const fork = env.subagents.calls.at(-1)
    assert.equal(fork.spec.agentOptions.provider, 'fixture')
    assert.deepEqual(defined(lastSeed(fork).data), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('范围边界')
await test('workflow 子代理（delivery caller）不受影响', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation({ ...plain('spawn'), delivery: 'caller' })
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).spec.childId, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('已预留 childId 的非团队调用（delivery caller）不受影响', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation({ ...plain('spawn'), delivery: 'caller', childId: 'reserved-child' })
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).spec.childId, 'reserved-child')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('外部后端（agentOptions=false）不受影响', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('codex'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).spec.childId, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('非 spawn/fork 的自定义本机后端不在范围内', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  env.subagents.registerProvider({ name: 'custom-local', capabilities: { agentOptions: true }, prepareContinuable: async () => ({}) })
  try {
    await env.subagents.startActivation(plain('custom-local'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    assert.equal(env.subagents.calls.at(-1).spec.childId, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('未知后端不抛错、不注入', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('missing-backend'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('团队 spawn 行为不变（开关打开时仍按团队路由注入并总是补帧）', async () => {
  const env = await boot({ stored: scoped({ provider: 'lead-provider', model: 'lead-model' }) })
  try {
    await env.subagents.startActivation({ provider: 'fork', childId: 'team-child', delivery: 'parent', label: 'team', prompt: [], parent: { role: 'lead' } })
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, {
      provider: 'lead-provider',
      model: 'lead-model',
      reasoningEffort: undefined,
      maxTokens: undefined,
    })
    assert.equal(lastSeed(call)?.type, 'model/selection', '团队路径保持总是补帧')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('0.3 团队模式（isEnabled + continuable，无预留 childId）')
await test('0.3 团队开启：普通 spawn 显式 provider/model 原样保留', async () => {
  const env = await boot({ host: 'v03', stored: scoped(ROUTE) })
  try {
    const explicit = { provider: 'auto', model: 'gpt-6.3-astra' }
    await env.subagents.startActivation(plain('spawn', { agentOptions: explicit }))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, explicit, '显式选择不得被 teammate 路由覆盖')
    assert.equal(call.spec.childId, undefined, '0.3 普通委派不应被插件预留 childId')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.3 团队开启：fork 显式选择原样保留，不补种子', async () => {
  const env = await boot({ host: 'v03', stored: scoped(ROUTE) })
  try {
    const explicit = { provider: 'auto', model: 'gpt-6.3-astra', reasoningEffort: 'high' }
    await env.subagents.startActivation(plain('fork', { agentOptions: explicit }))
    const call = env.subagents.calls.at(-1)
    assert.deepEqual(call.spec.agentOptions, explicit)
    assert.equal(call.prepared.seed, undefined, '0.3 由管理器在继承前缀后写 model/selection，不需要补帧')
    assert.equal(call.spec.childId, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.3 团队开启：没有显式选择时仍套用 teammate 路由', async () => {
  const env = await boot({ host: 'v03', stored: scoped(ROUTE) })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.deepEqual(defined(env.subagents.calls.at(-1).spec.agentOptions), ROUTE)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.3 团队开启：官方 defaultModel 已给出时同样遵从（插件只填空）', async () => {
  const env = await boot({
    host: 'v03',
    stored: scoped(ROUTE),
    officialDefault: { provider: 'official', model: 'official-model' },
  })
  try {
    const official = { provider: 'official', model: 'official-model', reasoningEffort: undefined }
    await env.subagents.startActivation(plain('spawn', { agentOptions: official }))
    assert.deepEqual(env.subagents.calls.at(-1).spec.agentOptions, official, '宿主已决议的选项不得被改写')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.3 团队开启：官方默认之外仍由显式选择优先', async () => {
  const env = await boot({
    host: 'v03',
    stored: scoped(ROUTE),
    officialDefault: { provider: 'official', model: 'official-model' },
  })
  try {
    const explicit = { provider: 'auto', model: 'gpt-6.3-astra' }
    await env.subagents.startActivation(plain('spawn', { agentOptions: explicit }))
    assert.deepEqual(env.subagents.calls.at(-1).spec.agentOptions, explicit)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.3 团队关闭：官方 defaultModel 由普通委派原样保留（去重）', async () => {
  const env = await boot({
    host: 'v03',
    stored: scoped(ROUTE),
    officialDefault: { provider: 'official', model: 'official-model' },
  })
  try {
    env.teams.enabled = false
    const official = { provider: 'official', model: 'official-model' }
    await env.subagents.startActivation(plain('spawn', { agentOptions: official }))
    assert.deepEqual(env.subagents.calls.at(-1).spec.agentOptions, official, '官方通用默认不得被插件改写')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.3 团队关闭 + includeSubagents：没有官方默认时仍套用插件路由', async () => {
  const env = await boot({ host: 'v03', stored: scoped(ROUTE) })
  try {
    env.teams.enabled = false
    await env.subagents.startActivation(plain('spawn'))
    assert.deepEqual(defined(env.subagents.calls.at(-1).spec.agentOptions), ROUTE)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('无 team 服务：普通子代理仍按开关生效，预留 childId 调用不误判', async () => {
  const env = await boot({ stored: scoped(ROUTE), teams: false })
  try {
    await env.subagents.startActivation(plain('spawn'))
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions.model, 'fixture-model')
    await env.subagents.startActivation({ ...plain('spawn'), childId: 'reserved' })
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('并发与清理')
await test('并发两个普通 fork：各自种子独立、childId 不同', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  try {
    const first = env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'alpha', model: 'alpha-model' } }))
    const second = env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'beta', model: 'beta-model' } }))
    await Promise.all([first, second])
    const [a, b] = env.subagents.calls
    assert.notEqual(a.childId, b.childId)
    assert.deepEqual([lastSeed(a).data.provider, lastSeed(a).data.model], ['alpha', 'alpha-model'])
    assert.deepEqual([lastSeed(b).data.provider, lastSeed(b).data.model], ['beta', 'beta-model'])
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('激活异步失败：登记被清理，后续同名会话不再补帧', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  env.subagents.throwOnStart = new Error('boom')
  try {
    await assert.rejects(env.subagents.startActivation(plain('fork')))
    const childId = env.subagents.calls.at(-1).childId
    const prepared = await env.subagents.getProvider('fork').prepareContinuable({ sessionId: childId, parent: leadParent() })
    assert.equal(prepared.seed.length, LEAD_SEED.length, '不应残留登记')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('激活同步抛错：只调用一次、登记被清理', async () => {
  const ctx = new Context()
  const subagents = new FakeSubagents(ctx)
  new FakeTeams(ctx)
  let calls = 0
  const throwing = function (spec) {
    calls += 1
    this.lastChildId = spec.childId
    throw new Error('sync-boom')
  }
  Object.defineProperty(subagents, 'startActivation', { configurable: true, writable: true, value: throwing })
  store(scoped(ROUTE))
  const fiber = await ctx.plugin({ name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config }, CONFIG)
  try {
    assert.throws(() => subagents.startActivation(plain('fork')), /sync-boom/)
    assert.equal(calls, 1, '同步抛错不得触发二次启动')
    const childId = subagents.lastChildId
    assert.ok(childId, 'wrapper 应先预留 childId 再调用原方法')
    const prepared = await subagents.getProvider('fork').prepareContinuable({ sessionId: childId, parent: leadParent() })
    assert.equal(prepared.seed.length, LEAD_SEED.length, '同步抛错也必须清理登记')
  } finally {
    await fiber.dispose()
    await ctx.fiber.dispose()
  }
})

console.log('生命周期')
await test('卸载后普通子代理回到透传；重挂后使用新配置', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'old-model' }, stored: undefined })
  const raw = env.subagents
  try {
    await raw.startActivation(plain('spawn'))
    assert.equal(raw.calls.at(-1).spec.agentOptions.model, 'old-model')
    await env.fiber.dispose()
    await raw.startActivation(plain('spawn'))
    assert.equal(raw.calls.at(-1).spec.agentOptions, undefined, '卸载后应透传')

    const remounted = await env.ctx.plugin(
      { name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config },
      { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'new-model' },
    )
    try {
      await raw.startActivation(plain('fork'))
      const call = raw.calls.at(-1)
      assert.equal(call.spec.agentOptions.model, 'new-model')
      assert.equal(lastSeed(call).data.model, 'new-model')
    } finally {
      await remounted.dispose()
    }
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('provider 生命周期与准备中的并发')
const rawOf = (value) => value?.[Symbol.for('cordis.original')] ?? value
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const removeProvider = (env, name) => {
  env.subagents.providers.delete(name)
  env.ctx.emit('subagent/provider-removed', name)
}

await test('动态注册 provider：下一次委派包装原方法，并保留 this 与准备参数', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  removeProvider(env, 'fork')
  let preparedRequest
  const late = {
    name: 'fork',
    capabilities: { agentOptions: true },
    async prepareContinuable(request) {
      assert.equal(rawOf(this), late, 'provider 方法的接收者不得丢失')
      preparedRequest = request
      return { seed: LEAD_SEED.map((event) => ({ ...event })), marker: 'late' }
    },
  }
  const original = late.prepareContinuable
  const unregister = env.subagents.registerProvider(late)
  try {
    const spec = plain('fork')
    await env.ctx.subagents.startActivation(spec)
    const call = env.subagents.calls.at(-1)
    assert.equal(preparedRequest.parent, spec.parent)
    assert.equal(preparedRequest.sessionId, call.childId)
    assert.equal(call.prepared.marker, 'late')
    assert.equal(lastSeed(call).data.model, ROUTE.model)
    assert.notEqual(late.prepareContinuable, original, '应包装当前 provider')
    unregister()
    assert.equal(late.prepareContinuable, original, 'provider 移除时立即还原')
  } finally {
    unregister()
    await env.ctx.fiber.dispose()
  }
})

await test('同名 provider 替换：还原旧实例，下一次委派使用新实例', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  const old = rawOf(env.subagents.getProvider('fork'))
  const originalOld = old.prepareContinuable
  try {
    await env.subagents.startActivation(plain('fork'))
    assert.notEqual(old.prepareContinuable, originalOld)
    removeProvider(env, 'fork')
    assert.equal(old.prepareContinuable, originalOld, '移除时不得保留旧 wrapper')
    const replacement = {
      name: 'fork', capabilities: { agentOptions: true },
      prepareContinuable: async () => ({ seed: LEAD_SEED.map((event) => ({ ...event })), marker: 'replacement' }),
    }
    const originalNew = replacement.prepareContinuable
    const unregister = env.subagents.registerProvider(replacement)
    await env.ctx.subagents.startActivation(plain('fork'))
    const call = env.subagents.calls.at(-1)
    assert.equal(call.prepared.marker, 'replacement')
    assert.equal(lastSeed(call).data.model, ROUTE.model)
    assert.notEqual(replacement.prepareContinuable, originalNew)
    await env.fiber.dispose()
    assert.equal(replacement.prepareContinuable, originalNew, '插件卸载还原新实例')
    assert.equal(old.prepareContinuable, originalOld, '卸载也不能污染已移除实例')
    unregister()
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('两个 fork 逆序完成：按 childId 注入且完成后各自清理', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  const provider = rawOf(env.subagents.getProvider('fork'))
  const entered = deferred()
  const waiting = []
  provider.prepareContinuable = async (request) => {
    const gate = deferred()
    waiting.push({ request, gate })
    if (waiting.length === 2) entered.resolve()
    await gate.promise
    return { seed: LEAD_SEED.map((event) => ({ ...event })) }
  }
  const first = env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'alpha', model: 'alpha-model' } }))
  const second = env.subagents.startActivation(plain('fork', { agentOptions: { provider: 'beta', model: 'beta-model' } }))
  try {
    await entered.promise
    assert.notEqual(waiting[0].request.sessionId, waiting[1].request.sessionId)
    waiting[1].gate.resolve()
    await second
    assert.equal(lastSeed(env.subagents.calls.at(-1)).data.model, 'beta-model')
    waiting[0].gate.resolve()
    await first
    assert.equal(lastSeed(env.subagents.calls.at(-1)).data.model, 'alpha-model')
    // Direct calls after settlement must see the original seed for both ids.
    for (const { request } of waiting.slice(0, 2)) {
      const preparing = provider.prepareContinuable(request)
      waiting.at(-1).gate.resolve()
      assert.equal((await preparing).seed.length, LEAD_SEED.length, '完成后不能残留 pending selection')
    }
  } finally {
    for (const item of waiting) item.gate.resolve()
    await Promise.allSettled([first, second])
    await env.ctx.fiber.dispose()
  }
})

await test('provider 准备失败：透传同一异常并清理该 childId 的选择', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  const provider = rawOf(env.subagents.getProvider('fork'))
  const failure = new Error('prepare-boom')
  let childId
  let fail = true
  provider.prepareContinuable = async (request) => {
    childId = request.sessionId
    if (fail) throw failure
    return { seed: LEAD_SEED.map((event) => ({ ...event })) }
  }
  try {
    await assert.rejects(env.subagents.startActivation(plain('fork')), (error) => error === failure)
    assert.ok(childId, '必须已进入真实 provider 准备路径')
    fail = false
    const prepared = await provider.prepareContinuable({ sessionId: childId, parent: leadParent() })
    assert.equal(prepared.seed.length, LEAD_SEED.length, '准备失败不能残留 pending selection')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('准备期间卸载：已捕获 wrapper 不再注入，provider 原方法恢复', async () => {
  const env = await boot({ stored: scoped(ROUTE) })
  const provider = rawOf(env.subagents.getProvider('fork'))
  const entered = deferred()
  const gate = deferred()
  const original = async () => {
    entered.resolve()
    await gate.promise
    return { seed: LEAD_SEED.map((event) => ({ ...event })) }
  }
  provider.prepareContinuable = original
  const pending = env.subagents.startActivation(plain('fork'))
  try {
    await entered.promise
    await env.fiber.dispose()
    assert.equal(provider.prepareContinuable, original)
    gate.resolve()
    await pending
    assert.equal(env.subagents.calls.at(-1).prepared.seed.length, LEAD_SEED.length, '卸载后不得继续补帧')
  } finally {
    gate.resolve()
    await Promise.allSettled([pending])
    await env.ctx.fiber.dispose()
  }
})

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
