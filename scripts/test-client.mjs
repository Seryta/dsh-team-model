/**
 * dsh-team-model 设置页回归：在 node:vm 里运行真实 lib/client.js，
 * 用受控 React hooks（useState/useEffect/useRef）与 fetch 驱动组件，
 * 覆盖加载期禁用、失败态、过期响应、maxTokens 往返、保存/跟随成功与失败。
 *
 * 只读 bundle，不修改仓库产物；构建由容器内 scripts/build-client.sh 完成。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE = process.env.CLIENT_BUNDLE ?? join(HERE, '..', 'lib', 'client.js')
const SOURCE = readFileSync(BUNDLE, 'utf8')

const GROUPS = [{
  id: 'p1',
  name: 'P1',
  models: [
    { id: 'm1', name: 'M1', reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }] } },
    { id: 'm2', name: 'M2' },
  ],
}]

const respond = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

/**
 * 假 `ctx.modelDirectories`：与宿主模型选择插件同形的最小目录（store/load/select）。
 * `results` 预置下一次 select 的宿主返回值；默认成功并把 current 更新为提交的选择。
 */
function makeModelDirectories(initial = {}) {
  const state = {
    current: initial.current ?? null,
    routable: true,
    groups: initial.groups ?? GROUPS,
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
  }
  const listeners = new Set()
  const selections = []
  const results = []
  const publish = () => { for (const listener of [...listeners]) listener() }
  const store = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next) => {
      Object.assign(state, next)
      publish()
    },
  }
  const directory = {
    store,
    load: async () => state,
    select: async (selection) => {
      selections.push(selection)
      const result = results.length === 0 ? { ok: true, value: undefined } : results.shift()
      if (result.ok !== false) {
        Object.assign(state, { current: selection, status: 'ready', error: null })
        publish()
      }
      return result
    },
  }
  return {
    modelDirectories: { directoryFor: () => directory },
    directory,
    selections,
    results,
    state,
  }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

