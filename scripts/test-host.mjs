/**
 * Host 路由回归测试（真实 Cordis Context + 假服务）。
 *
 * 覆盖 task-1 的 Host 侧四项修复：
 *   1. 六个 /team-model/api/* 路由先复用宿主鉴权（0.3 `connection.admit` / 0.2
 *      `connection.requestRejection`），并且只接受 owner principal；
 *      无 connection 服务时失败关闭。
 *   2. 生效配置与 /state 同源：文件不存在 = 插件 Config；`{}` = 跟随主对话；
 *      无效文件 = 明确诊断且不覆写路由。
 *   3. 配置写入仍做语义校验，且鉴权在读取请求体之前。
 *   4. 插件卸载时路由释放（生命周期方法见 test-runtime.mjs）。
 *
 * 运行：node scripts/test-host.mjs
 * 依赖：宿主运行时由 DSH_RUNTIME 指定（dsh 包目录或其 node_modules），
 *       未指定时尝试从仓库 node_modules 解析 @deepseek-ai/cordis。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    const require = createRequire(join(here, 'noop.js'))
    const resolved = require.resolve('@deepseek-ai/cordis/package.json')
    return dirname(dirname(resolved))
  } catch {
    throw new Error('找不到 @deepseek-ai/cordis：请设置 DSH_RUNTIME 指向 dsh 包目录或含 @deepseek-ai/* 的 node_modules')
  }
}

const scope = resolveScope()
const { Context, Service } = await import(pathToFileURL(join(scope, 'cordis', 'lib', 'index.js')).href)

const home = mkdtempSync(join(tmpdir(), 'dtm-host-'))
process.env.DSH_HOME = home
const STORE = join(home, 'dsh-team-model.json')
const plugin = await import(pathToFileURL(join(here, '..', 'lib', 'index.js')).href)

const BASE = '/team-model/api'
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

/** 假子代理服务：与宿主同形，先 prepareContinuable 再记录创建参数。 */
class FakeSubagents extends Service {
  constructor(ctx) {
    super(ctx, 'subagents')
    this.calls = []
    this.providers = new Map([
      ['spawn', { name: 'spawn', capabilities: { agentOptions: true }, prepareContinuable: async () => ({}) }],
      ['fork', { name: 'fork', capabilities: { agentOptions: true }, prepareContinuable: async () => ({ seed: this.seed.map((event) => ({ ...event })) }) }],
    ])
    this.seed = [
      { type: 'model/selection', seq: 1, time: 2, data: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } },
      { type: 'request/header', seq: 2, time: 3, data: { header: { config: { provider: 'lead-provider', model: 'lead-model', reasoningEffort: 'high' } } } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
  }

  async startActivation(spec) {
    const provider = this.getProvider(spec.provider)
    const prepared = await provider.prepareContinuable({ sessionId: spec.childId, parent: spec.parent, cwd: '/' })
    this.calls.push({ spec, prepared })
    return { childId: spec.childId, messageId: 'message-1' }
  }

  getProvider(name) {
    return this.providers.get(name)
  }

  /** 与宿主同形的根/后代判定：假 agent 带 parentId 时视为后代。 */
  rootOf(agent) {
    return agent?.parentId === undefined ? agent : { id: agent.parentId }
  }
}

class FakeTeams extends Service {
  constructor(ctx) {
    super(ctx, 'agentTeams')
    /** 已启用团队模式的会话 id。 */
    this.enabled = new Set()
    /** 每次 setEnabled 的记录，供默认团队偏好断言。 */
    this.calls = []
  }

  membership(agent) {
    return agent?.role === 'lead' ? { role: 'lead' } : { role: 'teammate' }
  }

  isEnabled(agent) {
    return this.enabled.has(agent?.id)
  }

  async setEnabled(agent, enabled, signal) {
    signal?.throwIfAborted?.()
    this.calls.push({ id: agent?.id, enabled })
    if (enabled) this.enabled.add(agent?.id)
    else this.enabled.delete(agent?.id)
  }
}

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.routes = new Map()
  }

  register(route) {
    assert.equal(this.routes.has(route.path), false, `route ${route.path} registered twice`)
    this.routes.set(route.path, route.handler)
    return () => this.routes.delete(route.path)
  }
}

class FakeConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection')
    this.requests = []
    this.rejection = undefined
    /** 默认放行并返回 owner Peer；测试可改成非 owner 主体或拒绝码。 */
    this.peer = { principal: { kind: 'owner' } }
  }

  /** 0.3 HostConnectionHandle：Host/Origin + 凭证校验，返回 Peer 或拒绝码。 */
  admit(request) {
    this.requests.push(request)
    if (this.rejection !== undefined) return { rejection: this.rejection }
    return { peer: this.peer }
  }
}

/** 0.2 旧宿主：只有 requestRejection 状态码，没有 Peer。 */
class FakeLegacyConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection')
    this.requests = []
    this.rejection = undefined
  }

  requestRejection(request) {
    this.requests.push(request)
    return this.rejection
  }
}

class FakeLlm extends Service {
  constructor(ctx, options = {}) {
    super(ctx, 'llm')
    this.calls = []
    /** 模拟“已保存路由引用的模型已下线”：resolveModelInfo 抛错。 */
    this.failRoutes = options.failRoutes === true
    /** 把路由校验挂起，制造「校验 await 期间偏好被并发写」的窗口。 */
    this.routeGate = options.routeGate
  }

