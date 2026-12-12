/**
 * 运行时回归测试（真实 Cordis + 真实宿主模型选择/子代理选项合并）。
 *
 * 覆盖 task-1 的运行时两项修复：
 *   1. 真实 Cordis 服务方法读取是 Proxy，安装/清理不能依赖函数身份比较：
 *      dispose 后必须恢复宿主方法；不得覆盖别人后装的 wrapper；
 *      update / 重新挂载必须用新配置。
 *   2. 独立路由未指定 reasoningEffort / maxTokens 时显式清空父会话参数，
 *      fresh 与 fork 一致（宿主 resolveChildAgentOptions 默认继承父参数）。
 *
 * 运行：DSH_RUNTIME=<dsh 包根目录> node scripts/test-runtime.mjs
 * 依赖：真实 @deepseek-ai/cordis、dsh-subagent、dsh-agent；不发起模型请求。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const here = dirname(new URL(import.meta.url).pathname)
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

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
    const require = createRequire(join(here, 'noop.js'))
    return dirname(dirname(require.resolve('@deepseek-ai/cordis/package.json')))
  } catch {
    throw new Error('找不到 @deepseek-ai/cordis：请设置 DSH_RUNTIME 指向 dsh 包根目录（含 node_modules/@deepseek-ai）')
  }
}

const scope = resolveScope()
const load = (id) => import(pathToFileURL(join(scope, id)).href)
const { Context, Service } = await load('cordis/lib/index.js')
const { resolveChildAgentOptions } = await load('dsh-subagent/lib/types/child-agent.js')
const { AgentModel, modelSelectionProjectionDefinition: selectionFold } = await load('dsh-agent/lib/types/model-selection.js')

const home = mkdtempSync(join(tmpdir(), 'dtm-runtime-'))
process.env.DSH_HOME = home
const STORE = join(home, 'dsh-team-model.json')
const plugin = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)

const CONFIG = { provider: '', model: '', reasoningEffort: '', maxTokens: 0 }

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

class FakeSubagents extends Service {
  constructor(ctx) {
    super(ctx, 'subagents')
    this.calls = []
    this.providers = new Map([
      ['spawn', { name: 'spawn', capabilities: { agentOptions: true }, prepareContinuable: async () => ({}) }],
      ['fork', { name: 'fork', capabilities: { agentOptions: true }, prepareContinuable: async () => ({ seed: this.seed.map((event) => ({ ...event })) }) }],
    ])
    this.seed = [
      { type: 'session', seq: 0, time: 1, data: { id: 'lead' } },
      { type: 'model/selection', seq: 1, time: 2, data: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } },
      { type: 'request/header', seq: 2, time: 3, data: { header: { config: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } } } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
  }

  getProvider(name) {
    return this.providers.get(name)
  }

  async startActivation(spec) {
    const childId = spec.childId ?? 'generated-child'
    const provider = this.getProvider(spec.provider)
    const prepared = await provider.prepareContinuable({ sessionId: childId, parent: spec.parent, cwd: '/' })
    this.calls.push({ spec, prepared, childId })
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

const rawOf = (value) => value?.[CORDIS_ORIGINAL] ?? value

function store(value) {
  if (value === undefined) rmSync(STORE, { force: true })
  else writeFileSync(STORE, JSON.stringify(value) + '\n')
}

async function boot({ config = CONFIG, stored } = {}) {
  store(stored)
  const ctx = new Context()
  const subagents = new FakeSubagents(ctx)
  new FakeTeams(ctx)
  const fiber = await ctx.plugin({ name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config }, config)
  return { ctx, fiber, subagents }
}

/** 宿主父会话：`options` 与最新 request header 都带显式 effort/maxTokens。 */
const parent = () => ({
  id: 'lead',
  options: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high', maxTokens: 2048 },
  // 0.3 的 parentAgentOptionsForDelegation 从当前模型投影读取 route，而不是
  // 创建选项；缺这层会让真实 resolveChildAgentOptions 在 `model.current()` 处抛错。
  model: { current: () => ({ provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high' }) },
  session: { requestHeader: () => ({ config: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high' } }) },
})

/** 父会话参数快照：断言本插件与宿主合并都不原地修改父 agent。 */
const snapshot = (agent) => JSON.parse(JSON.stringify({ options: agent.options, header: agent.session.requestHeader() }))

const activate = (subagents, { provider = 'spawn', role = 'lead', childId = 'child-1', parentAgent } = {}) =>
  subagents.startActivation({
    childId,
    delivery: 'parent',
    provider,
    label: 'task',
    prompt: [], parent: parentAgent ?? { role },
  })

/** 用真实宿主合并函数得到子会话最终 AgentOptions，并断言父参数未被改动。 */
function merged(agentOptions, agent = parent()) {
  const before = snapshot(agent)
  const resolved = resolveChildAgentOptions(agent, agentOptions, 1)
  assert.deepEqual(snapshot(agent), before, '合并不得原地修改父会话参数')
  return resolved
}

/** 用真实模型选择投影算出 fork 子会话第一步的选择。 */
function selected(forkPrepared, options) {
  let state = selectionFold.init()
  for (const event of forkPrepared?.seed ?? []) state = selectionFold.apply(state, event)
  return new AgentModel(() => state, {}, options).current()
}

const own = (service, method) => Object.getOwnPropertyDescriptor(service, method)

console.log('生命周期（真实 Cordis 服务代理）')
await test('dispose 后恢复宿主原型方法', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model' } })
  const raw = env.subagents
  assert.ok(own(raw, 'startActivation'), '激活期间应有自有属性 wrapper')
  assert.equal(typeof raw.prepareContinuable, 'undefined', '当前宿主服务没有 prepareContinuable')
  const provider = raw.getProvider('fork')
  const originalPrepare = provider.prepareContinuable
  await activate(raw, { provider: 'fork' })
  assert.notEqual(provider.prepareContinuable, originalPrepare, '委派时应包装 provider 方法')
  await env.ctx.fiber.dispose()
  assert.equal(own(raw, 'startActivation'), undefined, 'startActivation 自有属性应被移除')
  assert.equal(provider.prepareContinuable, originalPrepare, 'provider 原方法应被还原')
  assert.equal(typeof raw.startActivation, 'function')
})

await test('provider 原有 wrapper 在插件卸载后完整还原', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'provider-wrapper-model' } })
  const provider = rawOf(env.subagents.getProvider('fork'))
  const original = provider.prepareContinuable
  const previous = async function (request) {
    return { ...await original.call(this, request), seenByPrevious: true }
  }
  provider.prepareContinuable = previous
  try {
    await activate(env.subagents, { provider: 'fork' })
    assert.equal(env.subagents.calls.at(-1).prepared.seenByPrevious, true)
    assert.equal(env.subagents.calls.at(-1).prepared.seed.at(-1).data.model, 'provider-wrapper-model')
    await env.fiber.dispose()
    assert.equal(provider.prepareContinuable, previous)
    assert.equal((await provider.prepareContinuable({ sessionId: 'child-1' })).seed.length, 4)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('provider 后装 wrapper 在插件卸载后保留，内部旧 wrapper 退化为透传', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'provider-wrapper-model' } })
  const provider = rawOf(env.subagents.getProvider('fork'))
  try {
    await activate(env.subagents, { provider: 'fork' })
    const ours = provider.prepareContinuable
    const later = async function (request) {
      return { ...await ours.call(this, request), seenByLater: true }
    }
    provider.prepareContinuable = later
    await env.fiber.dispose()
    assert.equal(provider.prepareContinuable, later, '不能删除后装的 provider wrapper')
    const prepared = await provider.prepareContinuable({ sessionId: 'child-1' })
    assert.equal(prepared.seenByLater, true)
    assert.equal(prepared.seed.length, 4)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('dispose 不覆盖激活前已存在的 wrapper', async () => {
  const ctx = new Context()
  const subagents = new FakeSubagents(ctx)
  new FakeTeams(ctx)
  const original = subagents.startActivation
  const previousWrapper = function (spec) {
    return original.call(this, { ...spec, seenByPrevious: true })
  }
  Object.defineProperty(subagents, 'startActivation', { configurable: true, writable: true, value: previousWrapper })
  store({ provider: 'fixture', model: 'fixture-model' })
  const fiber = await ctx.plugin({ name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config }, CONFIG)
  try {
    assert.notEqual(subagents.startActivation, previousWrapper, '插件应叠加在自己的 wrapper 之外')
    await fiber.dispose()
    assert.equal(own(subagents, 'startActivation').value, previousWrapper, '应还原到激活前的 wrapper')
    await activate(subagents)
    assert.equal(subagents.calls.at(-1)?.spec.seenByPrevious, true)
  } finally {
    await ctx.fiber.dispose()
  }
})

await test('别人在插件之后叠加的 wrapper 不被破坏，且本插件退化为透传', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model' } })
  const raw = env.subagents
  const ours = raw.startActivation
  const laterWrapper = function (spec) {
    return ours.call(this, { ...spec, seenByLater: true })
  }
  Object.defineProperty(raw, 'startActivation', { configurable: true, writable: true, value: laterWrapper })
  try {
    await env.ctx.fiber.dispose()
    assert.equal(own(raw, 'startActivation').value, laterWrapper, '不得删除后装的 wrapper')
    await activate(raw)
    const call = raw.calls.at(-1)
    assert.equal(call.spec.seenByLater, true)
    assert.equal(call.spec.agentOptions, undefined, '卸载后的 wrapper 必须透传，不得继续注入路由')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('update 后使用新配置，不残留旧 wrapper', async () => {
  const env = await boot({ config: { ...CONFIG, provider: 'fixture', model: 'old-model' }, stored: undefined })
  const raw = env.subagents
  try {
    await activate(raw)
    assert.equal(raw.calls.at(-1).spec.agentOptions.model, 'old-model')
    await env.fiber.update({ ...CONFIG, provider: 'fixture', model: 'new-model' })
    await activate(raw, { childId: 'child-2' })
    assert.equal(raw.calls.at(-1).spec.agentOptions.model, 'new-model')
    assert.equal(own(raw, 'startActivation') !== undefined, true, '新实例应安装自己的 wrapper')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('同一 ctx 内 fiber.dispose 后重新挂载：复用同一服务实例，fresh/fork/maxTokens 都取新配置', async () => {
  const env = await boot({ config: { ...CONFIG, provider: 'fixture', model: 'old-model', maxTokens: 128 }, stored: undefined })
  const raw = env.subagents
  try {
    await activate(raw)
    assert.equal(raw.calls.at(-1).spec.agentOptions.model, 'old-model')
    await env.fiber.dispose()
    assert.equal(own(raw, 'startActivation'), undefined, '卸载后应回到原型方法，才有资格验证重挂')

    const remounted = await env.ctx.plugin(
      { name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config },
      { ...CONFIG, provider: 'fixture', model: 'new-model', maxTokens: 256 },
    )
    try {
      assert.equal(env.subagents, raw, '重挂必须共享同一个服务实例')
      assert.ok(own(raw, 'startActivation'), '重挂后 wrapper 应装在同一实例上')
      await activate(raw, { childId: 'child-remount-fresh' })
      const fresh = raw.calls.at(-1)
      assert.equal(fresh.spec.agentOptions.model, 'new-model')
      assert.equal(fresh.spec.agentOptions.maxTokens, 256)
      await activate(raw, { provider: 'fork', childId: 'child-remount-fork' })
      const fork = raw.calls.at(-1)
      assert.equal(fork.spec.agentOptions.model, 'new-model')
      assert.equal(fork.spec.agentOptions.maxTokens, 256)
      assert.equal(fork.prepared.seed.at(-1).data.model, 'new-model')
    } finally {
      await remounted.dispose()
    }
    assert.equal(own(raw, 'startActivation'), undefined, '再次卸载后仍应还原')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('服务代理符号源')
await test('cordis.original 指向宿主原始服务实例，wrapper 装在该实例上', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model' } })
  const raw = env.subagents
  try {
    const proxied = env.ctx.subagents
    assert.notEqual(proxied, raw, 'ctx.subagents 应是可追踪代理')
    const cordisSource = readFileSync(join(scope, 'cordis', 'lib', 'index.js'), 'utf8')
    assert.match(
      cordisSource,
      /original:\s*Symbol\.for\((['"])cordis\.original\1\)/,
      '宿主源码应把 cordis.original 注册为全局符号（Symbol.for 跨副本稳定）',
    )
    assert.equal(Symbol.keyFor(Symbol.for('cordis.original')), 'cordis.original')
    assert.equal(proxied[Symbol.for('cordis.original')], raw, 'Symbol.for("cordis.original") 必须指回原始实例')
    assert.ok(own(raw, 'startActivation'), 'wrapper 应写在原始实例的自有属性上')
    await env.ctx.subagents.startActivation({
      childId: 'child-proxy',
      delivery: 'parent',
      provider: 'spawn',
      label: 'task',
      prompt: [], parent: { role: 'lead' },
    })
    assert.equal(raw.calls.at(-1).spec.agentOptions.model, 'fixture-model', '经代理调用同样命中 wrapper')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('默认参数（真实 resolveChildAgentOptions 合并）')
await test('同模型独立路由：未指定 effort/maxTokens 时清空父会话参数（fresh）', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model' } })
  const lead = { ...parent(), role: 'lead' }
  const before = snapshot(lead)
  try {
    await activate(env.subagents, { parentAgent: lead })
    const result = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.equal(result.provider, 'fixture')
    assert.equal(result.model, 'fixture-model')
    assert.equal(result.reasoningEffort, undefined, 'fresh 不应继承父会话 effort')
    assert.equal(result.maxTokens, undefined, 'fresh 不应继承父会话 maxTokens')
    assert.deepEqual(snapshot(lead), before, '父会话 options/header 不得被改动')
    assert.equal(lead.options.maxTokens, 2048, '父会话 maxTokens 保持原值')
    assert.equal(lead.options.reasoningEffort, 'high', '父会话 effort 保持原值')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('换模型独立路由：未指定 effort/maxTokens 时同样清空（fresh）', async () => {
  const env = await boot({ stored: { provider: 'other-provider', model: 'other-model' } })
  const lead = { ...parent(), role: 'lead' }
  const before = snapshot(lead)
  try {
    await activate(env.subagents, { parentAgent: lead })
    const result = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.equal(result.provider, 'other-provider')
    assert.equal(result.model, 'other-model')
    assert.equal(result.reasoningEffort, undefined)
    assert.equal(result.maxTokens, undefined)
    assert.deepEqual(snapshot(lead), before, '父会话 options/header 不得被改动')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('fork 种子选择与合并选项都给模型默认，不继承父会话参数', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model' } })
  const lead = { ...parent(), role: 'lead' }
  const before = snapshot(lead)
  try {
    await activate(env.subagents, { provider: 'fork', parentAgent: lead })
    const call = env.subagents.calls.at(-1)
    const options = merged(call.spec.agentOptions, lead)
    const choice = selected(call.prepared, options)
    assert.deepEqual([choice.provider, choice.model], ['fixture', 'fixture-model'])
    assert.equal(choice.reasoningEffort, undefined, 'fork 不应继承父会话 effort')
    assert.equal(options.maxTokens, undefined, 'fork 不应继承父会话 maxTokens')
    const seed = call.prepared.seed
    assert.equal(seed.at(-1)?.type, 'model/selection')
    assert.equal(seed.at(-1)?.seq, seed.length - 1)
    assert.deepEqual(snapshot(lead), before, '父会话 options/header 不得被改动')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('路由显式指定 effort/maxTokens 时保留，fresh/fork 一致', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low', maxTokens: 96 } })
  const lead = { ...parent(), role: 'lead' }
  const before = snapshot(lead)
  try {
    await activate(env.subagents, { parentAgent: lead })
    const freshOptions = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.equal(freshOptions.reasoningEffort, 'low')
    assert.equal(freshOptions.maxTokens, 96)
    await activate(env.subagents, { provider: 'fork', childId: 'child-fork', parentAgent: lead })
    const fork = env.subagents.calls.at(-1)
    const forkOptions = merged(fork.spec.agentOptions, lead)
    const choice = selected(fork.prepared, forkOptions)
    assert.equal(forkOptions.maxTokens, 96)
    assert.equal(choice.reasoningEffort, 'low')
    assert.equal(fork.prepared.seed.at(-1).data.reasoningEffort, 'low')
    assert.deepEqual(snapshot(lead), before, '父会话 options/header 不得被改动')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('普通子代理默认参数（真实宿主合并语义，fresh/fork 一致）')
const plainLead = () => ({ ...parent(), role: 'lead' })
const plainActivate = (subagents, { provider = 'spawn', agentOptions, parentAgent } = {}) =>
  subagents.startActivation({
    provider,
    delivery: 'parent',
    label: 'plain',
    signal: new AbortController().signal,
    prompt: [], parent: parentAgent ?? plainLead(), ...(agentOptions === undefined ? {} : { agentOptions }),
  })
const selectionOf = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify({ provider: value.provider, model: value.model, reasoningEffort: value.reasoningEffort }))

await test('同路由无显式选择：fresh 与 fork 都清空父 effort/maxTokens', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'fixture-model' }, stored: undefined })
  const lead = plainLead()
  try {
    await plainActivate(env.subagents, { parentAgent: lead })
    const freshOptions = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.equal(freshOptions.reasoningEffort, undefined, 'fresh 不继承父 effort')
    assert.equal(freshOptions.maxTokens, undefined, 'fresh 不继承父 maxTokens')
    assert.deepEqual(selectionOf(freshOptions), { provider: 'fixture', model: 'fixture-model' })

    await plainActivate(env.subagents, { provider: 'fork', parentAgent: lead })
    const fork = env.subagents.calls.at(-1)
    const forkOptions = merged(fork.spec.agentOptions, lead)
    const forkChoice = selected(fork.prepared, forkOptions)
    assert.deepEqual(selectionOf(forkChoice), selectionOf(freshOptions), 'fork 选择必须与 fresh 一致')
    assert.equal(forkOptions.maxTokens, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('effort-only 显式：模型沿用父会话，effort 生效，fresh/fork 一致', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'fixture-model' }, stored: undefined })
  const lead = plainLead()
  try {
    await plainActivate(env.subagents, { parentAgent: lead, agentOptions: { reasoningEffort: 'low' } })
    const freshOptions = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.deepEqual(selectionOf(freshOptions), { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low' })

    await plainActivate(env.subagents, { provider: 'fork', parentAgent: lead, agentOptions: { reasoningEffort: 'low' } })
    const fork = env.subagents.calls.at(-1)
    const forkChoice = selected(fork.prepared, merged(fork.spec.agentOptions, lead))
    assert.deepEqual(selectionOf(forkChoice), selectionOf(freshOptions))
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('partial 显式字段（只有 provider）：model 继承父会话，effort 走模型默认', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'fixture-model' }, stored: undefined })
  const lead = plainLead()
  try {
    await plainActivate(env.subagents, { parentAgent: lead, agentOptions: { provider: 'only-provider' } })
    const freshOptions = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.deepEqual(selectionOf(freshOptions), { provider: 'only-provider', model: 'fixture-model' })

    await plainActivate(env.subagents, { provider: 'fork', parentAgent: lead, agentOptions: { provider: 'only-provider' } })
    const fork = env.subagents.calls.at(-1)
    const forkChoice = selected(fork.prepared, merged(fork.spec.agentOptions, lead))
    assert.deepEqual(selectionOf(forkChoice), selectionOf(freshOptions))
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('显式 provider/model/effort：fresh/fork 用同一套显式选择', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'fixture-model' }, stored: undefined })
  const lead = plainLead()
  const explicit = { provider: 'explicit-provider', model: 'explicit-model', reasoningEffort: 'max' }
  try {
    await plainActivate(env.subagents, { parentAgent: lead, agentOptions: explicit })
    const freshOptions = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.deepEqual(selectionOf(freshOptions), explicit)
    await plainActivate(env.subagents, { provider: 'fork', parentAgent: lead, agentOptions: explicit })
    const fork = env.subagents.calls.at(-1)
    const forkChoice = selected(fork.prepared, merged(fork.spec.agentOptions, lead))
    assert.deepEqual(selectionOf(forkChoice), explicit)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('maxTokens-only：仍套用共享路由并保留预算（fresh/fork 一致）', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'other-provider', model: 'other-model' }, stored: undefined })
  const lead = plainLead()
  try {
    await plainActivate(env.subagents, { parentAgent: lead, agentOptions: { maxTokens: 64 } })
    const freshOptions = merged(env.subagents.calls.at(-1).spec.agentOptions, lead)
    assert.deepEqual(selectionOf(freshOptions), { provider: 'other-provider', model: 'other-model' }, '仅给预算不得绕过共享模型')
    assert.equal(freshOptions.maxTokens, 64)

    await plainActivate(env.subagents, { provider: 'fork', parentAgent: lead, agentOptions: { maxTokens: 64 } })
    const fork = env.subagents.calls.at(-1)
    const forkOptions = merged(fork.spec.agentOptions, lead)
    assert.equal(forkOptions.maxTokens, 64)
    assert.deepEqual(selectionOf(selected(fork.prepared, forkOptions)), selectionOf(freshOptions))
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('路由 maxTokens 传给宿主，fork 选项同样携带', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true, provider: 'fixture', model: 'fixture-model', maxTokens: 96 }, stored: undefined })
  const lead = plainLead()
  try {
    await plainActivate(env.subagents, { provider: 'fork', parentAgent: lead })
    const fork = env.subagents.calls.at(-1)
    const options = merged(fork.spec.agentOptions, lead)
    assert.equal(options.maxTokens, 96, '路由 maxTokens 覆盖父值')
    const choice = selected(fork.prepared, options)
    assert.deepEqual([choice.provider, choice.model], ['fixture', 'fixture-model'])
    assert.equal(choice.reasoningEffort, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('原有语义不回退')
await test('空配置 = 跟随主对话，不注入任何参数', async () => {
  const env = await boot({ stored: {} })
  try {
    await activate(env.subagents)
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    await activate(env.subagents, { provider: 'fork', childId: 'child-fork' })
    const call = env.subagents.calls.at(-1)
    assert.equal(call.spec.agentOptions, undefined)
    assert.equal(call.prepared.seed.length, 4, 'fork 种子原样透传')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('非团队父 agent 与无 childId 的普通委派不注入', async () => {
  const env = await boot({ stored: { provider: 'fixture', model: 'fixture-model' } })
  try {
    await activate(env.subagents, { role: 'teammate' })
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined)
    await env.subagents.startActivation({ provider: 'fork', label: 'lead-fork', delivery: 'parent', prompt: [], parent: { role: 'lead' } })
    const call = env.subagents.calls.at(-1)
    assert.equal(call.spec.agentOptions, undefined)
    assert.equal(call.prepared.seed.length, 4)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
