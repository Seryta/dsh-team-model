/**
 * Activation integration contract against the installed DSH runtime.
 *
 * Real: SubagentRuntime.startActivation, its private manager, official spawn/fork
 * providers, descriptor/catalog folds, AgentModel and model-selection projection.
 * Boundary doubles: Agent factory/inbox, in-memory persistence, directory service.
 * No fake subagent service, copied option merge, model requests or online services.
 * Run in the managed container: DSH_RUNTIME=<installed dsh> node scripts/test-activation-contract.mjs
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const here = dirname(new URL(import.meta.url).pathname)
function resolveScope() {
  const runtime = process.env.DSH_RUNTIME
  const candidates = runtime ? [join(runtime, 'node_modules', '@deepseek-ai'), join(runtime, '@deepseek-ai')] : []
  candidates.push(join(here, '..', 'node_modules', '@deepseek-ai'))
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'dsh-subagent', 'lib', 'index.js'))) return candidate
  }
  return dirname(dirname(createRequire(join(here, 'fixture.cjs')).resolve('@deepseek-ai/dsh-subagent/package.json')))
}
const scope = resolveScope()
const load = (name, file = 'lib/index.js') => import(pathToFileURL(join(scope, name, file)).href)
const { Context, Service } = await load('cordis')
const { SubagentRuntime, foldSubagentDescriptor } = await load('dsh-subagent')
const { AgentModel, modelSelectionProjectionDefinition: modelFold } = await load('dsh-agent', 'lib/types/model-selection.js')
const spawn = await load('dsh-subagent-spawn-in-process')
const fork = await load('dsh-subagent-fork-in-process')
const home = mkdtempSync(join(tmpdir(), 'dtm-activation-contract-'))
process.env.DSH_HOME = home
const store = join(home, 'dsh-team-model.json')
const plugin = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)
const CONFIG = { provider: '', model: '', reasoningEffort: '', maxTokens: 0, includeSubagents: false, defaultTeamEnabled: false }
const PARENT = { provider: 'parent-provider', model: 'parent-model', reasoningEffort: 'high' }
const ROUTE = { provider: 'child-provider', model: 'child-model', reasoningEffort: 'low' }
const selection = ({ provider, model, reasoningEffort }) => ({ provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
const clone = value => structuredClone(value)

function fold(definition, session) {
  return session.events.reduce((state, event) => definition.apply(state, event), definition.init(session.header, session.inheritedEventCount))
}

/** Only storage is synthetic: every registered projection runs its real fold. */
class MemoryProjections extends Service {
  definitions = new Map()
  constructor(ctx) { super(ctx, 'sessionProjections') }
  async register(definition) {
    this.definitions.set(definition.key, definition)
    return { stateOf: session => fold(definition, session) }
  }
  views(session) {
    return Object.fromEntries([...this.definitions].map(([key, definition]) => {
      const state = fold(definition, session)
      return [key, definition.wire?.view ? definition.wire.view(state) : state]
    }))
  }
}
class BoundaryService extends Service {
  constructor(ctx, name, members) { super(ctx, name); Object.assign(this, members) }
}

function memorySession(header, seed = [], inheritedEventCount = 0) {
  const session = {
    header,
    inheritedEventCount,
    events: clone(seed),
    get seq() { return this.events.length },
    append(type, data) {
      const event = { type, seq: this.events.length, time: Date.now(), data: clone(data) }
      this.events.push(event)
      return event
    },
    snapshotEvents(offset = 0) { return this.events.slice(offset) },
    // 0.3 管理器通过父 Session 的 readEvents() 选取 fork 前缀；契约测试用内存日志实现。
    readEvents(from = 0, to = this.events.length) { return this.events.slice(Number(from), Number(to)) },
    isOwnSeq(seq) { return seq >= this.inheritedEventCount },
    requestHeader() { return this.events.findLast(event => event.type === 'request/header')?.data.header },
  }
  return session
}