/** 受控 React：每次渲染重置 hook 游标，setState 触发微任务重渲染。 */
function createHarness(handler, options = {}) {
  const hooks = []
  const violations = []
  const calls = []
  let cursor = 0
  let view
  let activeProps
  let tree
  let seatRegistration
  let settingsRegistered = false
  let dead = false
  let scheduled = false
  let pending = Promise.resolve()

  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
      }
    },
    useState(initial) {
      const index = cursor++
      if (hooks[index] === undefined) hooks[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      else if (hooks[index].kind !== 'state') throw new Error(`hook #${index} 类型不一致`)
      const cell = hooks[index]
      const set = (next) => {
        const value = typeof next === 'function' ? next(cell.value) : next
        if (dead) { violations.push({ hook: index, value }); return }
        if (Object.is(value, cell.value)) return
        cell.value = value
        schedule()
      }
      return [cell.value, set]
    },
    useRef(initial) {
      const index = cursor++
      if (hooks[index] === undefined) hooks[index] = { kind: 'ref', ref: { current: initial } }
      else if (hooks[index].kind !== 'ref') throw new Error(`hook #${index} 类型不一致`)
      return hooks[index].ref
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = hooks[index]
      if (previous !== undefined && previous.kind !== 'effect') throw new Error(`hook #${index} 类型不一致`)
      const same = previous !== undefined && deps !== undefined && previous.deps !== undefined
        && deps.length === previous.deps.length && deps.every((dep, at) => Object.is(dep, previous.deps[at]))
      if (same) { previous.effect = effect; return }
      hooks[index] = { kind: 'effect', deps, effect, run: true, cleanup: previous?.cleanup }
    },
  }

  React.useLayoutEffect = React.useEffect

  function commit() {
    cursor = 0
    tree = view(activeProps)
    for (const cell of hooks) {
      if (cell?.kind !== 'effect' || cell.run !== true) continue
      cell.run = false
      if (typeof cell.cleanup === 'function') cell.cleanup()
      const cleanup = cell.effect()
      cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function schedule() {
    if (dead || scheduled) return
    scheduled = true
    pending = pending.then(() => {
      scheduled = false
      if (!dead) commit()
    })
  }

  const services = {
    sessions: options.sessions ?? { subagentAddress: () => undefined },
    modelDirectories: options.modelDirectories ?? makeModelDirectories().modelDirectories,
    ...(options.services ?? {}),
  }
  const documentStub = {
    body: {},
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
  }
  const context = { console: { log() {}, warn() {}, error() {} }, window: {}, document: documentStub }
  context.window.innerWidth = 1200
  context.window.innerHeight = 900
  context.window.addEventListener = () => {}
  context.window.removeEventListener = () => {}
  context.window.__ModuleLoader__ = {
    load(entry) {
      const exports = entry.factory((name) => {
        if (name === 'react') return React
        if (name === 'react-dom') return { createPortal: (node) => node }
        throw new Error(`bundle 请求了未预期的模块 ${name}`)
      })
      const slots = {
        inject: (_key, register) => register(),
        register: (registration, component) => {
          if (registration?.name === 'settings.section') {
            settingsRegistered = true
            view = component
          } else if (registration?.name === 'conversation.input.model') {
            seatRegistration = { options: registration, component }
          }
          return () => {}
        },
      }
      const ctx = {
        effect: (fn) => fn(),
        slots,
        get: (name) => services[name],
        inject: (names, callback) => {
          for (const name of names) {
            if (name === 'slots') continue
            if (services[name] === undefined) return
          }
          callback({
            slots,
            modelDirectories: services.modelDirectories,
            get: (name) => services[name],
            effect: (fn) => fn(),
          })
        },
      }
      exports.apply(ctx)
    },
  }
  context.fetch = async (url, init) => {
    const call = { url, method: init?.method ?? 'GET' }
    if (init?.body !== undefined) call.body = JSON.parse(init.body)
    calls.push(call)
    return await handler(call)
  }
  vm.runInNewContext(SOURCE, context, { filename: BUNDLE })
  if (typeof view !== 'function') throw new Error('bundle 没有注册 settings.section 组件')

  const text = (node) => {
    if (typeof node === 'string') return node
    if (typeof node === 'number') return String(node)
    return (node?.children ?? []).map(text).join('')
  }
  function nodes() {
    const out = []
    const walk = (node) => {
      if (node === null || typeof node !== 'object') return
      if (node.type !== undefined) out.push(node)
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree)
    return out
  }
  function byData(name) {
    return nodes().find((node) => node.props?.['data-dtm'] === name)
  }
  function allByData(name) {
    return nodes().filter((node) => node.props?.['data-dtm'] === name)
  }
  function selects() {
    return nodes().filter((node) => node.type === 'select')
  }

  return {
    calls,
    violations,
    settingsRegistered() { return settingsRegistered },
    seatRegistration() { return seatRegistration },
    /** 挂载对话框预设选择器：注入面按真实渲染路径由注册项 inject(sessionId) 计算。 */
    mountSeat(props = {}) {
      if (seatRegistration === undefined) throw new Error('bundle 没有注册 conversation.input.model')
      const face = seatRegistration.options.inject('session-test')
      hooks.length = 0
      cursor = 0
      view = seatRegistration.component
      activeProps = { locked: false, ...face, ...props }
      commit()
    },
    mount() { activeProps = undefined; commit() },
    unmount() {
      if (dead) return
      dead = true
      for (const cell of hooks) {
        if (cell?.kind !== 'effect' || typeof cell.cleanup !== 'function') continue
        cell.cleanup()
        cell.cleanup = undefined
      }
    },
    async flush(rounds = 10) {
      for (let at = 0; at < rounds; at += 1) {
        await pending
        await Promise.resolve()
      }
    },
    /** 模拟 StrictMode/重挂载的 effect 重跑：先清理旧运行，再启动新运行。 */
    remountEffects() {
      for (const cell of hooks) {
        if (cell?.kind !== 'effect') continue
        if (typeof cell.cleanup === 'function') cell.cleanup()
        const cleanup = cell.effect()
        cell.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }
    },
    byData,
    allByData,
    /** 具名开关（role=switch 的 button）：default-team / include-subagents。 */
    switchFor(name) { return byData(name) },
    switchChecked(name) { return this.switchFor(name)?.props['aria-checked'] === true },
    toggleSwitch(name) { this.switchFor(name).props.onClick() },
    /** 某个「?」悬浮说明的正文。 */
    tipText(name) { return text(byData('tip:' + name)) },
    /** 顶部错误块 / 重试入口。 */
    alertText() { return text(byData('alert')) },
    hasAlert() { return byData('alert') !== undefined },
    retryButton() { return byData('retry') },
    /** 悬停层按钮（点击即固定；onToggle 会 stopPropagation）。 */
    infoButton(name) { return byData('info:' + name) },
    clickInfo(name) {
      const button = byData('info:' + name)
      button.props.onClick({ stopPropagation() {} })
    },
    /** 模拟 Esc：返回 preventDefault/stopPropagation 是否被调用。 */
    escapeInfo(name) {
      const calls = { prevented: false, stopped: false, blurred: false }
      byData('info:' + name).props.onKeyDown({
        key: 'Escape',
        preventDefault() { calls.prevented = true },
        stopPropagation() { calls.stopped = true },
        currentTarget: { blur() { calls.blurred = true } },
      })
      return calls
    },
    /** 某个「?」的屏外等价说明（读屏器读取的那份）。 */
    descText(name) { return text(nodes().find((node) => node.props?.id === 'dtm-desc-' + name)) },
    infoIds() {
      return nodes()
        .map((node) => node.props?.['data-dtm'])
        .filter((value) => typeof value === 'string' && value.startsWith('info:'))
        .map((value) => value.slice(5))
    },
    saveButton() { return byData('save') },
    followButton() { return byData('follow') },
    saveLabel() { return text(byData('save')) },
    statusText() { return text(byData('status')) },
    defaultStatusText() { return text(byData('default-status')) },
    selects,
    selectValues() { return selects().map((node) => node.props.value) },
    textOf(node) { return text(node) },
    posts() { return calls.filter((call) => call.method === 'POST') },
  }
}

/** 常规后端：state/catalog/config/preference 各自可替换；偏好默认回显请求里的布尔值。 */
function backend({ state, catalog, config, preference, presets } = {}) {
  return async (call) => {
    if (call.url.endsWith('/catalog')) return await (catalog ?? (() => respond({ ok: true, groups: GROUPS })))(call)
    if (call.url.endsWith('/state')) return await (state ?? (() => respond({ ok: true, route: null, store: '/tmp/store.json' })))(call)
    if (call.url.endsWith('/presets')) {
      const answer = presets ?? ((request) => respond({
        ok: true,
        presets: request.method === 'POST' ? (request.body?.presets ?? []) : [],
        store: '/tmp/store.json',
      }))
      return await answer(call)
    }
    if (call.url.endsWith('/preference')) {
      return await (preference ?? (() => respond({
        ok: true,
        route: null,
        includeSubagents: false,
        defaultTeamEnabled: call.body?.defaultTeamEnabled === true,
        store: '/tmp/store.json',
      })))(call)
    }
    if (call.url.endsWith('/config')) return await (config ?? (() => respond({ ok: true, route: null, store: '/tmp/store.json' })))(call)
    throw new Error(`未预期的请求 ${call.url}`)
  }
}

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

async function section(title, body) {
  console.log(title)
  try {
    await body()
  } catch (error) {
    failures += 1
    console.log(`  FAIL ${title} — ${error?.stack ?? error}`)
  }
}

const ROUTE = { provider: 'p1', model: 'm1', reasoningEffort: 'high', maxTokens: 4096 }

await section('首次读取未完成：保存/跟随禁用，handler 也拦截', async () => {
  const gate = deferred()
  const harness = createHarness(backend({ state: () => gate.promise, catalog: () => gate.promise }))
  harness.mount()
  const save = harness.saveButton()
  const follow = harness.followButton()
  check('保存按钮禁用', save.props.disabled === true, String(save.props.disabled))
  check('跟随主对话禁用', follow.props.disabled === true, String(follow.props.disabled))
  check('提供商下拉禁用', harness.selects()[0].props.disabled === true)
  check('范围开关禁用', harness.switchFor('include-subagents')?.props.disabled === true, String(harness.switchFor('include-subagents')?.props.disabled))
  check('默认团队开关禁用', harness.switchFor('default-team')?.props.disabled === true, String(harness.switchFor('default-team')?.props.disabled))
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  check('handler guard 阻止加载期改范围', harness.switchChecked('include-subagents') === false)
  save.props.onClick()
  follow.props.onClick()
  await harness.flush()
  check('handler guard 不产生 POST', harness.posts().length === 0, JSON.stringify(harness.calls))
  gate.resolve(respond({ ok: true, route: null, store: '/tmp/store.json' }))
  await harness.flush()
  check('读取完成后表单可用', harness.selects()[0].props.disabled === false)
  check('读取完成后无改动仍不可保存', harness.saveButton().props.disabled === true)
})

await section('读取失败（HTTP 500）：显式失败且禁止写', async () => {
  const harness = createHarness(backend({ state: () => respond({ error: 'state unavailable' }, 500) }))
  harness.mount()
  await harness.flush()
  check('顶部显示读取失败', harness.hasAlert() && harness.alertText().includes('读取配置失败'), harness.alertText())
  check('错误块包含原因', harness.alertText().includes('state unavailable'), harness.alertText())
  check('提供重试入口', harness.retryButton() !== undefined)
  check('保存禁用', harness.saveButton().props.disabled === true)
  check('跟随禁用', harness.followButton().props.disabled === true)
  check('范围开关禁用', harness.switchFor('include-subagents')?.props.disabled === true)
  harness.saveButton().props.onClick()
  harness.followButton().props.onClick()
  await harness.flush()
  check('失败态 handler 不产生 POST', harness.posts().length === 0, JSON.stringify(harness.posts()))
})

await section('目录接口 ok=false：按失败处理', async () => {
  const harness = createHarness(backend({ catalog: () => respond({ ok: false, error: 'catalog exploded', groups: [] }) }))
  harness.mount()
  await harness.flush()
  check('顶部显示读取失败', harness.hasAlert() && harness.alertText().includes('读取配置失败'), harness.alertText())
  check('原因透出', harness.alertText().includes('catalog exploded'), harness.alertText())
  check('保存禁用', harness.saveButton().props.disabled === true)
})

await section('状态接口 ok=false：按失败处理', async () => {
  const harness = createHarness(backend({ state: () => respond({ ok: false, error: 'state exploded' }) }))
  harness.mount()
  await harness.flush()
  check('顶部显示读取失败', harness.hasAlert() && harness.alertText().includes('读取配置失败'), harness.alertText())
  check('原因透出', harness.alertText().includes('state exploded'), harness.alertText())
  check('保存禁用', harness.saveButton().props.disabled === true)
})

await section('读取成功：回填既有路由与 maxTokens', async () => {
  const harness = createHarness(backend({ state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }) }))
  harness.mount()
  await harness.flush()
  check('provider/model/effort 回填', JSON.stringify(harness.selectValues()) === JSON.stringify(['p1', 'm1', 'high']), JSON.stringify(harness.selectValues()))
  check('状态显示独立配置', harness.statusText().includes('独立配置'), harness.statusText())
  check('无改动时保存禁用', harness.saveButton().props.disabled === true)
  check('跟随可用', harness.followButton().props.disabled === false)
})

