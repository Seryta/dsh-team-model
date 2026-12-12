/**
 * dsh-team-model 单元验证：用假 ctx 驱动 lib/index.js 的 apply()，
 * 覆盖 fresh / fork / Lead 自身 fork / 空配置 四条路径。
 */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'tm-test-'))
process.env.DSH_HOME = home
const STORE = join(home, 'dsh-team-model.json')

const { apply } = await import(new URL('../lib/index.js', import.meta.url).href)

const ROUTE = { provider: 'magpie', model: 'group/ds-flash', reasoningEffort: 'max' }
writeFileSync(STORE, JSON.stringify(ROUTE) + '\n')

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${name}`, detail)
}

function teamMembership(agent) {
  if (agent.id === 'session-lead') return { role: 'lead', root: agent }
}

function getService(name) {
  if (name === 'agentTeams') return { membership: teamMembership }
}

async function startActivation(spec) {
  const provider = this.getProvider(spec.provider)
  const childId = spec.childId ?? 'auto'
  const prepared = await provider.prepareContinuable({ sessionId: childId, parent: spec.parent, cwd: '/' })
  this.calls.push({ spec, prepared })
  return { childId, messageId: 'm1' }
}

function collectEffect(disposers, fn) {
  const dispose = fn()
  if (typeof dispose === 'function') disposers.push(dispose)
}

/** 每次都新建一个插件实例 + 假运行时。 */
function harness({ startActivation: start = startActivation } = {}) {
  const parent = { id: 'session-lead', session: { header: { id: 'session-lead' } } }
  /** 父会话的 fork 种子：Lead 自己用过 codex 的痕迹。 */
  const parentSeed = [
    { type: 'session', seq: 0, time: 1, data: { id: 'session-lead' } },
    { type: 'model/selection', seq: 1, time: 2, data: { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' } },
    { type: 'request/header', seq: 2, time: 3, data: { header: { config: { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' } } } },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  const providers = new Map([
    ['spawn', { name: 'spawn', capabilities: { agentOptions: true }, prepareContinuable: async () => ({}) }],
    ['fork', { name: 'fork', capabilities: { agentOptions: true }, prepareContinuable: async () => ({ seed: parentSeed.map((event) => ({ ...event })) }) }],
  ])
  const subagents = {
    getProvider: (name) => providers.get(name),
    startActivation: start,
    calls: [],
  }

  const disposers = []
  const ctx = {
    subagents,
    inject: () => () => {},
    on: () => () => {},
    get: getService,
    effect: (fn) => collectEffect(disposers, fn),
    logger: { info: () => {}, warn: (...args) => console.log('  warn', ...args) },
  }
  apply(ctx, { provider: '', model: '', reasoningEffort: '', maxTokens: 0 })
  return { parent, subagents, ctx, disposers }
}

const teamSpawn = (parent, overrides = {}) => ({
  childId: 'child-1',
  delivery: 'parent',
  provider: 'fork',
  label: 'task',
  prompt: [{ type: 'text', text: 'hi' }], parent,
  ...overrides,
})

/** 取注入后种子里最后一帧。 */
const lastEvent = (prepared) => prepared.seed.at(-1)

console.log('fork team spawn')
{
  const { parent, subagents } = harness()
  await subagents.startActivation(teamSpawn(parent))
  const { spec, prepared } = subagents.calls[0]
  check('agentOptions 带上配置路由', spec.agentOptions?.model === ROUTE.model, JSON.stringify(spec.agentOptions))
  const tail = lastEvent(prepared)
  check('种子里补了 model/selection', tail?.type === 'model/selection', tail?.type)
  check('选择路由 = 配置', tail?.data?.provider === ROUTE.provider && tail?.data?.model === ROUTE.model, JSON.stringify(tail?.data))
  check('思考强度 = 配置', tail?.data?.reasoningEffort === 'max', String(tail?.data?.reasoningEffort))
  check('seq 与索引连续', tail?.seq === prepared.seed.length - 1, `${tail?.seq} vs ${prepared.seed.length - 1}`)
  check('原种子事件保持不变', prepared.seed.length === 5 && prepared.seed[1].data.model === 'codex/gpt-6.1-sol')
  check('pending 压过种子里的 Lead 选择（顺序上最后一条即 pending）', prepared.seed[1].data.model !== tail.data.model)
}

console.log('fresh team spawn（无种子）')
{
  const { parent, subagents, ctx } = harness()
  // 让 provider=spawn：prepareContinuable 返回 {}
  await subagents.startActivation(teamSpawn(parent, { provider: 'spawn' }))
  const { spec, prepared } = subagents.calls[0]
  check('agentOptions 仍注入', spec.agentOptions?.model === ROUTE.model)
  check('不凭空造种子', prepared.seed === undefined && prepared !== undefined, JSON.stringify(prepared))
}

console.log('Lead 自己的 fork 委派（无 childId）')
{
  const { parent, subagents } = harness()
  await subagents.startActivation({ provider: 'fork', label: 'lead-fork', delivery: 'parent', prompt: [], parent })
  const { spec, prepared } = subagents.calls[0]
  check('不注入 agentOptions', spec.agentOptions === undefined, JSON.stringify(spec.agentOptions))
  check('种子原样保留', prepared.seed.length === 4 && prepared.seed.at(-1).type === 'turn/end', JSON.stringify(prepared.seed.at(-1)))
}

console.log('非 Lead 父 agent 的预留 childId（不该注入）')
{
  const { parent, subagents, ctx } = harness()
  ctx.get = () => ({ membership: () => ({ role: 'teammate' }) })
  await subagents.startActivation(teamSpawn(parent))
  const { spec, prepared } = subagents.calls[0]
  check('不注入 agentOptions', spec.agentOptions === undefined)
  check('不补种子', prepared.seed.length === 4)
}

console.log('空配置 = 跟随主对话')
{
  writeFileSync(STORE, '{}\n')
  const { parent, subagents } = harness()
  await subagents.startActivation(teamSpawn(parent))
  const { spec, prepared } = subagents.calls[0]
  check('不注入 agentOptions', spec.agentOptions === undefined)
  check('不补种子', prepared.seed.length === 4)
}

console.log('并发 spawn 不串号')
{
  writeFileSync(STORE, JSON.stringify(ROUTE) + '\n')
  const { parent, subagents } = harness()
  const a = subagents.startActivation(teamSpawn(parent, { childId: 'child-a' }))
  const b = subagents.startActivation(teamSpawn(parent, { childId: 'child-b' }))
  await Promise.all([a, b])
  check('两个子会话都补了帧', subagents.calls.length === 2 && subagents.calls.every((call) => lastEvent(call.prepared)?.type === 'model/selection'))
}


console.log('原始 startActivation 同步抛错：只调用一次、错误透传')
{
  let calls = 0
  const boom = new Error('sync-boom')
  const { parent, subagents } = harness({
    startActivation() {
      calls += 1
      throw boom
    },
  })
  let caught
  try {
    subagents.startActivation(teamSpawn(parent))
  } catch (error) {
    caught = error
  }
  check('只调用一次', calls === 1, String(calls))
  check('错误原样透传', caught === boom, String(caught))
}

console.log('激活结束后登记清理')
{
  const { parent, subagents } = harness()
  await subagents.startActivation(teamSpawn(parent))
  const after = await subagents.getProvider('fork').prepareContinuable({ sessionId: 'child-1' })
  check('同一 childId 不再补帧', after.seed.length === 4, String(after.seed.length))
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