async function boot({ stored = { ...ROUTE, includeSubagents: true }, completed = true } = {}) {
  writeFileSync(store, JSON.stringify(stored))
  const ctx = new Context()
  const projections = new MemoryProjections(ctx)
  // 0.3 冷恢复从 modelSelection 投影的 next 取路由；真实宿主由 agent-loop 注册，
  // 契约测试把同一份官方定义挂进内存投影服务。
  await projections.register(modelFold)
  const live = new Map()
  const persisted = new Map()
  const creations = []
  const resumes = []
  const handles = []
  new BoundaryService(ctx, 'workingDirectory', {
    ensure: async agent => agent.session.header.cwd,
    set: async (agent, cwd) => { agent.cwd = cwd },
  })
  new BoundaryService(ctx, 'systemPrompt', {
    context() {}, section() {}, getContextOrder: () => 0, getSectionOrder: () => 0,
  })
  new BoundaryService(ctx, 'sessionPersistence', {
    stat: async id => persisted.has(id) ? { id } : undefined,
  })
  new BoundaryService(ctx, 'sessions', {
    get: id => live.get(id)?.session,
    flush: async () => {},
  })
  new BoundaryService(ctx, 'sessionQuery', {
    observeSession: async id => {
      const session = persisted.get(id)
      assert.ok(session, `fixture session ${id} exists`)
      return {
        header: clone(session.header), events: clone(session.events), inheritedEventCount: session.inheritedEventCount,
        projections: { values: projections.views(session) }, [Symbol.dispose]() {},
      }
    },
  })
  // 0.3 管理器在创建带路由的子会话前校验模型配置；这里只隔离适配器校验，不发请求。
  new BoundaryService(ctx, 'llm', {
    resolveCallConfig: async () => ({}),
  })
  // The factory is the observable boundary. It receives the manager's real
  // merged options and seed; it does not merge options or inject model events.
  function makeAgent(id, session, options) {
    const childScope = ctx.plugin(function fixtureAgent() {})
    const agent = {
      id, ctx: childScope.ctx, session, options: { ...options }, status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      whenIdle: async () => {},
      followup(message) { this.inbox.nextTurn.push(message) },
      steer(message) { this.inbox.nextStep.push(message) },
      inject() {},
      cancel() { this.inbox.nextTurn.length = 0; this.inbox.nextStep.length = 0 },
      runMaintenance: operation => operation(),
    }
    agent.model = new AgentModel(() => fold(modelFold, session), session, agent.options)
    return { agent, childScope }
  }
  const agents = new BoundaryService(ctx, 'agents', {
    get: id => live.get(id), list: () => [...live.values()],
    create: async request => {
      const session = memorySession({ version: 4, id: request.sessionId, createdAt: Date.now(), ...request.meta }, request.seed, request.inheritedEventCount)
      const { agent, childScope } = makeAgent(request.sessionId, session, request.agentOptions)
      persisted.set(agent.id, session)
      await request.setup(agent.ctx, agent)
      live.set(agent.id, agent)
      creations.push({ request, agent })
      const handle = { agent, dispose: async () => { live.delete(agent.id); await childScope.dispose() } }
      handles.push(handle)
      return handle
    },
    resume: async request => {
      const session = persisted.get(request.resumeSessionId)
      assert.ok(session, 'cold resume reads the persisted child session')
      const { agent, childScope } = makeAgent(request.resumeSessionId, session, request.agentOptions)
      await request.setup(agent.ctx, agent)
      live.set(agent.id, agent)
      resumes.push({ request, agent })
      const handle = { agent, dispose: async () => { live.delete(agent.id); await childScope.dispose() } }
      handles.push(handle)
      return handle
    },
  })
  const parentSession = memorySession({ version: 4, id: `parent-${randomUUID()}`, createdAt: Date.now(), cwd: home })
  parentSession.append('model/selection', PARENT)
  parentSession.append('request/header', { header: { config: { ...PARENT, maxTokens: 4096 } } })
  if (completed) parentSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const { agent: parent, childScope: parentScope } = makeAgent(parentSession.header.id, parentSession, { ...PARENT, maxTokens: 4096 })
  live.set(parent.id, parent)
  persisted.set(parent.id, parentSession)
  new BoundaryService(ctx, 'agentTeams', {
    membership: agent => agent === parent ? { role: 'lead' } : { role: 'teammate' },
  })
  const runtimeFiber = await ctx.plugin(SubagentRuntime, { maxDepth: 2, maxActiveSubagents: 8 })
  assert.ok(ctx.subagents instanceof SubagentRuntime, 'mount the installed runtime, not a fake subagent service')
  assert.equal(typeof ctx.subagents.prepareContinuable, 'undefined', 'current host prepares through the provider')
  await ctx.plugin(spawn, { providerName: 'spawn' })
  await ctx.plugin(fork, { providerName: 'fork' })
  await ctx.plugin({ name: plugin.name, inject: plugin.inject, Config: plugin.Config, apply: plugin.apply }, CONFIG)
  const activations = []
  return {
    ctx, parent, persisted, creations, resumes,
    async start(provider, { team = false, agentOptions, delivery = 'parent' } = {}) {
      const activation = await ctx.subagents.startActivation({
        provider, parent, prompt: [{ type: 'text', text: 'fixture task' }], label: 'activation contract',
        delivery, signal: new AbortController().signal,
        ...(team ? { childId: randomUUID() } : {}),
        ...(agentOptions === undefined ? {} : { agentOptions }),
      })
      activations.push(activation)
      return { activation, provider, ...creations.at(-1) }
    },
    async dispose() {
      for (const activation of activations) await activation.dispose()
      await runtimeFiber.dispose()
      for (const handle of handles) await handle.dispose()
      live.delete(parent.id)
      await parentScope.dispose()
      await ctx.fiber.dispose()
    },
  }
}