await section('过期读取响应不覆盖新运行', async () => {
  const first = deferred()
  const second = deferred()
  let stateRuns = 0
  let catalogRuns = 0
  const harness = createHarness(backend({
    state: () => { stateRuns += 1; return stateRuns === 1 ? first.promise : second.promise },
    catalog: () => { catalogRuns += 1; return catalogRuns === 1 ? first.promise : second.promise },
  }))
  harness.mount()
  harness.remountEffects()
  await harness.flush()
  first.resolve(respond({ ok: true, route: { provider: 'p1', model: 'm1' }, store: '/tmp/a.json' }))
  await harness.flush()
  check('旧运行响应不写回表单', harness.selects()[0].props.value === '', JSON.stringify(harness.selectValues()))
  second.resolve(respond({ ok: true, route: { provider: 'p1', model: 'm2' }, store: '/tmp/b.json' }))
  await harness.flush()
  check('新运行响应生效', harness.selects()[1].props.value === 'm2', JSON.stringify(harness.selectValues()))
})

await section('卸载后的响应不写状态', async () => {
  const gate = deferred()
  const harness = createHarness(backend({ state: () => gate.promise, catalog: () => gate.promise }))
  harness.mount()
  harness.unmount()
  gate.resolve(respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }))
  await harness.flush()
  check('卸载后没有 setState', harness.violations.length === 0, JSON.stringify(harness.violations))

  const saveGate = deferred()
  const saving = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => saveGate.promise,
  }))
  saving.mount()
  await saving.flush()
  saving.saveButton().props.onClick()
  await saving.flush()
  saving.unmount()
  saveGate.resolve(respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }))
  await saving.flush()
  check('保存响应在卸载后也被忽略', saving.violations.length === 0, JSON.stringify(saving.violations))
})

await section('保存保留既有 maxTokens', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: { ...ROUTE, reasoningEffort: 'high' }, includeSubagents: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('POST 发生一次', harness.posts().length === 1, JSON.stringify(harness.calls))
  check('provider/model/effort 原样提交', post?.body.provider === 'p1' && post?.body.model === 'm1' && post?.body.reasoningEffort === 'high', JSON.stringify(post?.body))
  check('maxTokens 原样保留', post?.body.maxTokens === 4096, JSON.stringify(post?.body))
  check('body 字段集合完整', JSON.stringify(Object.keys(post?.body ?? {}).sort()) === JSON.stringify(['includeSubagents', 'maxTokens', 'model', 'provider', 'reasoningEffort']), JSON.stringify(post?.body))
  check('范围偏好随保存提交', post?.body.includeSubagents === true, JSON.stringify(post?.body))
  check('成功状态', harness.statusText().includes('已保存'), harness.statusText())
})

await section('切换模型后 maxTokens 仍保留', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: { ...ROUTE, model: 'm2', reasoningEffort: undefined }, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.selects()[1].props.onChange({ target: { value: 'm2' } })
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('提交新模型', post?.body.model === 'm2', JSON.stringify(post?.body))
  check('maxTokens 仍为 4096', post?.body.maxTokens === 4096, JSON.stringify(post?.body))
})

await section('保存失败：显式报错、表单不回退成成功态', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => respond({ ok: false, error: '模型不支持' }, 400),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('状态显示保存失败', harness.statusText().includes('保存失败'), harness.statusText())
  check('失败原因透出', harness.statusText().includes('模型不支持'), harness.statusText())
  check('表单保持用户选择', JSON.stringify(harness.selectValues()) === JSON.stringify(['p1', 'm1', 'high']), JSON.stringify(harness.selectValues()))
})