  listProviders() {
    this.calls.push(['listProviders'])
    return [{ id: 'fixture', displayName: 'Fixture' }]
  }

  async listModels(provider) {
    this.calls.push(['listModels', provider])
    return [{ id: 'fixture-model', name: 'Fixture model' }]
  }

  async resolveModelInfo(provider, model) {
    this.calls.push(['resolveModelInfo', provider, model])
    if (this.routeGate !== undefined) {
      this.routeGate.started.resolve()
      await this.routeGate.gate.promise
    }
    if (this.failRoutes) throw new Error(`unknown provider ${provider}`)
    return { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
  }
}

/** 手动结算的 promise，用于制造并发窗口。 */
function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function makeResponse() {
  const state = { status: undefined, headers: undefined, text: '' }
  return {
    state,
    writeHead(status, headers) {
      state.status = status
      state.headers = headers
    },
    end(body) {
      state.text = body === undefined ? '' : String(body)
    },
    get json() {
      return state.text === '' ? undefined : JSON.parse(state.text)
    },
  }
}

function makeRequest(path, { method = 'GET', headers = { host: '127.0.0.1:3080' }, body, onRead } = {}) {
  return {
    method,
    url: path,
    headers,
    async *[Symbol.asyncIterator]() {
      onRead?.()
      if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    },
  }
}

async function call(web, path, options = {}) {
  const handler = web.routes.get(path)
  assert.ok(handler, `route ${path} 未注册`)
  const response = makeResponse()
  await handler(makeRequest(path, options), response, options.peer)
  assert.notEqual(response.state.status, undefined, `route ${path} 未写状态码`)
  return response
}

/** 起一个插件实例；store 为 undefined 表示删除文件。 */
async function boot({ config = CONFIG, store, withConnection = true, legacyConnection = false, withTeams = true, rejection, peer, failRouteInfo = false, routeGate } = {}) {
  if (store === undefined) rmSync(STORE, { force: true })
  else writeFileSync(STORE, typeof store === 'string' ? store : JSON.stringify(store) + '\n')
  const ctx = new Context()
  const subagents = new FakeSubagents(ctx)
  const teams = withTeams ? new FakeTeams(ctx) : undefined
  const web = new FakeWebServer(ctx)
  const connection = withConnection
    ? (legacyConnection ? new FakeLegacyConnection(ctx) : new FakeConnection(ctx))
    : undefined
  if (connection !== undefined) connection.rejection = rejection
  if (connection !== undefined && peer !== undefined) connection.peer = peer
  const llm = new FakeLlm(ctx, { failRoutes: failRouteInfo, routeGate })
  const fiber = await ctx.plugin({ name: plugin.name, apply: plugin.apply, inject: plugin.inject, Config: plugin.Config }, config)
  return { ctx, fiber, subagents, teams, web, connection, llm }
}

const spawn = (subagents, provider = 'spawn') =>
  subagents.startActivation({
    childId: provider === 'spawn' ? 'child-fresh' : 'child-fork',
    delivery: 'parent',
    provider,
    label: 'task',
    prompt: [], parent: { role: 'lead' },
  })

const readStore = () => JSON.parse(readFileSync(STORE, 'utf8'))
/** 新会话 / 恢复 / 子代理会话的假 agent：只看 id 与 header.origin。 */
const fakeAgent = (id, origin) => ({ id, session: { header: { id, ...(origin === undefined ? {} : { origin }) } } })
/** 走一次宿主的串行 `agent/created` 派发（真实 announce 还带 scope carrier，监听器未打 scope 时等价）。 */
const announceAgent = (env, agent, source = 'startup', signal) => env.ctx.serial('agent/created', { agent, source, ...(signal === undefined ? {} : { signal }) })
/** 比较路由语义：注入的 agentOptions 会显式写 undefined 来清空父参数，键本身不算差异。 */
const defined = (value) =>
  value === null || value === undefined
    ? null
    : Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
const ROUTES = [`${BASE}/state`, `${BASE}/catalog`, `${BASE}/models`, `${BASE}/config`, `${BASE}/preference`, `${BASE}/presets`]

console.log('鉴权')
await test('六个路由都拒绝未认证请求，且不产生副作用', async () => {
  const env = await boot({ rejection: 401, store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    for (const path of ROUTES) {
      const response = await call(env.web, path, { method: /\/(config|preference)$/u.test(path) ? 'POST' : 'GET', body: {} })
      assert.equal(response.state.status, 401, `${path} 状态码`)
      assert.equal(response.json?.ok, false, `${path} 响应体`)
    }
    assert.equal(env.connection.requests.length, ROUTES.length, '每个请求都经过 connection.admit')
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' }, '配置未被改动')
    assert.deepEqual(env.llm.calls, [], '未触碰模型目录')
    assert.equal(env.subagents.calls.length, 0)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('403 原样透传', async () => {
  const env = await boot({ rejection: 403 })
  try {
    const response = await call(env.web, `${BASE}/state`)
    assert.equal(response.state.status, 403)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('503 原样透传', async () => {
  const env = await boot({ rejection: 503 })
  try {
    const response = await call(env.web, `${BASE}/state`)
    assert.equal(response.state.status, 503)
    assert.equal(response.json?.error, 'connection-unavailable')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('admit 返回非 owner Peer：拒绝且不触碰配置', async () => {
  const env = await boot({ peer: { principal: { kind: 'remote' } }, store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    for (const path of ROUTES) {
      const response = await call(env.web, path, { method: /\/(config|preference)$/u.test(path) ? 'POST' : 'GET', body: {} })
      assert.equal(response.state.status, 403, `${path} 非 owner 必须拒绝`)
    }
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('宿主传入的非 owner Peer：拒绝且不重复 admit', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/state`, { peer: { principal: { kind: 'remote' } } })
    assert.equal(response.state.status, 403)
    assert.equal(response.json?.error, 'forbidden')
    assert.equal(env.connection.requests.length, 0, '宿主已准入的 Peer 不应再走一遍 admit')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('宿主传入的 owner Peer：放行且不重复 admit', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/state`, { peer: { principal: { kind: 'owner' } } })
    assert.equal(response.state.status, 200)
    assert.equal(env.connection.requests.length, 0)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('0.2 只有 requestRejection 的 connection 仍兼容', async () => {
  const env = await boot({ legacyConnection: true, rejection: 401, store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/state`)
    assert.equal(response.state.status, 401)
    assert.equal(env.connection.requests.length, 1)
    env.connection.rejection = undefined
    const allowed = await call(env.web, `${BASE}/state`)
    assert.equal(allowed.state.status, 200)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('无 connection 服务时失败关闭', async () => {
  const env = await boot({ withConnection: false, store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    for (const path of ROUTES) {
      const response = await call(env.web, path, { method: /\/(config|preference)$/u.test(path) ? 'POST' : 'GET', body: {} })
      assert.ok(response.state.status >= 400, `${path} 应失败关闭，实际 ${response.state.status}`)
      assert.equal(response.json?.ok, false)
    }
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('未认证的写请求不读取请求体', async () => {
  const env = await boot({ rejection: 401, store: { provider: 'fixture', model: 'fixture-model' } })
  let read = false
  try {
    const response = await call(env.web, `${BASE}/config`, { method: 'POST', body: {}, onRead: () => { read = true } })
    assert.equal(response.state.status, 401)
    assert.equal(read, false, '鉴权应发生在读取请求体之前')
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('未认证的偏好写请求同样不读取请求体', async () => {
  const env = await boot({ rejection: 401 })
  let read = false
  try {
    const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true }, onRead: () => { read = true } })
    assert.equal(response.state.status, 401)
    assert.equal(read, false)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('已认证请求正常抵达 handler', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/state`)
    assert.equal(response.state.status, 200)
    assert.deepEqual(response.json.route, { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('配置来源与 /state 同源')
for (const scenario of [
  {
    name: '文件不存在 → 插件 Config',
    config: { ...CONFIG, provider: 'config-provider', model: 'config-model', maxTokens: 64 },
    store: undefined,
    route: { provider: 'config-provider', model: 'config-model', maxTokens: 64 },
    source: 'config',
    file: 'absent',
  },
  {
    name: '显式空对象 → 跟随主对话',
    config: { ...CONFIG, provider: 'config-provider', model: 'config-model' },
    store: {},
    route: null,
    source: 'inherit',
    file: 'present',
  },
  {
    name: '有效文件 → 文件优先',
    config: { ...CONFIG, provider: 'config-provider', model: 'config-model' },
    store: { provider: 'file-provider', model: 'file-model', reasoningEffort: 'low' },
    route: { provider: 'file-provider', model: 'file-model', reasoningEffort: 'low' },
    source: 'store',
    file: 'present',
  },
]) {
  await test(scenario.name, async () => {
    const env = await boot({ config: scenario.config, store: scenario.store })
    try {
      const state = await call(env.web, `${BASE}/state`)
      assert.equal(state.state.status, 200)
      assert.deepEqual(state.json.route, scenario.route, '/state 路由')
      assert.equal(state.json.source, scenario.source, '/state 来源')
      assert.equal(state.json.file, scenario.file, '/state 文件状态')
      await spawn(env.subagents)
      assert.deepEqual(defined(env.subagents.calls.at(-1).spec.agentOptions), scenario.route, '出生路由与 /state 同源')
    } finally {
      await env.ctx.fiber.dispose()
    }
  })
}

await test('无效文件：明确诊断、不覆写，且 /state 与出生路由一致', async () => {
  const env = await boot({ store: '{ not json', config: { ...CONFIG, provider: 'config-provider', model: 'config-model' } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.state.status, 200)
    assert.equal(state.json.source, 'invalid')
    assert.equal(state.json.file, 'invalid')
    assert.equal(typeof state.json.diagnostic, 'string')
    assert.notEqual(state.json.diagnostic.length, 0)
    assert.equal(state.json.route, null)
    await spawn(env.subagents)
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined, '无效配置不覆写路由')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('无效路由字段（provider 有、model 空）同样诊断', async () => {
  const env = await boot({ store: { provider: 'only-provider' } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.source, 'invalid')
    assert.match(state.json.diagnostic, /provider/)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('非对象 JSON 内容（null/数组/数字/字符串）判为 invalid 而非静默继承', async () => {
  for (const content of ['null', '[]', '42', '"text"', 'true']) {
    const env = await boot({ store: content })
    try {
      const state = await call(env.web, `${BASE}/state`)
      assert.equal(state.json.source, 'invalid', `内容 ${content} 的来源`)
      assert.equal(state.json.file, 'invalid', `内容 ${content} 的文件状态`)
      assert.equal(typeof state.json.diagnostic, 'string', `内容 ${content} 的诊段`)
      assert.equal(state.json.route, null)
      await spawn(env.subagents)
      assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined, `内容 ${content} 不应覆写路由`)
    } finally {
      await env.ctx.fiber.dispose()
    }
  }
})

await test('修复后的文件立刻生效（无陈旧缓存）', async () => {
  const env = await boot({ store: '{ broken' })
  try {
    assert.equal((await call(env.web, `${BASE}/state`)).json.source, 'invalid')
    writeFileSync(STORE, JSON.stringify({ provider: 'fixture', model: 'fixture-model' }) + '\n')
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.source, 'store')
    assert.deepEqual(state.json.route, { provider: 'fixture', model: 'fixture-model' })
    await spawn(env.subagents)
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions.model, 'fixture-model')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('未指定的 effort/maxTokens 以显式 undefined 注入（宿主会先继承父参数）', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    await spawn(env.subagents)
    const options = env.subagents.calls.at(-1).spec.agentOptions
    assert.equal('reasoningEffort' in options, true)
    assert.equal(options.reasoningEffort, undefined)
    assert.equal('maxTokens' in options, true)
    assert.equal(options.maxTokens, undefined)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('includeSubagents 范围偏好')
await test('文件不存在：范围取插件 Config，route 仍是纯路由', async () => {
  const env = await boot({ config: { ...CONFIG, provider: 'config-provider', model: 'config-model', includeSubagents: true }, store: undefined })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.includeSubagents, true)
    assert.equal(state.json.source, 'config')
    assert.deepEqual(state.json.route, { provider: 'config-provider', model: 'config-model' })
    assert.equal('includeSubagents' in state.json.route, false, 'route 不得混入范围字段')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('旧文件没有 includeSubagents：范围 false，Config 不覆盖文件', async () => {
  const env = await boot({ config: { ...CONFIG, includeSubagents: true }, store: { provider: 'file-provider', model: 'file-model' } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.includeSubagents, false)
    assert.equal(state.json.source, 'store')
    await spawn(env.subagents)
    const options = env.subagents.calls.at(-1).spec.agentOptions
    assert.equal(options.provider, 'file-provider')
    assert.equal('reasoningEffort' in options, true)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('只有范围没有路由：route=null、范围保留', async () => {
  const env = await boot({ store: { includeSubagents: true } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.includeSubagents, true)
    assert.equal(state.json.route, null)
    assert.equal(state.json.source, 'inherit')
    assert.equal(state.json.file, 'present')
    await spawn(env.subagents)
    assert.equal(env.subagents.calls.at(-1).spec.agentOptions, undefined, '无路由不覆写')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('文件里的 includeSubagents 非布尔：invalid + 范围 false + 诊断', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', includeSubagents: 'yes' } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.source, 'invalid')
    assert.equal(state.json.includeSubagents, false)
    assert.equal(state.json.route, null)
    assert.match(state.json.diagnostic, /includeSubagents/)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST 持久化 includeSubagents:true（与路由并存）', async () => {
  const env = await boot({ store: {} })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', includeSubagents: true },
    })
    assert.equal(response.state.status, 200)
    assert.equal(response.json.includeSubagents, true)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', includeSubagents: true })
    assert.equal((await call(env.web, `${BASE}/state`)).json.includeSubagents, true)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST 未带 includeSubagents：保留当前值', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', includeSubagents: true } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low' },
    })
    assert.equal(response.state.status, 200)
    assert.equal(response.json.includeSubagents, true)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low', includeSubagents: true })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST 显式 includeSubagents:false：移除键、状态回到 false', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', includeSubagents: true } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', includeSubagents: false },
    })
    assert.equal(response.state.status, 200)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
    assert.equal((await call(env.web, `${BASE}/state`)).json.includeSubagents, false)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST includeSubagents 非布尔：400 且不改文件', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', includeSubagents: 'yes' },
    })
    assert.equal(response.state.status, 400)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('跟随主对话：清路由但保留范围（{includeSubagents:true}）', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', includeSubagents: true } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: '', model: '', includeSubagents: true },
    })
    assert.equal(response.state.status, 200)
    assert.equal(response.json.route, null)
    assert.equal(response.json.includeSubagents, true)
    assert.deepEqual(readStore(), { includeSubagents: true })
    assert.equal((await call(env.web, `${BASE}/state`)).json.source, 'inherit')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('跟随主对话 + 范围 false：写入空对象', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', includeSubagents: true } })
  try {
    await call(env.web, `${BASE}/config`, { method: 'POST', body: { provider: '', model: '', includeSubagents: false } })
    assert.deepEqual(readStore(), {})
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('配置写入')
await test('POST 校验并持久化，响应与文件一致', async () => {
  const env = await boot({ store: {} })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high', maxTokens: 128 },
    })
    assert.equal(response.state.status, 200)
    assert.deepEqual(response.json.route, { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high', maxTokens: 128 })
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high', maxTokens: 128 })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('不支持的思考强度拒绝且不改文件', async () => {
  const env = await boot({ store: {} })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'insane' },
    })
    assert.equal(response.state.status, 400)
    assert.deepEqual(readStore(), {})
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('非法 JSON 请求体 → 400，非 POST → 405', async () => {
  const env = await boot({ store: {} })
  try {
    const bad = await call(env.web, `${BASE}/config`, { method: 'POST', body: '{ nope' })
    assert.equal(bad.state.status, 400)
    const wrongMethod = await call(env.web, `${BASE}/config`, { method: 'GET' })
    assert.equal(wrongMethod.state.status, 405)
    assert.deepEqual(readStore(), {})
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('无配置文件时，POST 空路由写入 {} 并回到继承', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/config`, { method: 'POST', body: {} })
    assert.equal(response.state.status, 200)
    assert.deepEqual(readStore(), {})
    assert.equal((await call(env.web, `${BASE}/state`)).json.source, 'inherit')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('新会话默认团队协作')
await test('默认关闭：startup 根会话不写团队选择', async () => {
  const env = await boot({ store: {} })
  try {
    await announceAgent(env, fakeAgent('session-new'))
    assert.deepEqual(env.teams.calls, [], '默认关闭时不得写团队选择')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('偏好打开：全新根会话启用，无法核实的恢复与其它来源跳过', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  try {
    await announceAgent(env, fakeAgent('session-new'))
    assert.equal(env.teams.calls.length, 1, '新会话写一次')
    assert.deepEqual(env.teams.calls[0], { id: 'session-new', enabled: true })
    await announceAgent(env, fakeAgent('session-resume'), 'resume')
    await announceAgent(env, fakeAgent('session-clear'), 'clear')
    await announceAgent(env, fakeAgent('session-compact'), 'compact')
    await announceAgent(env, fakeAgent('session-sub', 'subagent'))
    assert.equal(env.teams.calls.length, 1, '恢复/清除/压缩/子代理都不重新打开团队')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('恢复未开始对话且未选择团队模式的草稿：应用新会话默认值', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  try {
    const agent = fakeAgent('session-reused-draft')
    agent.session.snapshotEvents = () => [
      { type: 'permission/preset', data: { preset: 'workspace-write' } },
      { type: 'session/end-seed', data: {} },
      { type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
    ]
    await announceAgent(env, agent, 'resume')
    assert.deepEqual(env.teams.calls, [{ id: agent.id, enabled: true }], '复用的空白草稿仍属于新对话')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('恢复已有对话或显式团队选择的草稿：保留原选择', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  try {
    for (const events of [
      [{ type: 'turn/start', data: { turn: 1 } }],
      [{ type: 'team/mode', data: { enabled: false } }],
      [{ type: 'team/mode', data: { enabled: true } }],
    ]) {
      for (const source of ['startup', 'resume']) {
        const agent = fakeAgent('session-with-history')
        agent.session.snapshotEvents = () => events
        await announceAgent(env, agent, source)
      }
    }
    assert.deepEqual(env.teams.calls, [], '默认值不得覆盖历史或显式关闭，也不重复保存已有选择')
    for (const source of ['clear', 'compact']) {
      const agent = fakeAgent('session-reset')
      agent.session.snapshotEvents = () => []
      await announceAgent(env, agent, source)
    }
    const child = fakeAgent('session-draft-child', 'subagent')
    child.session.snapshotEvents = () => []
    await announceAgent(env, child, 'resume')
    assert.deepEqual(env.teams.calls, [])
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('Web 新建入口复用存活草稿：默认值生效且 wrapper 可卸载', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  const agent = fakeAgent('session-live-draft')
  agent.session.snapshotEvents = () => []
  class Agents extends Service {
    constructor(ctx) { super(ctx, 'agents') }
    get(id) { return id === agent.id ? agent : undefined }
  }
  class Controller extends Service {
    constructor(ctx) { super(ctx, 'sessionController'); this.calls = [] }
    async create(request) {
      this.calls.push(request)
      if (this.failure !== undefined) throw this.failure
      this.started?.resolve()
      await this.gate?.promise
      return { sessionId: agent.id, agentPreset: 'standard' }
    }
  }
  try {
    new Agents(env.ctx)
    const controller = new Controller(env.ctx)
    // 服务发布触发注入 fiber 的异步 setup；等待同一依赖集合就绪后再模拟 Web 调用。
    await env.ctx.inject(['sessionController', 'agents'], () => {})
    const request = { sessionId: 'requested-id', cwd: '/tmp' }
    const result = await env.ctx.sessionController.create(request)
    assert.equal(result.sessionId, agent.id)
    assert.deepEqual(controller.calls, [request], '原始创建请求只执行一次且不改参数')
    assert.deepEqual(env.teams.calls, [{ id: agent.id, enabled: true }], '跟随创建结果 id，不能用可能被替换的请求 id')
    await env.ctx.sessionController.create(request)
    assert.equal(env.teams.calls.length, 1, '重复复用不重复写选择')
    env.teams.enabled.clear()
    env.teams.setEnabled = async () => { throw new Error('flush failed') }
    assert.deepEqual(await env.ctx.sessionController.create(request), result, '默认团队保存失败不改变创建结果')
    delete env.teams.setEnabled
    const failure = new Error('create failed')
    controller.failure = failure
    const callsBefore = controller.calls.length
    await assert.rejects(env.ctx.sessionController.create(request), error => error === failure)
    assert.equal(controller.calls.length, callsBefore + 1, '创建异常原样传播，不重试创建')
    controller.failure = undefined
    controller.started = deferred()
    controller.gate = deferred()
    const pending = env.ctx.sessionController.create(request)
    await controller.started.promise
    await env.fiber.dispose()
    controller.gate.resolve()
    assert.deepEqual(await pending, result)
    assert.equal(env.teams.calls.length, 1, '创建等待期间卸载，结算后不得再改团队模式')
    await env.ctx.sessionController.create(request)
    assert.equal(env.teams.calls.length, 1, '卸载后创建入口恢复透传')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('偏好来自插件 Config（配置文件不存在时）', async () => {
  const env = await boot({ config: { ...CONFIG, defaultTeamEnabled: true }, store: undefined })
  try {
    await announceAgent(env, fakeAgent('session-config'))
    assert.deepEqual(env.teams.calls, [{ id: 'session-config', enabled: true }])
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('已启用团队模式的会话不重复写事件', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  try {
    env.teams.enabled.add('session-already')
    await announceAgent(env, fakeAgent('session-already'))
    assert.equal(env.teams.calls.length, 0, 'isEnabled 为 true 时不得重复 append')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('setEnabled 失败不影响会话创建', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  try {
    env.teams.setEnabled = async () => { throw new Error('write failed') }
    // 监听器捕获异常后正常返回：串行派发必须能完成，否则会话创建会失败。
    await announceAgent(env, fakeAgent('session-fail'))
    assert.deepEqual(env.teams.calls, [], '失败的写入不落记录')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('没有 agentTeams 服务时静默跳过', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true }, withTeams: false })
  try {
    await announceAgent(env, fakeAgent('session-no-teams'))
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('defaultTeamEnabled 配置与 API')
await test('/state 返回默认团队偏好；文件不存在时取插件 Config', async () => {
  const fromConfig = await boot({ config: { ...CONFIG, defaultTeamEnabled: true }, store: undefined })
  try {
    assert.equal((await call(fromConfig.web, `${BASE}/state`)).json.defaultTeamEnabled, true)
  } finally {
    await fromConfig.ctx.fiber.dispose()
  }
  const fromStore = await boot({ store: { defaultTeamEnabled: true } })
  try {
    assert.equal((await call(fromStore.web, `${BASE}/state`)).json.defaultTeamEnabled, true)
  } finally {
    await fromStore.ctx.fiber.dispose()
  }
})

await test('POST 持久化 defaultTeamEnabled:true（与路由、范围并存）', async () => {
  const env = await boot({ store: {} })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', includeSubagents: true, defaultTeamEnabled: true },
    })
    assert.equal(response.state.status, 200)
    assert.equal(response.json.defaultTeamEnabled, true)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', includeSubagents: true, defaultTeamEnabled: true })
    assert.equal((await call(env.web, `${BASE}/state`)).json.defaultTeamEnabled, true)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST 未带 defaultTeamEnabled：保留当前值', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', defaultTeamEnabled: true } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low' },
    })
    assert.equal(response.state.status, 200)
    assert.equal(response.json.defaultTeamEnabled, true)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low', defaultTeamEnabled: true })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST defaultTeamEnabled:false：移除键、状态回到 false', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', defaultTeamEnabled: true } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', defaultTeamEnabled: false },
    })
    assert.equal(response.state.status, 200)
    assert.equal(response.json.defaultTeamEnabled, false)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST defaultTeamEnabled 非布尔：400 且不改文件', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model', defaultTeamEnabled: 'yes' },
    })
    assert.equal(response.state.status, 400)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('文件里的 defaultTeamEnabled 非布尔：invalid + 偏好关闭 + 诊断', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', defaultTeamEnabled: 1 } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.source, 'invalid')
    assert.equal(state.json.defaultTeamEnabled, false)
    assert.equal(state.json.route, null)
    assert.match(state.json.diagnostic, /defaultTeamEnabled/)
    await announceAgent(env, fakeAgent('session-invalid'))
    assert.deepEqual(env.teams.calls, [], '无效配置不预设团队')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('团队能力探测')
await test('/state.teamAvailable 反映运行中的 agentTeams 服务', async () => {
  const withTeams = await boot({ store: {} })
  try {
    assert.equal((await call(withTeams.web, `${BASE}/state`)).json.teamAvailable, true)
  } finally {
    await withTeams.ctx.fiber.dispose()
  }
  const withoutTeams = await boot({ store: {}, withTeams: false })
  try {
    assert.equal((await call(withoutTeams.web, `${BASE}/state`)).json.teamAvailable, false)
  } finally {
    await withoutTeams.ctx.fiber.dispose()
  }
})

await test('非根会话 / 已中止信号不写团队选择', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  try {
    const descendant = { ...fakeAgent('session-child'), parentId: 'session-root' }
    await announceAgent(env, descendant)
    const controller = new AbortController()
    controller.abort()
    await announceAgent(env, fakeAgent('session-aborted'), 'startup', controller.signal)
    assert.deepEqual(env.teams.calls, [], '后代与已中止创建都不应写入')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('偏好专用写入（/preference）')
await test('只写偏好：保留既有路由与另一个偏好', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low', includeSubagents: true } })
  try {
    const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
    assert.equal(response.state.status, 200)
    assert.deepEqual(response.json.route, { provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low' })
    assert.equal(response.json.includeSubagents, true)
    assert.equal(response.json.defaultTeamEnabled, true)
    assert.deepEqual(readStore(), {
      provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low', includeSubagents: true, defaultTeamEnabled: true,
    })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('只写范围偏好同样保留路由', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { includeSubagents: true } })
    assert.equal(response.state.status, 200)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', includeSubagents: true })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('偏好写入不做路由校验：失效路由下也能保存偏好', async () => {
  const env = await boot({ store: { provider: 'gone-provider', model: 'gone-model' } })
  try {
    // 让完整配置写入因路由失效而失败……
    env.llm.resolveModelInfo = async () => { throw new Error('unknown provider') }
    const full = await call(env.web, `${BASE}/config`, { method: 'POST', body: { provider: 'gone-provider', model: 'gone-model' } })
    assert.equal(full.state.status, 400)
    // ……偏好写入仍然成功且保留原路由。
    const pref = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
    assert.equal(pref.state.status, 200)
    assert.deepEqual(readStore(), { provider: 'gone-provider', model: 'gone-model', defaultTeamEnabled: true })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('配置文件无效时拒绝偏好写入，不覆盖待修复内容', async () => {
  const env = await boot({ store: '{ broken json' })
  try {
    const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
    assert.equal(response.state.status, 400)
    assert.match(String(response.json.error), /配置文件无效/u)
    assert.equal(readFileSync(STORE, 'utf8'), '{ broken json')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('偏好写入校验：非对象 / 空偏好 / 非布尔都拒绝', async () => {
  const env = await boot({ store: {} })
  try {
    for (const body of ['[]', '"x"', 'null', {}, { defaultTeamEnabled: 'yes' }, { includeSubagents: 1 }]) {
      const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body })
      assert.equal(response.state.status, 400, `body=${String(body)}`)
    }
    assert.deepEqual(readStore(), {})
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('GET /preference 返回 405', async () => {
  const env = await boot({ store: {} })
  try {
    assert.equal((await call(env.web, `${BASE}/preference`, { method: 'GET' })).state.status, 405)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('POST /config 非对象请求体：400 且不清空配置', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    for (const body of ['[]', '"x"', 'null']) {
      const response = await call(env.web, `${BASE}/config`, { method: 'POST', body })
      assert.equal(response.state.status, 400, `body=${String(body)}`)
    }
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('运行期改偏好：下一次新会话立即生效（不重启、不吃启动快照）', async () => {
  const env = await boot({ store: {} })
  try {
    await announceAgent(env, fakeAgent('session-before'))
    assert.equal(env.teams.calls.length, 0, '偏好未开时不写')
    const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
    assert.equal(response.state.status, 200)
    await announceAgent(env, fakeAgent('session-after'))
    assert.deepEqual(env.teams.calls, [{ id: 'session-after', enabled: true }])
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('直接改配置文件后，下一次新会话立即生效', async () => {
  const env = await boot({ store: {} })
  try {
    writeFileSync(STORE, JSON.stringify({ defaultTeamEnabled: true }) + '\n')
    await announceAgent(env, fakeAgent('session-file'))
    assert.deepEqual(env.teams.calls, [{ id: 'session-file', enabled: true }])
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('/preference 拒绝未知字段', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(env.web, `${BASE}/preference`, {
      method: 'POST',
      body: { provider: 'other', model: 'other', defaultTeamEnabled: true },
    })
    assert.equal(response.state.status, 400)
    assert.match(String(response.json.error), /未知字段/u)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model' })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('/preference 在 route=null 时只写偏好，并保留 maxTokens 等路由细节', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model', maxTokens: 128 } })
  try {
    const response = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
    assert.equal(response.state.status, 200)
    assert.deepEqual(readStore(), { provider: 'fixture', model: 'fixture-model', maxTokens: 128, defaultTeamEnabled: true })
    const nullRoute = await boot({ store: {} })
    try {
      const nullResponse = await call(nullRoute.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
      assert.equal(nullResponse.state.status, 200)
      assert.deepEqual(readStore(), { defaultTeamEnabled: true })
    } finally {
      await nullRoute.ctx.fiber.dispose()
    }
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('并发 /config 校验期间 /preference 的写入不会被覆盖', async () => {
  const started = deferred()
  const gate = deferred()
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' }, routeGate: { started, gate } })
  try {
    const configPending = call(env.web, `${BASE}/config`, {
      method: 'POST',
      body: { provider: 'fixture', model: 'fixture-model' },
    })
    await started.promise
    // 校验还挂着时写入偏好（真实场景：另一个标签页/curl）。
    const pref = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { defaultTeamEnabled: true } })
    assert.equal(pref.state.status, 200)
    gate.resolve()
    const configDone = await configPending
    assert.equal(configDone.state.status, 200)
    assert.equal(readStore().defaultTeamEnabled, true, '并发校验不得把偏好覆盖回旧值')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('模型预设')
await test('读取预设：文件里的 presets 原样返回，旧文件读作空列表', async () => {
  const env = await boot({ store: {
    provider: 'fixture',
    model: 'fixture' + 'model',
    presets: [
      { name: '快速', provider: 'fixture', model: 'fixture-model' },
      { name: '深度', provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high' },
    ],
  } })
  try {
    const response = await call(env.web, `${BASE}/presets`)
    assert.equal(response.state.status, 200)
    assert.deepEqual(response.json.presets, [
      { name: '快速', provider: 'fixture', model: 'fixture-model' },
      { name: '深度', provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high' },
    ])
    assert.equal(response.json.store, STORE)
  } finally {
    await env.ctx.fiber.dispose()
  }
  const legacy = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  try {
    const response = await call(legacy.web, `${BASE}/presets`)
    assert.deepEqual(response.json.presets, [], '旧文件没有 presets 键 = 没有预设')
  } finally {
    await legacy.ctx.fiber.dispose()
  }
})

await test('保存预设：只替换 presets，保留路由与两个偏好', async () => {
  const env = await boot({ store: {
    provider: 'fixture',
    model: 'fixture-model',
    reasoningEffort: 'low',
    includeSubagents: true,
    defaultTeamEnabled: true,
  } })
  try {
    const preset = { name: '快速', provider: 'fixture', model: 'fixture-model', reasoningEffort: 'high' }
    const response = await call(env.web, `${BASE}/presets`, { method: 'POST', body: { presets: [preset] } })
    assert.equal(response.state.status, 200)
    assert.deepEqual(response.json.presets, [preset])
    assert.deepEqual(readStore(), {
      provider: 'fixture',
      model: 'fixture-model',
      reasoningEffort: 'low',
      includeSubagents: true,
      defaultTeamEnabled: true,
      presets: [preset],
    })
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('保存预设：空数组清空预设（写盘不再带 presets 键）', async () => {
  const env = await boot({ store: { presets: [{ name: '甲', provider: 'fixture', model: 'm' }] } })
  try {
    const response = await call(env.web, `${BASE}/presets`, { method: 'POST', body: { presets: [] } })
    assert.equal(response.state.status, 200)
    assert.deepEqual(response.json.presets, [])
    assert.deepEqual(readStore(), {})
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('保存预设：形状非法 / 名称重复 / 超上限 / 未知字段都拒绝，且不写盘', async () => {
  const env = await boot({ store: { provider: 'fixture', model: 'fixture-model' } })
  const before = readStore()
  try {
    for (const body of [
      { presets: 'nope' },
      { presets: [{ name: '', provider: 'fixture', model: 'm' }] },
      { presets: [{ name: '甲', provider: '', model: 'm' }] },
      { presets: [{ name: '甲', provider: 'fixture', model: 'm' }, { name: '甲', provider: 'fixture', model: 'm2' }] },
      { presets: Array.from({ length: 13 }, (_, index) => ({ name: `p${index}`, provider: 'fixture', model: 'm' })) },
      { presets: [], extra: true },
      {},
    ]) {
      const response = await call(env.web, `${BASE}/presets`, { method: 'POST', body })
      assert.equal(response.state.status, 400, JSON.stringify(body))
      assert.equal(response.json.ok, false)
    }
    assert.deepEqual(readStore(), before, '被拒绝的写入不得落盘')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('保存预设：配置文件无效时拒绝写入，不覆盖待修复内容', async () => {
  const broken = '{"provider": "fixture", "presets": "nope"}'
  const env = await boot({ store: broken })
  try {
    const response = await call(env.web, `${BASE}/presets`, { method: 'POST', body: { presets: [] } })
    assert.equal(response.state.status, 400)
    assert.match(String(response.json.error), /配置文件无效/u)
    assert.equal(readFileSync(STORE, 'utf8'), broken, '无效文件保持原样')
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('/config 与 /preference 写入保留已有预设', async () => {
  const env = await boot({ store: {
    provider: 'fixture',
    model: 'fixture-model',
    presets: [{ name: '甲', provider: 'fixture', model: 'm' }],
  } })
  try {
    const config = await call(env.web, `${BASE}/config`, { method: 'POST', body: { provider: '', model: '' } })
    assert.equal(config.state.status, 200)
    assert.deepEqual(readStore().presets, [{ name: '甲', provider: 'fixture', model: 'm' }], '/config 不得丢预设')
    const preference = await call(env.web, `${BASE}/preference`, { method: 'POST', body: { includeSubagents: true } })
    assert.equal(preference.state.status, 200)
    const stored = readStore()
    assert.deepEqual(stored.presets, [{ name: '甲', provider: 'fixture', model: 'm' }], '/preference 不得丢预设')
    assert.equal(stored.includeSubagents, true)
  } finally {
    await env.ctx.fiber.dispose()
  }
})

await test('预设字段非法时整份文件按无效处理（失败关闭）', async () => {
  const env = await boot({ store: {
    provider: 'fixture',
    model: 'fixture-model',
    presets: [{ name: '', provider: 'fixture', model: 'm' }],
  } })
  try {
    const state = await call(env.web, `${BASE}/state`)
    assert.equal(state.json.source, 'invalid')
    assert.match(String(state.json.diagnostic), /presets/u)
    const presets = await call(env.web, `${BASE}/presets`)
    assert.deepEqual(presets.json.presets, [])
  } finally {
    await env.ctx.fiber.dispose()
  }
})

console.log('卸载')
await test('卸载后全部路由释放', async () => {
  const env = await boot({ store: {} })
  assert.equal(env.web.routes.size, ROUTES.length)
  await env.ctx.fiber.dispose()
  assert.equal(env.web.routes.size, 0)
})

await test('卸载后 agent/created 监听解除', async () => {
  const env = await boot({ store: { defaultTeamEnabled: true } })
  await env.ctx.fiber.dispose()
  await announceAgent(env, fakeAgent('session-after-dispose'))
  assert.deepEqual(env.teams.calls, [], '卸载后不再写团队选择')
})

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