function assertRoute(created, expected, { inherited = false } = {}) {
  assert.deepEqual(selection(created.request.agentOptions), expected, 'real manager must pass route to agents.create')
  const own = created.agent.session.events.slice(created.agent.session.inheritedEventCount)
  // 0.3 的 subagent descriptor 只保留 mode/provider/label；路由改由继承前缀之后的
  // model/selection 事件持久化，冷恢复读的也是它。
  const routeEvent = own.filter(event => event.type === 'model/selection').at(-1)
  assert.deepEqual(selection(routeEvent?.data ?? {}), expected,
    'manager-written model/selection must persist the route used for cold restore')
  const descriptor = foldSubagentDescriptor(own)
  assert.equal(descriptor?.provider, created.provider, 'descriptor records the backend that owns the child')
  assert.deepEqual(created.agent.model.current(), expected, 'real AgentModel projection must select the child route over inherited history')
  if (inherited) {
    assert.ok(created.request.inheritedEventCount > 0, 'this case must actually contain a completed parent prefix')
    assert.ok(created.agent.session.events.some(event => event.type === 'request/header' && event.data.header.config.model === PARENT.model),
      'the parent header remains in the fork, so an options-only fix cannot pass')
  }
}

let failures = 0
async function test(name, options, check) {
  let env
  try {
    env = await boot(options)
    await check(env)
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures++
    console.error(`  FAIL ${name} — ${error?.stack ?? error}`)
  } finally {
    if (env) {
      try { await env.dispose() } catch (error) { failures++; console.error(`  FAIL teardown ${name} — ${error?.stack ?? error}`) }
    }
  }
}

try {
  console.log('真实 SubagentRuntime → manager → 官方 provider → agents.create / model-selection / AgentModel')
  await test('普通 spawn 覆盖创建参数和模型选择', {}, async env => {
    assertRoute(await env.start('spawn'), ROUTE)
  })
  await test('普通 fork 覆盖真实继承历史投影', {}, async env => {
    assertRoute(await env.start('fork'), ROUTE, { inherited: true })
  })
  await test('普通 fork 无已完成回合时仍覆盖创建参数', { completed: false }, async env => {
    const created = await env.start('fork')
    assertRoute(created, ROUTE)
    // 0.3 对没有已完成回合的 fork 直接 agents.create，不传 inheritedEventCount（而非传 0）。
    assert.equal(created.request.inheritedEventCount ?? 0, 0)
  })
  for (const provider of ['spawn', 'fork']) {
    await test(`团队 ${provider} 在普通子代理开关关闭时仍使用队友路由`, { stored: ROUTE }, async env => {
      assertRoute(await env.start(provider, { team: true }), ROUTE, { inherited: provider === 'fork' })
    })
    await test(`普通 ${provider} 显式路由优先且遗漏 effort 不继承`, {}, async env => {
      const explicit = { provider: 'explicit-provider', model: 'explicit-model' }
      assertRoute(await env.start(provider, { agentOptions: explicit }), explicit, { inherited: provider === 'fork' })
    })
    await test(`普通 ${provider} 关闭开关时继承主会话`, { stored: ROUTE }, async env => {
      assertRoute(await env.start(provider), PARENT, { inherited: provider === 'fork' })
    })
    await test(`普通 ${provider} 模型默认清空父 effort 和预算`, { stored: { provider: ROUTE.provider, model: ROUTE.model, includeSubagents: true } }, async env => {
      const created = await env.start(provider)
      assertRoute(created, { provider: ROUTE.provider, model: ROUTE.model }, { inherited: provider === 'fork' })
      assert.equal(created.request.agentOptions.reasoningEffort, undefined)
      assert.equal(created.request.agentOptions.maxTokens, undefined)
    })
  }
  await test('caller workflow 不纳入普通子代理覆盖范围', {}, async env => {
    assertRoute(await env.start('fork', { delivery: 'caller' }), PARENT, { inherited: true })
  })
  await test('真实 cold restore 从持久化选择恢复原路由，忽略新父路由和新配置', {}, async env => {
    const created = await env.start('fork')
    assertRoute(created, ROUTE, { inherited: true })
    await created.activation.dispose()
    const before = readFileSync(store, 'utf8')
    env.parent.options.provider = 'changed-parent'
    env.parent.options.model = 'changed-parent-model'
    env.parent.session.append('request/header', { header: { config: { provider: 'changed-parent', model: 'changed-parent-model' } } })
    writeFileSync(store, JSON.stringify({ provider: 'new-config', model: 'new-config-model', includeSubagents: true }))
    await env.ctx.subagents.sendMessage(env.parent, created.agent.id, [{ type: 'text', text: 'continue' }], { signal: new AbortController().signal })
    assert.equal(env.resumes.length, 1, 'real manager must take agents.resume, not create again')
    const restored = env.resumes[0]
    // 0.3 的新 descriptor 只保留身份字段；冷恢复的路由来自持久化的 model/selection 投影，
    // 而不是 agents.resume 的 agentOptions。
    assert.deepEqual(restored.agent.model.current(), ROUTE, 'persisted fork projection still resolves the original child route')
    assert.equal(restored.request.agentOptions.maxTokens, undefined, 'single activation budget does not survive cold restore')
    writeFileSync(store, before)
  })
} finally {
  // This directory is created by this process and never contains user data.
  assert.equal(dirname(resolve(home)), resolve(tmpdir()))
  assert.ok(home.split('/').at(-1).startsWith('dtm-activation-contract-'))
  rmSync(home, { recursive: true, force: true })
}
if (failures > 0) process.exitCode = 1
else console.log('activation contract: all cases passed')