await section('保存进行中：按钮禁用且不重复提交', async () => {
  const gate = deferred()
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => gate.promise,
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('保存按钮显示进行中', harness.saveLabel().includes('保存中'), harness.saveLabel())
  check('保存按钮禁用', harness.saveButton().props.disabled === true)
  check('跟随按钮禁用', harness.followButton().props.disabled === true)
  harness.saveButton().props.onClick()
  await harness.flush()
  check('重复点击只有一次 POST', harness.posts().length === 1, String(harness.posts().length))
  gate.resolve(respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }))
  await harness.flush()
  check('完成后恢复可保存', harness.saveLabel().includes('保存') && !harness.saveLabel().includes('保存中'), harness.saveLabel())
})

await section('跟随主对话成功：显式清空表单与 maxTokens', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: null, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.followButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('POST 一次', harness.posts().length === 1, JSON.stringify(harness.calls))
  check('三个选择项明确清空', post?.body.provider === '' && post?.body.model === '' && post?.body.reasoningEffort === '', JSON.stringify(post?.body))
  check('maxTokens 明确清零', post?.body.maxTokens === 0, JSON.stringify(post?.body))
  check('跟随也携带范围偏好（默认 false）', post?.body.includeSubagents === false, JSON.stringify(post?.body))
  check('成功后表单清空', JSON.stringify(harness.selectValues()) === JSON.stringify(['', '', '']), JSON.stringify(harness.selectValues()))
  check('成功状态', harness.statusText().includes('跟随主对话模型'), harness.statusText())
})

await section('跟随主对话失败：表单回滚，不显示假成功', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => respond({ ok: false, error: '写盘失败' }, 500),
  }))
  harness.mount()
  await harness.flush()
  harness.followButton().props.onClick()
  await harness.flush()
  check('状态显示保存失败', harness.statusText().includes('保存失败'), harness.statusText())
  check('失败原因透出', harness.statusText().includes('写盘失败'), harness.statusText())
  check('表单回滚到原路由', JSON.stringify(harness.selectValues()) === JSON.stringify(['p1', 'm1', 'high']), JSON.stringify(harness.selectValues()))
  check('没有假成功文案', !harness.statusText().includes('已切换'), harness.statusText())
})

await section('范围开关：读取回显、标签与可访问性', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('开关勾选', harness.switchChecked('include-subagents') === true)
  check('开关可访问名与标题一致', harness.switchFor('include-subagents').props['aria-label'] === '普通子代理也使用此配置', String(harness.switchFor('include-subagents').props['aria-label']))
  check('范围开关可用', harness.switchFor('include-subagents').props.disabled === false)
})

await section('范围开关：旧 Host 不返回 flag 时默认 false', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('默认未勾选', harness.switchChecked('include-subagents') === false)
  harness.saveButton().props.onClick()
  await harness.flush()
  check('无改动时不提交', harness.posts().length === 0, JSON.stringify(harness.posts()))
})

await section('范围开关：勾选后保存携带 true 并被返回值确认', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: false, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: ROUTE, includeSubagents: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  check('本地已勾选', harness.switchChecked('include-subagents') === true)
  harness.saveButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('保存携带 true', post?.body.includeSubagents === true, JSON.stringify(post?.body))
  check('成功后保持勾选', harness.switchChecked('include-subagents') === true)
})

await section('范围开关：旧 Host 响应不带 flag 时保留用户选择', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: false, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('保存后仍保持 true', harness.switchChecked('include-subagents') === true, JSON.stringify(harness.posts().at(-1)?.body))
})

await section('范围开关：服务端归一化返回 false 时跟随返回值', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: false, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: ROUTE, includeSubagents: false, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('提交过 true', harness.posts()[0].body.includeSubagents === true)
  check('回显服务端的 false', harness.switchChecked('include-subagents') === false)
})

await section('范围开关：provider 为空时也能保存偏好', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, source: 'inherit', includeSubagents: false, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: null, includeSubagents: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  check('无模型路由时保存可用', harness.saveButton().props.disabled === false)
  harness.saveButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('只提交范围偏好', post?.body.provider === '' && post?.body.model === '' && post?.body.includeSubagents === true, JSON.stringify(post?.body))
  check('成功文案为已保存', harness.statusText().includes('已保存'), harness.statusText())
})

await section('范围开关：跟随主对话保留偏好', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: null, includeSubagents: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.followButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('跟随 body 携带 true', post?.body.includeSubagents === true, JSON.stringify(post?.body))
  check('路由被清空', JSON.stringify(harness.selectValues()) === JSON.stringify(['', '', '']), JSON.stringify(harness.selectValues()))
  check('偏好保留', harness.switchChecked('include-subagents') === true)
})

await section('范围开关：跟随失败保留原值', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, store: '/tmp/store.json' }),
    config: () => respond({ ok: false, error: '写盘失败' }, 500),
  }))
  harness.mount()
  await harness.flush()
  harness.followButton().props.onClick()
  await harness.flush()
  check('保存失败', harness.statusText().includes('保存失败'), harness.statusText())
  check('复选框保持 true', harness.switchChecked('include-subagents') === true)
  check('路由回滚', JSON.stringify(harness.selectValues()) === JSON.stringify(['p1', 'm1', 'high']), JSON.stringify(harness.selectValues()))
})

await section('范围开关：保存进行中禁用且不可改', async () => {
  const gate = deferred()
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, store: '/tmp/store.json' }),
    config: () => gate.promise,
  }))
  harness.mount()
  await harness.flush()
  harness.selects()[2].props.onChange({ target: { value: 'low' } })
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('保存中范围开关禁用', harness.switchFor('include-subagents').props.disabled === true)
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  check('禁用时点击不改变范围', harness.switchChecked('include-subagents') === true)
  gate.resolve(respond({ ok: true, route: ROUTE, includeSubagents: true, store: '/tmp/store.json' }))
  await harness.flush()
  check('完成后恢复可改', harness.switchFor('include-subagents').props.disabled === false)
})

await section('选了提供商但没选模型：保存禁用', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.selects()[0].props.onChange({ target: { value: 'p1' } })
  await harness.flush()
  check('保存禁用', harness.saveButton().props.disabled === true)
  harness.saveButton().props.onClick()
  await harness.flush()
  check('handler guard 阻止未选模型提交', harness.posts().length === 0, JSON.stringify(harness.posts()))
})

await section('配置文件无效：显眼诊断、默认团队开关禁用、仍可修复', async () => {
  const harness = createHarness(backend({
    state: () => respond({
      ok: true,
      route: null,
      source: 'invalid',
      file: 'invalid',
      diagnostic: '配置文件不是合法 JSON（/tmp/store.json）：Unexpected token',
      store: '/tmp/store.json',
    }),
  }))
  harness.mount()
  await harness.flush()
  check('顶部显示配置诊断', harness.hasAlert() && harness.alertText().includes('配置文件需要修复'), harness.alertText())
  check('诊断内容透出', harness.alertText().includes('不是合法 JSON'), harness.alertText())
  check('状态不谎称跟随主对话', harness.statusText().includes('配置文件无效') && !harness.statusText().includes('跟随主对话模型'), harness.statusText())
  check('默认团队开关禁用', harness.switchFor('default-team').props.disabled === true)
  check('状态说明修复后才能改', harness.defaultStatusText().includes('修复后'), harness.defaultStatusText())
  // 修复路径：选好 provider/model 后表单可保存。
  harness.selects()[0].props.onChange({ target: { value: 'p1' } })
  await harness.flush()
  harness.selects()[1].props.onChange({ target: { value: 'm1' } })
  await harness.flush()
  check('修复时可保存', harness.saveButton().props.disabled === false, String(harness.saveButton().props.disabled))
})

await section('无配置时的跟随状态保持不变', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, source: 'inherit', file: 'absent', store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('显示跟随主对话', harness.statusText().includes('跟随主对话模型'), harness.statusText())
  check('已是跟随时「跟随」按钮禁用', harness.followButton().props.disabled === true)
})

await section('默认团队开关：读取回显与可访问性', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  const control = harness.switchFor('default-team')
  check('使用 role=switch', control.props.role === 'switch', String(control.props.role))
  check('读取回显 aria-checked', control.props['aria-checked'] === true)
  check('可访问名与标题一致', control.props['aria-label'] === '新对话默认启用团队协作', String(control.props['aria-label']))
  check('状态说明展示已保存偏好', harness.defaultStatusText().includes('自动启用'), harness.defaultStatusText())
  check('开关可用', control.props.disabled === false)
})

await section('默认团队开关：旧 Host 不返回 flag 时按关闭', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('默认未勾选', harness.switchChecked('default-team') === false)
  check('状态说明为不预设', harness.defaultStatusText().includes('不预设'), harness.defaultStatusText())
})

await section('默认团队开关：部署没有团队能力时禁用并显式说明', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: false, teamAvailable: false, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('开关禁用', harness.switchFor('default-team').props.disabled === true)
  check('常显不生效说明', harness.defaultStatusText().includes('未启用团队协作能力'), harness.defaultStatusText())
  harness.toggleSwitch('default-team')
  await harness.flush()
  check('禁用时不发请求', harness.posts().length === 0, JSON.stringify(harness.calls))
})

await section('默认团队开关：切换只写偏好，不重写路由、不提交表单草稿', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, defaultTeamEnabled: false, store: '/tmp/store.json' }),
    preference: () => respond({ ok: true, route: ROUTE, includeSubagents: true, defaultTeamEnabled: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  // 表单里改成「跟随主对话」草稿：即时开关不得把它一起写盘。
  harness.selects()[0].props.onChange({ target: { value: '' } })
  await harness.flush()
  harness.toggleSwitch('default-team')
  await harness.flush()
  const [post] = harness.posts()
  check('切换只发一次 POST', harness.posts().length === 1, JSON.stringify(harness.calls))
  check('打到偏好专用接口', String(post?.url).endsWith('/preference'), String(post?.url))
  check('body 只有偏好字段', JSON.stringify(Object.keys(post?.body ?? {})) === JSON.stringify(['defaultTeamEnabled']), JSON.stringify(post?.body))
  check('开关随后确认', harness.switchChecked('default-team') === true)
  check('表单草稿未被覆盖', JSON.stringify(harness.selectValues()) === JSON.stringify(['', '', '']), JSON.stringify(harness.selectValues()))
  check('状态显示已保存', harness.defaultStatusText().includes('已保存'), harness.defaultStatusText())
})

await section('默认团队开关：保存新路由后基线更新，切换不写回旧路由', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, defaultTeamEnabled: false, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: { provider: 'p1', model: 'm2' }, includeSubagents: true, defaultTeamEnabled: false, store: '/tmp/store.json' }),
    preference: () => respond({ ok: true, route: { provider: 'p1', model: 'm2' }, includeSubagents: true, defaultTeamEnabled: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.selects()[1].props.onChange({ target: { value: 'm2' } })
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('路由保存成功', harness.statusText().includes('已保存'), harness.statusText())
  check('保存后回到干净状态', harness.saveButton().props.disabled === true, String(harness.saveButton().props.disabled))
  harness.toggleSwitch('default-team')
  await harness.flush()
  const posts = harness.posts()
  check('路由保存后只多一次偏好请求', posts.length === 2 && String(posts[1]?.url).endsWith('/preference'), JSON.stringify(posts.map((item) => item.url)))
  check('偏好请求仍只带偏好字段', JSON.stringify(Object.keys(posts[1]?.body ?? {})) === JSON.stringify(['defaultTeamEnabled']), JSON.stringify(posts[1]?.body))
  check('开关确认', harness.switchChecked('default-team') === true)
})

await section('默认团队开关：保存失败时回读对账，未落盘则回滚并报错', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: false, store: '/tmp/store.json' }),
    preference: () => respond({ ok: false, error: '写盘失败' }, 500),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('default-team')
  await harness.flush()
  check('开关回滚到关闭', harness.switchChecked('default-team') === false)
  check('状态显示保存失败', harness.defaultStatusText().includes('保存失败'), harness.defaultStatusText())
  check('失败原因透出', harness.defaultStatusText().includes('写盘失败'), harness.defaultStatusText())
  check('失败用错误语气', harness.byData('default-status').props['data-kind'] === 'error')
})

await section('默认团队开关：响应丢失但已落盘时对账为成功', async () => {
  let stateRuns = 0
  const harness = createHarness(backend({
    state: () => {
      stateRuns += 1
      // 首次加载读到关闭；偏好写入已落盘但响应丢失，对账读到开启。
      return respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: stateRuns > 1, store: '/tmp/store.json' })
    },
    preference: () => respond({ ok: false, error: 'gateway timeout' }, 504),
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('default-team')
  await harness.flush()
  check('对账后保持开启', harness.switchChecked('default-team') === true)
  check('不谎报失败', harness.defaultStatusText().includes('已保存'), harness.defaultStatusText())
})

await section('默认团队开关：写入中禁用且同步写闸挡住连点', async () => {
  const gate = deferred()
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: false, store: '/tmp/store.json' }),
    preference: () => gate.promise,
  }))
  harness.mount()
  await harness.flush()
  const control = harness.switchFor('default-team')
  control.props.onClick()
  control.props.onClick()
  await harness.flush()
  check('重复点击只有一次 POST', harness.posts().length === 1, String(harness.posts().length))
  check('写入中禁用', harness.switchFor('default-team').props.disabled === true)
  gate.resolve(respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: true, store: '/tmp/store.json' }))
  await harness.flush()
  check('结束后恢复可用', harness.switchFor('default-team').props.disabled === false)
  check('成功保持开启', harness.switchChecked('default-team') === true)
})

await section('默认团队开关：路由表单写入期间同样禁用', async () => {
  const gate = deferred()
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, defaultTeamEnabled: true, store: '/tmp/store.json' }),
    config: () => gate.promise,
  }))
  harness.mount()
  await harness.flush()
  harness.toggleSwitch('include-subagents')
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('保存路由时默认团队开关禁用', harness.switchFor('default-team').props.disabled === true)
  gate.resolve(respond({ ok: true, route: ROUTE, defaultTeamEnabled: true, store: '/tmp/store.json' }))
  await harness.flush()
  check('保存结束后恢复', harness.switchFor('default-team').props.disabled === false)
})

await section('脏状态：有改动才能保存并提示未保存', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('未改动时保存禁用', harness.saveButton().props.disabled === true)
  check('未改动时显示当前状态', harness.statusText().includes('独立配置'), harness.statusText())
  harness.selects()[2].props.onChange({ target: { value: 'low' } })
  await harness.flush()
  check('改动后保存可用', harness.saveButton().props.disabled === false)
  check('提示有未保存的更改', harness.statusText().includes('有未保存的更改'), harness.statusText())
})

await section('读取失败后可以重试', async () => {
  let stateRuns = 0
  const harness = createHarness(backend({
    state: () => {
      stateRuns += 1
      return stateRuns === 1
        ? respond({ ok: false, error: 'boom' }, 500)
        : respond({ ok: true, route: ROUTE, store: '/tmp/store.json' })
    },
  }))
  harness.mount()
  await harness.flush()
  check('先进入失败态', harness.hasAlert())
  harness.retryButton().props.onClick()
  await harness.flush()
  check('重试后恢复', !harness.hasAlert(), harness.alertText())
  check('重试后表单就绪', JSON.stringify(harness.selectValues()) === JSON.stringify(['p1', 'm1', 'high']), JSON.stringify(harness.selectValues()))
})

await section('「?」说明：点击固定、Esc 只收起说明不关面板', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, defaultTeamEnabled: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('初始未固定', harness.infoButton('scope').props['aria-pressed'] === false)
  harness.clickInfo('scope')
  await harness.flush()
  check('点击后 aria-pressed', harness.infoButton('scope').props['aria-pressed'] === true)
  check('关联到屏外说明 id', harness.infoButton('scope').props['aria-describedby'] === 'dtm-desc-scope', String(harness.infoButton('scope').props['aria-describedby']))
  harness.clickInfo('scope')
  await harness.flush()
  check('再次点击收起', harness.infoButton('scope').props['aria-pressed'] === false)
  harness.clickInfo('scope')
  await harness.flush()
  const escape = harness.escapeInfo('scope')
  await harness.flush()
  check('Esc 阻止默认行为（不关闭设置面板）', escape.prevented === true && escape.stopped === true, JSON.stringify(escape))
  check('Esc 取消固定', harness.infoButton('scope').props['aria-pressed'] === false)
  check('Esc 后失焦', escape.blurred === true)
})

await section('说明收进「?」悬浮：字段、作用范围与配置文件都有说明入口', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: true, defaultTeamEnabled: true, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  const ids = harness.infoIds()
  for (const id of ['default-team', 'scope', 'provider', 'model', 'effort', 'include-subagents', 'store']) {
    check(`存在说明入口 ${id}`, ids.includes(id), JSON.stringify(ids))
  }
  check('默认团队说明提到默认启用语义', harness.tipText('default-team').includes('新开始的会话'), harness.tipText('default-team'))
  check('默认团队说明提到 token 开销', harness.tipText('default-team').includes('token'), harness.tipText('default-team'))
  check('作用范围说明提到 workflow 边界', harness.tipText('scope').includes('workflow'), harness.tipText('scope'))
  check('提供商说明提到跟随主对话', harness.tipText('provider').includes('跟随主对话'), harness.tipText('provider'))
  check('范围说明提到 subagent', harness.tipText('include-subagents').includes('subagent'), harness.tipText('include-subagents'))
  check('配置文件位置收进说明', harness.tipText('store').includes('/tmp/store.json'), harness.tipText('store'))
  check('配置文件说明向上展开', harness.byData('tip:store').props['data-side'] === 'top')
  for (const id of ['default-team', 'scope', 'provider', 'model', 'effort', 'include-subagents', 'store']) {
    const describedBy = harness.byData('info:' + id).props['aria-describedby']
    check(`${id} 说明与入口关联`, describedBy === 'dtm-desc-' + id, String(describedBy))
    check(`${id} 有屏外等价说明`, harness.descText(id) === harness.tipText(id) && harness.descText(id) !== '', harness.descText(id))
  }
})


await section('保存路由不会覆盖页面外修改的团队偏好', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, includeSubagents: false, defaultTeamEnabled: true, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: { provider: 'p1', model: 'm2' }, includeSubagents: false, defaultTeamEnabled: true, source: 'store', file: 'present', store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('读取到页面外已开启的偏好', harness.switchChecked('default-team') === true)
  harness.selects()[1].props.onChange({ target: { value: 'm2' } })
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  const [post] = harness.posts()
  check('保存路由不提交团队偏好', !('defaultTeamEnabled' in (post?.body ?? {})), JSON.stringify(post?.body))
  check('偏好保持开启', harness.switchChecked('default-team') === true)
  check('路由保存成功', harness.statusText().includes('已保存'), harness.statusText())
})

await section('保存成功后再次编辑：重新提示未保存', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: { ...ROUTE, reasoningEffort: 'low' }, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  harness.selects()[2].props.onChange({ target: { value: 'low' } })
  await harness.flush()
  check('改动后提示未保存', harness.statusText().includes('有未保存的更改'), harness.statusText())
  harness.saveButton().props.onClick()
  await harness.flush()
  check('保存后显示已保存', harness.statusText().includes('已保存'), harness.statusText())
  harness.selects()[2].props.onChange({ target: { value: 'high' } })
  await harness.flush()
  check('再次编辑后恢复未保存提示', harness.statusText().includes('有未保存的更改'), harness.statusText())
})

await section('无效配置：页内保存修复后告警消失、开关恢复', async () => {
  const harness = createHarness(backend({
    state: () => respond({
      ok: true,
      route: null,
      source: 'invalid',
      file: 'invalid',
      diagnostic: '配置文件不是合法 JSON（/tmp/store.json）：Unexpected token',
      store: '/tmp/store.json',
    }),
    config: () => respond({
      ok: true,
      route: { provider: 'p1', model: 'm1' },
      includeSubagents: false,
      defaultTeamEnabled: false,
      source: 'store',
      file: 'present',
      store: '/tmp/store.json',
    }),
  }))
  harness.mount()
  await harness.flush()
  check('先显示修复告警', harness.hasAlert())
  check('默认团队开关禁用', harness.switchFor('default-team').props.disabled === true)
  harness.selects()[0].props.onChange({ target: { value: 'p1' } })
  await harness.flush()
  harness.selects()[1].props.onChange({ target: { value: 'm1' } })
  await harness.flush()
  harness.saveButton().props.onClick()
  await harness.flush()
  check('保存后告警消失', !harness.hasAlert(), harness.alertText())
  check('默认团队开关恢复可用', harness.switchFor('default-team').props.disabled === false)
  check('状态显示已保存', harness.statusText().includes('已保存'), harness.statusText())
})

await section('无效配置：修复文件后可点重试重新读取', async () => {
  let stateRuns = 0
  const harness = createHarness(backend({
    state: () => {
      stateRuns += 1
      return stateRuns === 1
        ? respond({ ok: true, route: null, source: 'invalid', file: 'invalid', diagnostic: '坏 JSON', store: '/tmp/store.json' })
        : respond({ ok: true, route: ROUTE, source: 'store', file: 'present', store: '/tmp/store.json' })
    },
  }))
  harness.mount()
  await harness.flush()
  check('无效态有重试入口', harness.retryButton() !== undefined)
  harness.retryButton().props.onClick()
  await harness.flush()
  check('重试后告警消失', !harness.hasAlert(), harness.alertText())
  check('重试后表单就绪', JSON.stringify(harness.selectValues()) === JSON.stringify(['p1', 'm1', 'high']), JSON.stringify(harness.selectValues()))
})

await section('无效配置：可用「跟随主对话」覆盖成合法配置', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: null, source: 'invalid', file: 'invalid', diagnostic: '坏 JSON', store: '/tmp/store.json' }),
    config: () => respond({ ok: true, route: null, includeSubagents: false, defaultTeamEnabled: false, source: 'inherit', file: 'present', store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  check('跟随按钮可用（用于修复）', harness.followButton().props.disabled === false)
  harness.followButton().props.onClick()
  await harness.flush()
  check('修复后告警消失', !harness.hasAlert(), harness.alertText())
  check('状态为跟随主对话', harness.statusText().includes('跟随主对话模型'), harness.statusText())
})

await section('未固定时 Esc 不拦截（交给设置面板关闭）', async () => {
  const harness = createHarness(backend({
    state: () => respond({ ok: true, route: ROUTE, store: '/tmp/store.json' }),
  }))
  harness.mount()
  await harness.flush()
  const calls = harness.escapeInfo('scope')
  check('不阻止默认行为', calls.prevented === false && calls.stopped === false, JSON.stringify(calls))
})

await section('模型预设：读取、编辑与保存，保存后对话框选择器随之出现', async () => {
  const PRESETS = [
    { name: '快速', provider: 'p1', model: 'm1', reasoningEffort: 'low' },
    { name: '深度', provider: 'p1', model: 'm1', reasoningEffort: 'high' },
  ]
  const harness = createHarness(backend({ presets: () => respond({ ok: true, presets: PRESETS, store: '/tmp/store.json' }) }))
  harness.mount()
  await harness.flush()
  check('回填两行预设', harness.allByData('preset-row-0').length === 1 && harness.allByData('preset-row-1').length === 1)
  check('名称回填', harness.byData('preset-name-0')?.props.value === '快速', String(harness.byData('preset-name-0')?.props.value))
  check('未改动时「保存预设」禁用', harness.byData('preset-save')?.props.disabled === true)
  check('有预设时注册对话框选择器（遮蔽原生）', harness.seatRegistration() !== undefined)
  harness.byData('preset-name-0').props.onChange({ target: { value: '极速' } })
  await harness.flush()
  check('改动后「保存预设」可用', harness.byData('preset-save')?.props.disabled === false)
  check('状态显示未保存更改', harness.textOf(harness.byData('preset-status')).includes('未保存'), harness.textOf(harness.byData('preset-status')))
  const before = harness.posts().length
  harness.byData('preset-save').props.onClick()
  await harness.flush()
  const posts = harness.posts()
  check('提交一次 /presets', posts.length === before + 1 && posts.at(-1).url.endsWith('/presets'), JSON.stringify(posts.map((post) => post.url)))
  check('一次提交完整列表', JSON.stringify(posts.at(-1).body.presets) === JSON.stringify([
    { name: '极速', provider: 'p1', model: 'm1', reasoningEffort: 'low' },
    { name: '深度', provider: 'p1', model: 'm1', reasoningEffort: 'high' },
  ]), JSON.stringify(posts.at(-1).body))
  check('成功后状态带数量', harness.textOf(harness.byData('preset-status')).includes('已保存 2 个预设'), harness.textOf(harness.byData('preset-status')))
  check('保存后基线更新（按钮回到禁用）', harness.byData('preset-save')?.props.disabled === true)
})

await section('模型预设：空列表引导、校验、增删', async () => {
  const harness = createHarness(backend())
  harness.mount()
  await harness.flush()
  check('空列表显示引导', harness.byData('preset-empty') !== undefined)
  check('空列表不遮蔽原生模型选择器', harness.seatRegistration() === undefined)
  harness.byData('preset-add').props.onClick()
  await harness.flush()
  check('点「添加预设」新增一行', harness.byData('preset-row-0') !== undefined)
  check('未填完时不能保存', harness.byData('preset-save').props.disabled === true)
  check('展示「每行都要有…」提示', harness.byData('preset-incomplete') !== undefined)
  harness.byData('preset-name-0').props.onChange({ target: { value: '甲' } })
  harness.byData('preset-provider-0').props.onChange({ target: { value: 'p1' } })
  await harness.flush()
  check('选提供商后模型下拉可用', harness.byData('preset-model-0')?.props.disabled === false)
  harness.byData('preset-model-0').props.onChange({ target: { value: 'm1' } })
  await harness.flush()
  check('填完后可保存', harness.byData('preset-save').props.disabled === false)
  harness.byData('preset-add').props.onClick()
  await harness.flush()
  harness.byData('preset-name-1').props.onChange({ target: { value: '甲' } })
  harness.byData('preset-provider-1').props.onChange({ target: { value: 'p1' } })
  harness.byData('preset-model-1').props.onChange({ target: { value: 'm1' } })
  await harness.flush()
  check('名称重复时不能保存', harness.byData('preset-save').props.disabled === true)
  check('展示名称重复提示', harness.byData('preset-duplicate') !== undefined)
  harness.byData('preset-remove-1').props.onClick()
  await harness.flush()
  check('删除后只剩一行', harness.byData('preset-row-1') === undefined)
  check('删除后可以保存', harness.byData('preset-save').props.disabled === false)
  check('删除不触发写请求', harness.posts().length === 0, JSON.stringify(harness.posts().map((post) => post.url)))
})

await section('对话框预设选择器：命中当前选择、切换与失败反馈', async () => {
  const PRESETS = [
    { name: '快速', provider: 'p1', model: 'm1', reasoningEffort: 'low' },
    { name: '深度', provider: 'p1', model: 'm1', reasoningEffort: 'high' },
  ]
  const directories = makeModelDirectories({ current: { provider: 'p1', model: 'm1', reasoningEffort: 'high' } })
  const harness = createHarness(backend({ presets: () => respond({ ok: true, presets: PRESETS, store: '/tmp/store.json' }) }), { modelDirectories: directories.modelDirectories })
  harness.mount()
  await harness.flush()
  check('有预设时注册对话框选择器', harness.seatRegistration() !== undefined)
  harness.mountSeat()
  await harness.flush()
  const trigger = harness.byData('preset-trigger')
  check('触发按钮存在', trigger !== undefined)
  check('命中当前选择时显示预设名', harness.textOf(trigger).includes('深度'), harness.textOf(trigger))
  check('触发按钮 aria-label 带预设与路由', String(trigger.props['aria-label']).includes('深度') && String(trigger.props['aria-label']).includes('M1'), String(trigger.props['aria-label']))
  trigger.props.onClick()
  await harness.flush()
  const options = harness.allByData('preset-option')
  check('菜单只列预设（两条）', options.length === 2, String(options.length))
  check('当前预设标记 aria-checked', options[1]?.props['aria-checked'] === true && options[0]?.props['aria-checked'] === false)
  check('预设副标题用目录里的模型名', harness.textOf(options[0]).includes('M1'), harness.textOf(options[0]))
  options[0].props.onClick()
  await harness.flush()
  check('提交完整三件套', JSON.stringify(directories.selections.at(-1)) === JSON.stringify({ provider: 'p1', model: 'm1', reasoningEffort: 'low' }), JSON.stringify(directories.selections))
  check('成功后关闭菜单', harness.byData('preset-menu') === undefined)
  check('触发按钮跟随新选择', harness.textOf(harness.byData('preset-trigger')).includes('快速'), harness.textOf(harness.byData('preset-trigger')))

  harness.byData('preset-trigger').props.onClick()
  await harness.flush()
  const submitted = directories.selections.length
  harness.allByData('preset-option')[0].props.onClick() // 刚切到的「快速」= 当前预设
  await harness.flush()
  check('已是当前预设时不重复提交', directories.selections.length === submitted, JSON.stringify(directories.selections))
  check('已是当前预设时点击即关菜单', harness.byData('preset-menu') === undefined)

  directories.results.push({ ok: false, error: { code: 'session/model-unavailable', message: '模型已下线' } })
  harness.byData('preset-trigger').props.onClick()
  await harness.flush()
  harness.allByData('preset-option')[1].props.onClick()
  await harness.flush()
  check('失败原因显示在菜单里', harness.textOf(harness.byData('preset-error')).includes('模型已下线'), harness.textOf(harness.byData('preset-error')))
  check('失败时菜单保持打开', harness.byData('preset-menu') !== undefined)

  directories.results.push({ ok: false, error: { code: 'session/writer-held', message: 'session is held' } })
  harness.allByData('preset-option')[1].props.onClick()
  await harness.flush()
  check('会话被占用时给出可操作说明', harness.textOf(harness.byData('preset-error')).includes('请退出其他实例'), harness.textOf(harness.byData('preset-error')))
})

await section('对话框预设选择器：锁定、子代理会话不渲染', async () => {
  const PRESETS = [{ name: '快速', provider: 'p1', model: 'm1' }]
  const harness = createHarness(backend({ presets: () => respond({ ok: true, presets: PRESETS, store: '/tmp/store.json' }) }))
  harness.mount()
  await harness.flush()
  harness.mountSeat({ locked: true })
  await harness.flush()
  check('锁定态触发按钮禁用', harness.byData('preset-trigger').props.disabled === true)
  harness.byData('preset-trigger').props.onClick()
  await harness.flush()
  check('锁定态不打开菜单', harness.byData('preset-menu') === undefined)
  harness.mountSeat({ available: false })
  await harness.flush()
  check('被 address 的子代理会话不渲染', harness.byData('preset-trigger') === undefined)
})

await section('预设接口不可用（旧 Host / 未重启）：页面仍可用，只禁用预设卡片', async () => {
  const harness = createHarness(backend({ presets: () => respond({ ok: false, error: 'not found' }, 404) }))
  harness.mount()
  await harness.flush()
  check('页面不进入整页失败态', !harness.hasAlert(), harness.alertText())
  check('路由表单仍可用', harness.selects()[0].props.disabled === false)
  check('预设卡片提示接口不可用', harness.byData('preset-unavailable') !== undefined)
  check('保存预设禁用', harness.byData('preset-save').props.disabled === true)
  check('添加预设禁用', harness.byData('preset-add').props.disabled === true)
  check('不遮蔽原生模型选择器', harness.seatRegistration() === undefined)
})

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
