/**
 * dsh-team-model —— 客户端两处 UI：
 *   1. 设置页（`settings.section` 槽位）——协作模式 / 队友模型路由 / 模型预设。
 *   2. 对话框模型选择器（遮蔽宿主 `conversation.input.model` single 槽）——只列模型预设。
 *
 * 设置页一页三件事：
 *   1. **协作模式**：新开始的会话是否默认启用智能体团队协作（默认关闭）。开关即时保存，
 *      只写偏好，绝不重写模型路由。
 *   2. **队友模型路由**：给所有非 Lead 队友选一套模型路由，提供商 / 模型 / 思考强度三项
 *      各自可留空（和主对话里的模型选择器同源目录、同一套语义）：
 *      · 提供商留空 = 跟随主对话（队友继承 Lead 的路由）
 *      · 模型留空 = 未选完，不能保存
 *      · 思考强度留空 = 交给模型默认
 *   Lead 永远跟随主对话，本页不提供它的路由控件。
 *
 * 说明文字（作用范围、字段含义、配置文件位置）收进标题旁的「?」：悬停或键盘聚焦展开，
 * 点击固定（再点或点别处收起，Esc 收起）；读屏器读的是一份常驻的屏外等价说明，不依赖
 * 悬浮层是否可见。状态、诊断与「选了提供商没选模型」这类即时反馈仍直接显示在页面上。
 * 样式只用宿主主题 token，随明暗主题切换。
 *
 * 通信：同源 fetch → host `webServer` 路由 `/team-model/api/*`。两个写入入口刻意分开：
 *  · `POST /config`：完整配置快照（路由 + 两个偏好），「保存」「跟随主对话」使用
 *  · `POST /preference`：只写偏好，服务端读当前路由后合并，即时开关使用
 * 读取状态是判别联合：只有 ready 才能编辑与写回。加载中或加载失败时保存/跟随/开关
 * 一律禁用（handler 自身也拦），避免用空表单覆盖磁盘上的既有配置。
 */
import * as React from 'react'
import { createPortal } from 'react-dom'

type ClientContext = {
  slots: any
  effect: (fn: () => () => void, label?: string) => void
  /** Cordis 服务注入（真实宿主上存在；测试脚手架按需提供）。 */
  inject?: (names: string[], callback: (scope: any) => void) => void
  /** 同步取服务（如 `sessions`）。 */
  get?: (name: string) => any
}

export const inject = ['slots']

const BASE = '/team-model/api'

interface ReasoningInfo {
  efforts: Array<{ id: string; name: string }>
  defaultEffort?: string
}

interface ModelEntry {
  id: string
  name: string
  reasoning?: ReasoningInfo
}

interface ProviderGroup {
  id: string
  name: string
  models: ModelEntry[]
}

interface Route {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
}

interface TeamModelState {
  ok?: boolean
  lead?: string
  route?: Route | null
  /** 生效来源：store / config / inherit / invalid。 */
  source?: string
  /** 配置文件存在但不合法时 Host 给出的诊断，必须显示给用户。 */
  diagnostic?: string
  /** 范围偏好：普通子代理是否也走这套配置；旧 Host 不返回时按 false。 */
  includeSubagents?: boolean
  /** 新会话是否默认启用团队协作；旧 Host 不返回时按 false。 */
  defaultTeamEnabled?: boolean
  /** 当前部署是否具备团队能力（内置 agent-team 服务）；旧 Host 不返回时按可用处理。 */
  teamAvailable?: boolean
  /** 文件状态：absent / present / invalid。 */
  file?: string
  store?: string
  error?: string
}

interface CatalogResult {
  ok?: boolean
  groups?: ProviderGroup[]
  error?: string
}

interface SaveResult {
  ok?: boolean
  error?: string
  route?: Route | null
  /** Host 归一化后的范围偏好；旧 Host 不返回时保持当前选择。 */
  includeSubagents?: boolean
  /** Host 归一化后的新会话团队偏好；旧 Host 不返回时保持当前选择。 */
  defaultTeamEnabled?: boolean
  store?: string
  /** 写成功后 Host 重新解析出的配置元信息（旧 Host 不返回时保持页面当前值）。 */
  source?: string
  file?: string
  teamAvailable?: boolean
  diagnostic?: string
}

/** 最近一次与服务端一致的配置快照；表单草稿只在「保存」时提交。 */
interface SavedConfig {
  provider: string
  model: string
  reasoningEffort: string
  maxTokens: number
  includeSubagents: boolean
  defaultTeamEnabled: boolean
}

/** 设置页的读取状态：加载中 / 失败 / 就绪，三种状态各自只带合法的数据。 */
type Load =
  | { step: 'loading' }
  | { step: 'failed'; error: string }
  | { step: 'ready'; groups: ProviderGroup[]; store: string; source: string; teamAvailable: boolean; diagnostic?: string }

/** 状态行的语气：error 用错误色，warn 用警告色，其余用弱化色。 */
type StatusKind = 'info' | 'error' | 'warn'

function message(error: unknown): string {
  return String((error as Error)?.message ?? error)
}

/**
 * 读一次接口，把 HTTP 状态与 `ok:false` 都转成异常，由调用方显式呈现。
 * @param path - `/team-model/api` 下的路径。
 * @param init - fetch 选项。
 * @returns 通过校验的响应体。
 */
async function request<T extends { ok?: boolean; error?: string }>(path: string, init?: any): Promise<T> {
  const response = await fetch(BASE + path, init)
  let body: any
  try {
    body = await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}：响应不是 JSON`)
  }
  if (response.ok !== true) throw new Error(body?.error === undefined ? `HTTP ${response.status}` : String(body.error))
  if (body?.ok !== true) throw new Error(body?.error === undefined ? '接口未返回 ok' : String(body.error))
  return body as T
}

// ── 对话框模型预设 ──────────────────────────────────────────────────────────

/** 一条模型预设（与 Host `GET /presets` 同形）：命名的 provider/model/(reasoningEffort)。 */
interface Preset {
  name: string
  provider: string
  model: string
  reasoningEffort?: string
}

/** 预设条数上限（与 Host 校验一致）。 */
const PRESET_LIMIT = 12

/** 设置页表单里的一行草稿：思考强度用空串表示「模型默认（不指定）」。 */
interface PresetDraft {
  name: string
  provider: string
  model: string
  effort: string
}

/** `/presets` 的响应体（`request` 要求带 ok/error 判别字段）。 */
interface PresetResult {
  ok?: boolean
  error?: string
  presets?: Preset[]
}

/** 预设列表的客户端共享状态：设置页保存后，对话框选择器立刻跟随，不需要刷新页面。 */
interface PresetStoreState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  presets: Preset[]
  error: string
}

let presetState: PresetStoreState = { status: 'idle', presets: [], error: '' }
const presetListeners = new Set<() => void>()

/** 读取当前预设快照（模块级只读值；订阅用 {@link subscribePresets}）。 */
function presetSnapshot(): PresetStoreState {
  return presetState
}

function publishPresets(next: PresetStoreState): void {
  presetState = next
  for (const listener of Array.from(presetListeners)) {
    try {
      listener()
    } catch {
      /* 单个订阅者出错不影响其他订阅者与状态发布 */
    }
  }
}

/**
 * 订阅预设列表变化。
 * @param listener - 变化回调。
 * @returns 退订函数。
 */
function subscribePresets(listener: () => void): () => void {
  presetListeners.add(listener)
  return () => {
    presetListeners.delete(listener)
  }
}

/**
 * 读一次 `/presets`。失败时发布空列表：对话框选择器随后撤下自己、回落到宿主原生
 * 模型选择器，不会把用户锁死在一个空菜单里。
 */
async function refreshPresets(): Promise<void> {
  publishPresets({ status: 'loading', presets: presetState.presets, error: '' })
  try {
    const body = await request<PresetResult>('/presets')
    publishPresets({ status: 'ready', presets: Array.isArray(body.presets) ? body.presets : [], error: '' })
  } catch (error) {
    publishPresets({ status: 'error', presets: [], error: message(error) })
  }
}

/** 服务端预设 → 表单草稿。 */
function toPresetDraft(preset: Preset): PresetDraft {
  return { name: preset.name, provider: preset.provider, model: preset.model, effort: preset.reasoningEffort ?? '' }
}

/** 表单草稿 → 提交给服务端的预设（名称去空白；思考强度空串表示不指定）。 */
function draftToPreset(row: PresetDraft): Preset {
  return {
    name: row.name.trim(),
    provider: row.provider,
    model: row.model,
    ...(row.effort === '' ? {} : { reasoningEffort: row.effort }),
  }
}

/** 两份预设列表是否语义相同（忽略思考强度 undefined 与 '' 的差别）。 */
function samePresetList(left: Preset[], right: Preset[]): boolean {
  if (left.length !== right.length) return false
  return left.every((entry, index) => {
    const other = right[index]
    return entry.name === other?.name
      && entry.provider === other?.provider
      && entry.model === other?.model
      && (entry.reasoningEffort ?? '') === (other?.reasoningEffort ?? '')
  })
}

/** 单文件样式：随组件挂载渲染、卸载即移除；只引用宿主主题 token。 */
const STYLE = `
.dtm-root { display: flex; flex-direction: column; gap: 20px; width: 100%; max-width: 720px; color: var(--dsw-alias-label-primary); }
.dtm-heading { margin: 0; font-size: 18px; font-weight: 600; line-height: 26px; }
.dtm-intro { margin: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.dtm-alert { display: flex; align-items: flex-start; gap: 10px; margin: 0; padding: 8px 10px; border: 0.5px solid var(--dsw-alias-state-error-primary); border-radius: var(--dsw-radius-md); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dtm-alertText { flex: 1; min-width: 0; }
.dtm-retry { flex: none; height: 24px; padding: 0 10px; border: 0.5px solid currentColor; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
.dtm-card { display: flex; flex-direction: column; gap: 14px; padding: 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); }
.dtm-cardHead { display: flex; align-items: center; gap: 2px; }
.dtm-cardTitle { margin: 0; font-size: 14px; font-weight: 600; line-height: 22px; }
.dtm-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.dtm-rowText { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dtm-rowTitle { display: flex; align-items: center; gap: 2px; font-size: 13px; font-weight: 500; line-height: 20px; }
.dtm-rowDesc { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.dtm-rowDesc[data-kind='error'] { color: var(--dsw-alias-state-error-primary); }
.dtm-rowDesc[data-kind='warn'] { color: var(--dsw-alias-label-primary); }
.dtm-rowHint { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dtm-field { display: flex; flex-direction: column; gap: 6px; }
.dtm-label { display: flex; align-items: center; gap: 2px; }
.dtm-labelText { font-size: 13px; font-weight: 500; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dtm-selectWrap { position: relative; display: flex; align-items: center; }
.dtm-select { box-sizing: border-box; width: 100%; height: 34px; padding: 0 32px 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; appearance: none; -webkit-appearance: none; cursor: pointer; }
.dtm-select:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.dtm-select:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.dtm-chevron { position: absolute; right: 10px; display: flex; pointer-events: none; color: var(--dsw-alias-label-tertiary); }
.dtm-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
.dtm-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.dtm-switch:disabled { cursor: default; opacity: 0.5; }
.dtm-switch:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dtm-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.dtm-switch[aria-checked='false'] .dtm-thumb { background: var(--dsw-alias-switch-thumb); }
.dtm-switch[aria-checked='true'] .dtm-thumb { transform: translateX(16px); }
.dtm-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.dtm-primary { box-sizing: border-box; height: 32px; appearance: none; border: 1px solid transparent; border-radius: var(--dsw-radius-md); padding: 0 14px; font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3); }
.dtm-primary:disabled { opacity: 0.4; cursor: default; }
.dtm-secondary { box-sizing: border-box; height: 32px; appearance: none; padding: 0 13px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; cursor: pointer; }
.dtm-secondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dtm-secondary:disabled { opacity: 0.4; cursor: default; }
.dtm-primary:focus-visible, .dtm-secondary:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dtm-status { min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.dtm-status[data-kind='error'] { color: var(--dsw-alias-state-error-primary); }
.dtm-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dtm-foot { display: flex; align-items: center; gap: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dtm-info { position: relative; display: inline-flex; flex: none; }
.dtm-infoBtn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.dtm-infoBtn:hover, .dtm-info[data-pinned='true'] .dtm-infoBtn { background: var(--dsw-alias-bg-layer-4); color: var(--dsw-alias-label-secondary); }
.dtm-infoBtn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dtm-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
.dtm-tip { position: absolute; top: calc(100% + 6px); z-index: 40; visibility: hidden; opacity: 0; pointer-events: none; width: 300px; max-width: min(300px, calc(100vw - 96px)); padding: 8px 10px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-overlay); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 400; line-height: 18px; text-align: left; white-space: normal; overflow-wrap: anywhere; }
:where(.dtm-tip[data-align='start']) { left: 0; }
:where(.dtm-tip[data-align='end']) { right: 0; }
:where(.dtm-tip[data-side='top']) { top: auto; bottom: calc(100% + 6px); }
.dtm-info:hover .dtm-tip, .dtm-info:focus-within .dtm-tip, .dtm-info[data-pinned='true'] .dtm-tip { visibility: visible; opacity: 1; }
.dtm-info[data-pinned='true'] .dtm-tip { pointer-events: auto; }
/* 窄屏（设置面板全屏）里悬浮层没有横向空间：改成贴底浮层，点「?」固定后即可阅读。
   平台排除条件与宿主 SettingsRoot 的全屏布局一致：macOS / Windows 自绘标题栏仍用桌面面板。 */
@media (max-width: 600px) {
  html:not([data-windows-titlebar]):not([data-platform='darwin']) .dtm-tip {
    position: fixed; top: auto; right: 16px; bottom: 16px; left: 16px; width: auto; max-width: none; z-index: 80; padding: 10px 12px;
  }
}
/* ── 模型预设卡片 ── */
.dtm-presetList { display: flex; flex-direction: column; gap: 10px; }
.dtm-presetRow { display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dtm-presetHead { display: flex; align-items: center; gap: 8px; }
.dtm-presetHead .dtm-input { flex: 1; }
.dtm-presetGrid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.dtm-input { box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.5; }
.dtm-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }
.dtm-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.dtm-presetRemove { flex: 0 0 auto; height: 34px; }
`

/**
 * 对话框预设选择器的样式：尺寸/字体/圆角与宿主原生模型选择器一致（28px 高、13/20、
 * caption 色思考强度），菜单 portal 到 body 用固定定位。
 * 两个 `--dsh-composer-model-*` 变量由 composer 工具行写入：行放不下时折叠成图标。
 */
const SEAT_STYLE = `
.dtm-seatRoot { position: relative; display: flex; min-width: 0; }
.dtm-seatTrigger { display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 360px; height: 28px; padding: 0 4px 0 8px; border: none; border-radius: var(--dsw-radius-sm); outline: none; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; font-weight: 400; cursor: pointer; }
@media (hover: hover) { .dtm-seatTrigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.dtm-seatTrigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dtm-seatTrigger:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
.dtm-seatIcon { display: var(--dsh-composer-model-icon-display, none); flex: 0 0 auto; }
.dtm-seatLabel { display: var(--dsh-composer-model-text-display, block); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dtm-seatEffort { display: var(--dsh-composer-model-text-display, block); flex-shrink: 1000; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-caption); }
.dtm-seatChevron { flex: 0 0 auto; color: var(--dsw-alias-label-caption); transition: transform 120ms ease; }
.dtm-seatChevron[data-open='true'] { transform: rotate(180deg); }
.dtm-seatMenu { box-sizing: border-box; position: fixed; z-index: 1100; display: flex; flex-direction: column; width: fit-content; min-width: min(240px, calc(100vw - 24px)); max-width: min(420px, calc(100vw - 24px)); overflow: hidden; padding: 4px; border: 0; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-overlay); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-primary); }
.dtm-seatList { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: auto; }
.dtm-seatOption { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer; }
@media (hover: hover) { .dtm-seatOption:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.dtm-seatOption:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
.dtm-seatOption:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
.dtm-seatOptionCopy { display: flex; flex-direction: column; gap: 1px; flex: 1; min-width: 0; }
.dtm-seatOptionName { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dtm-seatOptionDetail { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.dtm-seatCheck { flex: 0 0 auto; display: flex; width: 16px; height: 16px; color: var(--dsw-alias-state-business-primary); }
.dtm-seatNote { padding: 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.dtm-seatError { margin: 0 0 3px; padding: 6px 7px; border-radius: var(--dsw-radius-md); color: var(--dsw-alias-state-error-primary); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
`

/** composer 行放不下时显示的模型图标（默认隐藏，由工具行的显示变量控制）。 */
function seatModelIcon(): any {
  return React.createElement(
    'svg',
    { className: 'dtm-seatIcon', width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', 'data-icon': 'model-preset' },
    React.createElement('path', { d: 'M5.6 3.2h4.8l3.2 3.2v4.8l-3.2 3.2H5.6L2.4 11.2V6.4L5.6 3.2Z', stroke: 'currentColor' }),
    React.createElement('path', { d: 'M5.8 6.4h4.4M5.8 8.6h4.4', stroke: 'currentColor' }),
  )
}

/** 触发按钮右侧的下拉箭头。 */
function seatChevronIcon(open: boolean): any {
  return React.createElement(
    'svg',
    { className: 'dtm-seatChevron', 'data-open': open ? 'true' : undefined, width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    React.createElement('path', { d: 'M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6', stroke: 'currentColor' }),
  )
}

/** 命中当前选择时的勾选标记。 */
function seatCheckIcon(): any {
  return React.createElement(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    React.createElement('path', { d: 'M3.2 8.6 6.2 11.4 12.8 4.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
  )
}

/** 从模型目录里按 provider/model id 找一条模型；目录尚未加载时返回 undefined。 */
function catalogModel(groups: any[], provider: string, model: string): any {
  for (const group of groups ?? []) {
    if (group?.id !== provider) continue
    for (const entry of group.models ?? []) {
      if (entry?.id === model) return entry
    }
  }
  return undefined
}

/** 当前选择的展示名：模型名 + 思考强度名；目录里没有时退回原始 id。 */
function selectionLabels(groups: any[], selection: any): { model: string; effort?: string } {
  if (selection === null || selection === undefined) return { model: '选择预设' }
  const entry = catalogModel(groups, selection.provider, selection.model)
  const model = String(entry?.name ?? selection.model ?? '选择预设')
  const effortId = selection.reasoningEffort ?? entry?.reasoning?.defaultEffort
  if (effortId === undefined) return { model }
  const effort = (entry?.reasoning?.efforts ?? []).find((level: any) => level?.id === effortId)?.name ?? String(effortId)
  return { model, effort: String(effort) }
}

/** 一条预设的副标题：模型名 · 思考强度名（目录里没有时退回 id）。 */
function presetDetail(groups: any[], preset: Preset): string {
  const entry = catalogModel(groups, preset.provider, preset.model)
  const model = String(entry?.name ?? preset.model)
  if (preset.reasoningEffort === undefined) return model
  const effort = (entry?.reasoning?.efforts ?? []).find((level: any) => level?.id === preset.reasoningEffort)?.name ?? preset.reasoningEffort
  return model + ' · ' + String(effort)
}

/**
 * 当前选择是否正好是这条预设。
 * 按显式思考强度比较：预设留空表示「不指定」，不等同于模型的默认档位（与原生选择器
 * 把「Default」和具体档位分成两行一致）。
 */
function presetMatches(preset: Preset, selection: any): boolean {
  if (selection === null || selection === undefined) return false
  if (preset.provider !== selection.provider || preset.model !== selection.model) return false
  return (preset.reasoningEffort ?? '') === (selection.reasoningEffort ?? '')
}

/** 会话是否允许模型选择：被 address 的 subagent 会话与宿主原生选择器一样不提供。 */
function seatAvailable(sessions: any, sessionId: any): boolean {
  if (sessions === undefined || sessions === null || typeof sessions.subagentAddress !== 'function') return true
  try {
    return sessions.subagentAddress(sessionId) === undefined
  } catch {
    return true
  }
}

function infoTipIcon(): any {
  return React.createElement(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': 'true', 'data-icon': 'info-outline' },
    React.createElement('path', {
      fill: 'currentColor',
      d: 'M12.5757 7.00012C12.5757 3.92085 10.0794 1.42463 7.00012 1.42456C3.9208 1.42456 1.42456 3.9208 1.42456 7.00012C1.42463 10.0794 3.92085 12.5757 7.00012 12.5757C10.0793 12.5756 12.5756 10.0793 12.5757 7.00012ZM13.8002 7.00012C13.8001 10.7559 10.7559 13.8001 7.00012 13.8002C3.2443 13.8002 0.199291 10.7559 0.199219 7.00012C0.199219 3.24426 3.24426 0.199219 7.00012 0.199219C10.7559 0.199291 13.8002 3.2443 13.8002 7.00012Z',
    }),
    React.createElement('path', { fill: 'currentColor', d: 'M7.6127 3.18921V4.55986H6.38735V3.18921H7.6127Z' }),
    React.createElement('path', { fill: 'currentColor', d: 'M7.6127 5.68921V10.8109H6.38735V5.68921H7.6127Z' }),
  )
}

/** 标题旁的「?」：悬停/聚焦预览，点击固定；固定状态由页面顶层持有，便于测试与外部点击收起。 */
function infoTip(props: {
  id: string
  label: string
  text: string
  align: 'start' | 'end'
  side: 'bottom' | 'top'
  open: boolean
  onToggle: (event: any) => void
  onEscape: (event: any) => void
}): any {
  return React.createElement(
    'span',
    { className: 'dtm-info', 'data-pinned': props.open ? 'true' : undefined },
    React.createElement(
      'button',
      {
        type: 'button',
        className: 'dtm-infoBtn',
        'data-dtm': 'info:' + props.id,
        'aria-label': props.label,
        'aria-pressed': props.open,
        'aria-describedby': 'dtm-desc-' + props.id,
        onClick: props.onToggle,
        onKeyDown: (event: any) => {
          if (event.key !== 'Escape') return
          props.onEscape(event)
        },
      },
      infoTipIcon(),
    ),
    // 读屏器等价的屏外说明：悬浮层用 visibility 隐藏，不能作为唯一的可访问说明。
    React.createElement('span', { id: 'dtm-desc-' + props.id, className: 'dtm-sr' }, props.text),
    React.createElement(
      'span',
      {
        id: 'dtm-tip-' + props.id,
        className: 'dtm-tip',
        'data-align': props.align,
        'data-side': props.side,
        'data-dtm': 'tip:' + props.id,
        'aria-hidden': 'true',
        // 固定后可阅读/选择文字：点气泡本身不触发“点页面别处收起”。
        onClick: (event: any) => event.stopPropagation(),
      },
      props.text,
    ),
  )
}

/** 开关：role=switch + aria-checked，视觉状态只由 aria-checked 决定（同宿主 Switch 语义）。 */
function Switch(props: { name: string; label: string; checked: boolean; disabled: boolean; onChange: (next: boolean) => void }): any {
  return React.createElement(
    'button',
    {
      type: 'button',
      role: 'switch',
      'aria-checked': props.checked,
      'aria-label': props.label,
      'data-dtm': props.name,
      className: 'dtm-switch',
      disabled: props.disabled,
      onClick: () => {
        if (props.disabled) return
        props.onChange(!props.checked)
      },
    },
    React.createElement('span', { className: 'dtm-thumb' }),
  )
}

/** 原生 select + 宿主同款下拉箭头（不引入客户端 primitives）。 */
function Select(props: {
  name: string
  label: string
  value: string
  disabled: boolean
  describedBy?: string
  options: Array<{ value: string; label: string }>
  onChange: (next: string) => void
}): any {
  return React.createElement(
    'div',
    { className: 'dtm-selectWrap' },
    React.createElement(
      'select',
      {
        id: 'dtm-' + props.name,
        className: 'dtm-select',
        'data-dtm': props.name,
        'aria-label': props.label,
        ...(props.describedBy === undefined ? {} : { 'aria-describedby': props.describedBy }),
        value: props.value,
        disabled: props.disabled,
        onChange: (event: any) => props.onChange(event.target.value as string),
      },
      props.options.map((option) => React.createElement('option', { key: option.value, value: option.value }, option.label)),
    ),
    React.createElement(
      'svg',
      { className: 'dtm-chevron', width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
      React.createElement('path', {
        d: 'M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6',
        stroke: 'currentColor',
      }),
    ),
  )
}

/** 设置页组件：协作模式开关 + 队友模型路由表单 + 对话框模型预设。 */
function TeamModelSection(): any {
  const [load, setLoad] = React.useState<Load>({ step: 'loading' })
  const [provider, setProvider] = React.useState('')
  const [model, setModel] = React.useState('')
  const [effort, setEffort] = React.useState('')
  const [maxTokens, setMaxTokens] = React.useState(0)
  /** 范围偏好：普通子代理是否也走这套配置；旧 Host 不返回时保持 false。 */
  const [includeSubagents, setIncludeSubagents] = React.useState(false)
  /** 新会话默认启用团队协作；旧 Host 不返回时保持 false。 */
  const [defaultTeam, setDefaultTeam] = React.useState(false)
  const [status, setStatus] = React.useState('')
  const [statusKind, setStatusKind] = React.useState<StatusKind>('info')
  const [summary, setSummary] = React.useState('读取中…')
  const [defaultStatus, setDefaultStatus] = React.useState('读取中…')
  const [defaultStatusKind, setDefaultStatusKind] = React.useState<StatusKind>('info')
  /** 偏好状态是否来自一次用户操作：只有这时才做 live region 播报，避免加载时读屏重复。 */
  const [defaultLive, setDefaultLive] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [defaultBusy, setDefaultBusy] = React.useState(false)
  /** 当前被点击固定的「?」说明 id；空表示没有固定。 */
  const [pinnedTip, setPinnedTip] = React.useState<string | null>(null)
  /** 重试读取时 +1，驱动读取 effect 重新执行。 */
  const [reloadKey, setReloadKey] = React.useState(0)
  /** 对话框模型预设：表单草稿 + 服务端快照；保存后立即推给对话框选择器。 */
  const [presetDrafts, setPresetDrafts] = React.useState<PresetDraft[]>([])
  const [savedPresets, setSavedPresets] = React.useState<Preset[]>([])
  const [presetStatus, setPresetStatus] = React.useState('')
  const [presetStatusKind, setPresetStatusKind] = React.useState<StatusKind>('info')
  /** 预设状态是否来自一次用户操作：只有这时才做 live region 播报。 */
  const [presetLive, setPresetLive] = React.useState(false)
  const [presetBusy, setPresetBusy] = React.useState(false)
  /** 预设写入的同步写闸（与路由/偏好互斥，避免互相覆盖）。 */
  const presetWriting = React.useRef(false)
  /** 旧 Host / 尚未重启的 Host 没有 /presets：页面仍可用，只禁用预设卡片。 */
  const [presetUnavailable, setPresetUnavailable] = React.useState('')
  /** 卸载后不再写状态：晚到的响应一律丢弃。 */
  const writable = React.useRef(true)
  /** 同步写闸：setState 之前的连点也不会重复提交。 */
  const writing = React.useRef(false)
  /** 即时开关的写闸（与表单保存互斥，避免互相覆盖）。 */
  const savingDefault = React.useRef(false)
  /** 服务端已确认的配置快照；表单草稿只在保存时提交。 */
  const saved = React.useRef<SavedConfig>({
    provider: '', model: '', reasoningEffort: '', maxTokens: 0, includeSubagents: false, defaultTeamEnabled: false,
  })

  React.useEffect(() => {
    writable.current = true
    return () => {
      writable.current = false
    }
  }, [])

  // 点固定后的「?」：点页面别处收起（按钮自身的点击会 stopPropagation）。
  React.useEffect(() => {
    if (pinnedTip === null || typeof document === 'undefined') return
    const close = (): void => setPinnedTip(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [pinnedTip])

  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [catalog, state] = await Promise.all([
          request<CatalogResult>('/catalog'),
          request<TeamModelState>('/state'),
        ])
        // 预设接口按「可选能力」读取：客户端半部可能先于 Host 半部热更新，
        // 此时旧 Host 没有 /presets，设置页其余部分仍必须可用。
        let presetsResult: PresetResult | undefined
        let presetsError = ''
        try {
          presetsResult = await request<PresetResult>('/presets')
        } catch (error) {
          presetsError = message(error)
        }
        if (cancelled) return
        const route = state.route ?? null
        const nextInclude = state.includeSubagents === true
        const nextDefaultTeam = state.defaultTeamEnabled === true
        setLoad({
          step: 'ready',
          groups: catalog.groups ?? [],
          store: state.store ?? '',
          source: state.source ?? '',
          teamAvailable: state.teamAvailable !== false,
          ...(state.diagnostic === undefined ? {} : { diagnostic: state.diagnostic }),
        })
        setProvider(route?.provider ?? '')
        setModel(route?.model ?? '')
        setEffort(route?.reasoningEffort ?? '')
        setMaxTokens(route?.maxTokens ?? 0)
        setIncludeSubagents(nextInclude)
        setDefaultTeam(nextDefaultTeam)
        saved.current = {
          provider: route?.provider ?? '',
          model: route?.model ?? '',
          reasoningEffort: route?.reasoningEffort ?? '',
          maxTokens: route?.maxTokens ?? 0,
          includeSubagents: nextInclude,
          defaultTeamEnabled: nextDefaultTeam,
        }
        setDefaultStatus(nextDefaultTeam ? '之后新开始的会话会自动启用团队协作' : '之后新开始的会话不预设团队协作')
        setDefaultStatusKind('info')
        setDefaultLive(false)
        if (presetsResult === undefined) {
          setSavedPresets([])
          setPresetDrafts([])
          publishPresets({ status: 'error', presets: [], error: presetsError })
          setPresetUnavailable(presetsError)
          setPresetStatus('')
          setPresetStatusKind('warn')
          setPresetLive(false)
        } else {
          const loadedPresets = Array.isArray(presetsResult.presets) ? presetsResult.presets : []
          setSavedPresets(loadedPresets)
          setPresetDrafts(loadedPresets.map(toPresetDraft))
          publishPresets({ status: 'ready', presets: loadedPresets, error: '' })
          setPresetUnavailable('')
          setPresetStatus('')
          setPresetStatusKind('info')
          setPresetLive(false)
        }
        setStatus('')
        setStatusKind('info')
        // 配置文件坏掉时 Host 会带 diagnostic 且不生效，别谎称「跟随主对话」。
        if (state.diagnostic !== undefined || state.source === 'invalid') {
          setSummary('配置文件无效，当前不会覆写队友模型')
        } else {
          setSummary(route === null ? '当前：队友跟随主对话模型' : '当前：队友走独立配置')
        }
      } catch (error) {
        if (cancelled) return
        const reason = message(error)
        setLoad({ step: 'failed', error: reason })
        setSummary('')
        setDefaultStatus('读取失败')
        setDefaultStatusKind('error')
        setDefaultLive(false)
        setPresetStatus('读取失败')
        setPresetStatusKind('error')
        setPresetLive(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const ready = load.step === 'ready'
  const groups = load.step === 'ready' ? load.groups : []
  const source = load.step === 'ready' ? load.source : ''
  const teamAvailable = load.step === 'ready' ? load.teamAvailable : false
  const diagnostic = load.step === 'ready' ? load.diagnostic : undefined
  const invalidConfig = ready && source === 'invalid'
  const group = groups.find((entry) => entry.id === provider)
  const modelEntry = group?.models.find((entry) => entry.id === model)
  const efforts = modelEntry?.reasoning?.efforts ?? []
  const incomplete = provider !== '' && model === ''
  /** 表单草稿与服务端快照是否有差异；没有差异时「保存」禁用。 */
  const dirty = provider !== saved.current.provider
    || model !== saved.current.model
    || effort !== saved.current.reasoningEffort
    || includeSubagents !== saved.current.includeSubagents
  /** 读取未结束或失败、以及任一写入进行中，都不允许任何写操作。 */
  const blocked = !ready || busy || defaultBusy || presetBusy
  /** 默认团队开关还要求团队能力可用、配置文件可解析。 */
  const preferenceBlocked = blocked || !teamAvailable || invalidConfig
  const followDisabled = blocked || (invalidConfig ? false : saved.current.provider === '' && saved.current.model === '' && !dirty)

  // ── 模型预设的草稿校验 ────────────────────────────────────────────────
  const presetValues = presetDrafts.map(draftToPreset)
  const presetIncomplete = presetValues.some((preset) => preset.name === '' || preset.provider === '' || preset.model === '')
  const presetNames = presetValues.map((preset) => preset.name).filter((name) => name !== '')
  const presetDuplicate = new Set(presetNames).size !== presetNames.length
  /** 预设草稿与服务端快照是否有差异；没有差异时「保存预设」禁用。 */
  const presetDirty = !samePresetList(presetValues, savedPresets)
  /** 读未完成、任一写入进行中、配置文件无效、或 Host 没有预设接口时都不能写预设。 */
  const presetBlocked = blocked || invalidConfig || presetUnavailable !== ''
  /** 每一行预设自己的下拉选项（未知的已保存值给只读兜底项，不会被静默清空）。 */
  const presetRows = presetDrafts.map((row, index) => {
    const rowGroup = groups.find((entry) => entry.id === row.provider)
    const rowModel = rowGroup?.models.find((entry) => entry.id === row.model)
    const rowEfforts = rowModel?.reasoning?.efforts ?? []
    const providerOptions = [{ value: '', label: '（选择提供商）' }].concat(
      groups.map((entry) => ({ value: entry.id, label: entry.name === entry.id ? entry.id : `${entry.name} (${entry.id})` })),
    )
    if (row.provider !== '' && rowGroup === undefined) {
      providerOptions.push({ value: row.provider, label: `已保存：${row.provider}（当前目录未列出）` })
    }
    const modelOptions = [{ value: '', label: row.provider === '' ? '（先选提供商）' : '（选择模型）' }].concat(
      (rowGroup?.models ?? []).map((entry) => ({ value: entry.id, label: `${entry.name} (${entry.id})` })),
    )
    if (row.model !== '' && rowModel === undefined) {
      modelOptions.push({ value: row.model, label: `已保存：${row.model}（当前提供商未列出）` })
    }
    const effortOptions = [{ value: '', label: '模型默认（不指定）' }].concat(
      rowEfforts.map((level) => ({ value: level.id, label: `${level.name} (${level.id})` })),
    )
    if (row.effort !== '' && rowEfforts.every((level) => level.id !== row.effort)) {
      effortOptions.push({ value: row.effort, label: `已保存：${row.effort}（当前模型未声明）` })
    }
    return { row, index, providerOptions, modelOptions, effortOptions, rowModel, rowEfforts }
  })
  const presetStatusText = presetUnavailable !== ''
    ? '预设接口不可用'
    : presetStatus !== ''
      ? presetStatus
      : load.step === 'loading'
        ? '读取中…'
        : load.step === 'failed'
          ? ''
          : presetDirty
            ? '有未保存的预设更改'
            : presetDrafts.length === 0
              ? '当前没有预设'
              : `当前 ${presetDrafts.length} 个预设`
  const presetStatusKindShown: StatusKind = presetStatus !== '' ? presetStatusKind : 'info'

  /**
   * 把写响应里的配置元信息合并进读取状态：写成功后 invalid / 能力状态必须跟着刷新，
   * 否则页面会停在「需要修复」的死胡同里。
   */
  function applyMeta(meta: { store?: string; source?: string; teamAvailable?: boolean; diagnostic?: string }): void {
    setLoad((current) => {
      if (current.step !== 'ready') return current
      return {
        ...current,
        store: meta.store ?? current.store,
        source: meta.source ?? current.source,
        teamAvailable: meta.teamAvailable ?? current.teamAvailable,
        ...(meta.diagnostic === undefined ? { diagnostic: undefined } : { diagnostic: meta.diagnostic }),
      }
    })
  }

  /** 写成功后的共同收尾：刷新服务端快照基线、元信息与「当前」摘要，但不动表单草稿。 */
  function acceptSave(result: SaveResult, fallbackIncludeSubagents: boolean): void {
    const route = result.route ?? null
    saved.current = {
      provider: route?.provider ?? '',
      model: route?.model ?? '',
      reasoningEffort: route?.reasoningEffort ?? '',
      maxTokens: route?.maxTokens ?? 0,
      includeSubagents: result.includeSubagents ?? fallbackIncludeSubagents,
      defaultTeamEnabled: result.defaultTeamEnabled ?? saved.current.defaultTeamEnabled,
    }
    applyMeta(result)
    setSummary(route === null ? '当前：队友跟随主对话模型' : '当前：队友走独立配置')
  }

  /** 表单有编辑时清掉上一次操作的文案，让「有未保存的更改」重新可见。 */
  function markEdited(): void {
    if (status !== '') setStatus('')
  }

  /**
   * 写失败（或结果不明）后回读 `/state` 对账：写可能已在服务端落盘、只是响应丢了。
   * 只对齐服务端快照与默认团队偏好，不动表单里未保存的路由草稿。
   * @returns 服务端确认的新偏好；读取失败时返回 undefined。
   */
  async function reconcileState(): Promise<boolean | undefined> {
    const state = await request<TeamModelState>('/state')
    if (!writable.current) return undefined
    const route = state.route ?? null
    const confirmed = state.defaultTeamEnabled === true
    saved.current = {
      provider: route?.provider ?? '',
      model: route?.model ?? '',
      reasoningEffort: route?.reasoningEffort ?? '',
      maxTokens: route?.maxTokens ?? 0,
      includeSubagents: state.includeSubagents === true,
      defaultTeamEnabled: confirmed,
    }
    setDefaultTeam(confirmed)
    applyMeta({
      store: state.store,
      source: state.source,
      teamAvailable: state.teamAvailable,
      diagnostic: state.diagnostic,
    })
    setSummary(route === null ? '当前：队友跟随主对话模型' : '当前：队友走独立配置')
    return confirmed
  }

  async function save(): Promise<void> {
    if (!ready || writing.current || savingDefault.current || incomplete || !dirty) return
    writing.current = true
    setBusy(true)
    const routeChanged = provider !== saved.current.provider
      || model !== saved.current.model
      || effort !== saved.current.reasoningEffort
    try {
      // 团队偏好由 /preference 独占维护：这里不带该字段，服务端缺省即保留当前值，
      // 避免用页面旧快照覆盖别的标签页/页面外对该偏好的修改。
      const result = await request<SaveResult>('/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, model, reasoningEffort: effort, maxTokens, includeSubagents }),
      })
      if (!writable.current) return
      // 服务端会归一化（向下取整、丢弃 0），以返回值为准更新基线。
      setMaxTokens(result.route?.maxTokens ?? 0)
      // 旧 Host 不返回偏好时保留用户当前选择，避免悄悄改回 false。
      if (result.includeSubagents !== undefined) setIncludeSubagents(result.includeSubagents)
      if (result.defaultTeamEnabled !== undefined) setDefaultTeam(result.defaultTeamEnabled)
      acceptSave(result, includeSubagents)
      setStatusKind('info')
      setStatus(provider === '' ? (routeChanged ? '已切换为跟随主对话模型' : '已保存') : '已保存：之后新建的队友使用该模型')
    } catch (error) {
      if (!writable.current) return
      // 结果不明时回读对账：即使写失败，也把基线/元信息对齐到服务端真实状态。
      try {
        await reconcileState()
      } catch {
        /* 对账失败保持原样，用户可重试 */
      }
      if (!writable.current) return
      setStatusKind('error')
      setStatus('保存失败（已重新读取当前配置）：' + message(error))
    } finally {
      writing.current = false
      if (writable.current) setBusy(false)
    }
  }

  async function followMain(): Promise<void> {
    if (!ready || writing.current || savingDefault.current) return
    const previous = { provider, model, effort, maxTokens, includeSubagents, defaultTeam }
    writing.current = true
    setBusy(true)
    try {
      const result = await request<SaveResult>('/config', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // 明确清空模型路由（三个选择项与输出上限）；两个偏好都不提交，服务端保留当前值。
        body: JSON.stringify({ provider: '', model: '', reasoningEffort: '', maxTokens: 0, includeSubagents }),
      })
      if (!writable.current) return
      setProvider('')
      setModel('')
      setEffort('')
      setMaxTokens(0)
      if (result.includeSubagents !== undefined) setIncludeSubagents(result.includeSubagents)
      if (result.defaultTeamEnabled !== undefined) setDefaultTeam(result.defaultTeamEnabled)
      acceptSave(result, includeSubagents)
      setStatusKind('info')
      setStatus('已切换为跟随主对话模型')
    } catch (error) {
      if (!writable.current) return
      setProvider(previous.provider)
      setModel(previous.model)
      setEffort(previous.effort)
      setMaxTokens(previous.maxTokens)
      setIncludeSubagents(previous.includeSubagents)
      setDefaultTeam(previous.defaultTeam)
      try {
        await reconcileState()
      } catch {
        /* 对账失败保持回滚结果 */
      }
      if (!writable.current) return
      setStatusKind('error')
      setStatus('保存失败（已重新读取当前配置）：' + message(error))
    } finally {
      writing.current = false
      if (writable.current) setBusy(false)
    }
  }

  /** 预设表单有编辑时清掉上一次的操作文案（不动路由卡片的状态行）。 */
  function markPresetEdited(): void {
    if (presetStatus !== '') setPresetStatus('')
  }

  /**
   * 改一行预设草稿。换提供商重置模型与思考强度；换模型重置思考强度——
   * 避免留下与当前提供商/模型对不上的旧值。
   */
  function updatePresetField(index: number, field: 'name' | 'provider' | 'model' | 'effort', value: string): void {
    if (presetBlocked) return
    markPresetEdited()
    setPresetDrafts((rows) => rows.map((row, at) => {
      if (at !== index) return row
      if (field === 'provider') return { ...row, provider: value, model: '', effort: '' }
      if (field === 'model') return { ...row, model: value, effort: '' }
      return { ...row, [field]: value }
    }))
  }

  /** 追加一行空预设；已经在表单里点到上限时不再增加。 */
  function addPreset(): void {
    if (presetBlocked || presetDrafts.length >= PRESET_LIMIT) return
    markPresetEdited()
    setPresetDrafts((rows) => [...rows, { name: '', provider: '', model: '', effort: '' }])
  }

  /** 删除一行预设（草稿级操作，仍需「保存预设」才落盘）。 */
  function removePreset(index: number): void {
    if (presetBlocked) return
    markPresetEdited()
    setPresetDrafts((rows) => rows.filter((_, at) => at !== index))
  }

  /**
   * 保存预设列表。服务端只替换 `presets`，路由与两个偏好沿用当前生效值；成功后
   * 立刻更新模块级共享状态，对话框选择器无需刷新页面就会跟着换。
   */
  async function savePresets(): Promise<void> {
    if (!ready || presetBlocked || presetWriting.current || !presetDirty || presetIncomplete || presetDuplicate) return
    presetWriting.current = true
    setPresetBusy(true)
    setPresetLive(true)
    try {
      const result = await request<PresetResult>('/presets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ presets: presetValues }),
      })
      if (!writable.current) return
      const confirmed = Array.isArray(result.presets) ? result.presets : presetValues
      setSavedPresets(confirmed)
      setPresetDrafts(confirmed.map(toPresetDraft))
      publishPresets({ status: 'ready', presets: confirmed, error: '' })
      setPresetStatusKind('info')
      setPresetStatus(confirmed.length === 0
        ? '已清空预设：对话框恢复宿主原生的完整模型选择器'
        : `已保存 ${confirmed.length} 个预设：对话框的模型选择器现在只列出它们`)
    } catch (error) {
      if (!writable.current) return
      setPresetStatusKind('error')
      setPresetStatus('保存失败：' + message(error))
    } finally {
      presetWriting.current = false
      if (writable.current) setPresetBusy(false)
    }
  }

  /**
   * 即时保存「新会话默认启用团队协作」。走 `/preference` 只写偏好：服务端读当前路由后
   * 合并，因此不携带也不回滚任何路由快照。先乐观更新开关，失败时回读对账或回滚。
   */
  async function toggleDefaultTeam(next: boolean): Promise<void> {
    if (preferenceBlocked || writing.current || savingDefault.current) return
    savingDefault.current = true
    setDefaultBusy(true)
    setDefaultLive(true)
    const previous = defaultTeam
    setDefaultTeam(next)
    const confirmedLabel = next ? '已保存：之后新开始的会话自动启用团队协作' : '已保存：之后新开始的会话不预设团队协作'
    try {
      const result = await request<SaveResult>('/preference', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ defaultTeamEnabled: next }),
      })
      if (!writable.current) return
      const confirmed = result.defaultTeamEnabled ?? next
      setDefaultTeam(confirmed)
      acceptSave(result, saved.current.includeSubagents)
      setDefaultStatusKind('info')
      setDefaultStatus(confirmed ? confirmedLabel : '已保存：之后新开始的会话不预设团队协作')
    } catch (error) {
      if (!writable.current) return
      // 写可能已在服务端落盘、只是响应丢了：先对账，再决定是否回滚。
      let reconciled: boolean | undefined
      try {
        reconciled = await reconcileState()
      } catch {
        reconciled = undefined
      }
      if (!writable.current) return
      if (reconciled === next) {
        setDefaultStatusKind('info')
        setDefaultStatus(confirmedLabel)
      } else {
        setDefaultTeam(previous)
        setDefaultStatusKind('error')
        setDefaultStatus('保存失败：' + message(error))
      }
    } finally {
      savingDefault.current = false
      if (writable.current) setDefaultBusy(false)
    }
  }

  /** 点固定/取消固定说明；点页面别处由 document 监听收起。 */
  function toggleTip(id: string, event: any): void {
    event.stopPropagation()
    setPinnedTip(pinnedTip === id ? null : id)
  }

  /** 悬停层与读屏说明共用的一份提示：悬停预览、点击固定。 */
  const tip = (id: string, label: string, text: string, side: 'bottom' | 'top' = 'bottom', align: 'start' | 'end' = 'start'): any =>
    infoTip({
      id,
      label,
      text,
      side,
      align,
      open: pinnedTip === id,
      onToggle: (event: any) => toggleTip(id, event),
      onEscape: (event: any) => {
        if (pinnedTip !== id) return
        event.preventDefault()
        event.stopPropagation()
        setPinnedTip(null)
        event.currentTarget.blur()
      },
    })

  const title = (text: string, info?: { id: string; label: string; text: string }): any =>
    React.createElement(
      'div',
      { className: 'dtm-rowTitle' },
      text,
      info === undefined ? null : tip(info.id, info.label, info.text),
    )

  const fieldLabel = (text: string, htmlFor: string, info: { id: string; label: string; text: string }): any =>
    React.createElement(
      'div',
      { className: 'dtm-label' },
      React.createElement('label', { className: 'dtm-labelText', htmlFor }, text),
      tip(info.id, info.label, info.text),
    )

  // 已保存但当前目录未列出的 provider / model：给出只读兜底项，避免表单显示空白。
  const providerKnown = groups.some((entry) => entry.id === provider)
  const providerOptions = [{ value: '', label: '跟随主对话（不覆写）' }].concat(
    groups.map((entry) => ({ value: entry.id, label: entry.name === entry.id ? entry.id : `${entry.name} (${entry.id})` })),
  )
  if (provider !== '' && !providerKnown) providerOptions.push({ value: provider, label: `已保存：${provider}（当前目录未列出）` })
  const modelOptions = [{ value: '', label: provider === '' ? '（先选提供商）' : '（选择模型）' }].concat(
    (group?.models ?? []).map((entry) => ({ value: entry.id, label: `${entry.name} (${entry.id})` })),
  )
  if (provider !== '' && model !== '' && modelEntry === undefined) {
    modelOptions.push({ value: model, label: `已保存：${model}（当前提供商未列出）` })
  }
  const effortOptions = efforts.map((level) => ({ value: level.id, label: `${level.name} (${level.id})` }))
  const savedEffortMissing = effort !== '' && efforts.every((level) => level.id !== effort)
  if (savedEffortMissing) effortOptions.push({ value: effort, label: `已保存：${effort}（当前模型未声明）` })

  const routeStatus = status !== ''
    ? status
    : load.step === 'loading'
      ? '读取中…'
      : load.step === 'failed'
        ? ''
        : dirty
          ? '有未保存的更改'
          : summary
  const routeStatusKind = status !== '' ? statusKind : 'info'

  const preferenceStatus = !ready
    ? (load.step === 'failed' ? '读取失败' : '读取中…')
    : !teamAvailable
      ? '当前部署未启用团队协作能力，此开关不会生效'
      : invalidConfig
        ? '配置文件无效，修复后才能修改默认协作模式'
        : defaultStatus
  const preferenceStatusKind: StatusKind = !ready
    ? (load.step === 'failed' ? 'error' : 'info')
    : (!teamAvailable || invalidConfig) ? 'warn' : defaultStatusKind

  const alert = load.step === 'failed'
    ? { text: '读取配置失败：' + load.error, retry: true }
    : diagnostic !== undefined
      ? { text: '配置文件需要修复：' + diagnostic + '（修好后可点「重试」重新读取；或保存一次以覆盖为合法配置）', retry: true }
      : invalidConfig
        ? { text: '配置文件无效，以下为回退值；修好后可点「重试」，或保存一次以覆盖为合法配置。', retry: true }
        : undefined

  return React.createElement(
    'div',
    { className: 'dtm-root', 'data-dtm': 'root' },
    React.createElement('style', { key: 'dtm-style' }, STYLE),
    React.createElement('h2', { className: 'dtm-heading', id: 'dtm-settings-title', tabIndex: -1 }, '团队协作'),
    React.createElement('p', { className: 'dtm-intro' }, '设置新会话默认的协作模式、所有非 Lead 队友共用的模型路由，以及主对话输入框下方只显示预设的模型选择器。'),
    alert === undefined
      ? null
      : React.createElement(
        'div',
        { className: 'dtm-alert', 'data-dtm': 'alert', role: 'alert' },
        React.createElement('span', { className: 'dtm-alertText' }, alert.text),
        alert.retry
          ? React.createElement(
            'button',
            {
              type: 'button',
              className: 'dtm-retry',
              'data-dtm': 'retry',
              onClick: () => {
                setPinnedTip(null)
                setDefaultLive(false)
                setLoad({ step: 'loading' })
                setSummary('读取中…')
                setStatus('')
                setReloadKey((value: number) => value + 1)
                if (typeof document !== 'undefined') {
                  const heading = document.getElementById('dtm-settings-title')
                  if (heading !== null) heading.focus()
                }
              },
            },
            '重试',
          )
          : null,
      ),

    // ── 协作模式 ────────────────────────────────────────────────────────
    React.createElement(
      'section',
      { className: 'dtm-card', 'data-dtm': 'card-mode', 'aria-labelledby': 'dtm-mode-title' },
      React.createElement('div', { className: 'dtm-cardHead' },
        React.createElement('h3', { className: 'dtm-cardTitle', id: 'dtm-mode-title' }, '协作模式'),
      ),
      React.createElement(
        'div',
        { className: 'dtm-row' },
        React.createElement(
          'div',
          { className: 'dtm-rowText' },
          title('新对话默认启用团队协作', {
            id: 'default-team',
            label: '关于新对话默认启用团队协作',
            text: '打开后，新开始的会话自动启用团队协作（共享任务板）；复杂任务效果更好，token 开销也相应更高。恢复、清除或压缩的会话沿用原有选择，不会重新开启团队协作。需要当前部署启用团队协作能力（设置 → 插件）。',
          }),
          React.createElement(
            'span',
            { className: 'dtm-rowDesc', 'data-dtm': 'default-status', 'data-kind': preferenceStatusKind, role: defaultLive ? (preferenceStatusKind === 'error' ? 'alert' : 'status') : undefined },
            preferenceStatus,
          ),
        ),
        Switch({
          name: 'default-team',
          label: '新对话默认启用团队协作',
          checked: defaultTeam,
          disabled: preferenceBlocked,
          onChange: (next: boolean) => {
            if (preferenceBlocked) return
            void toggleDefaultTeam(next)
          },
        }),
      ),
    ),

    // ── 队友模型路由 ───────────────────────────────────────────────────
    React.createElement(
      'section',
      { className: 'dtm-card', 'data-dtm': 'card-route', 'aria-labelledby': 'dtm-route-title' },
      React.createElement(
        'div',
        { className: 'dtm-cardHead' },
        React.createElement('h3', { className: 'dtm-cardTitle', id: 'dtm-route-title' }, '队友模型路由'),
        tip(
          'scope',
          '关于队友模型路由的作用范围',
          '所有新建的非 Lead 队友共用同一套路由；主对话永远跟随自己的模型选择，已存在的队友保持创建时的模型。打开下方「普通子代理也使用此配置」后，内置 subagent / fork 的后台委派也走这套路由；单次调用显式传入的模型参数优先。workflow 的委派与外部模型后端不受影响。',
        ),
      ),
      React.createElement(
        'div',
        { className: 'dtm-field' },
        fieldLabel('提供商', 'dtm-provider', {
          id: 'provider',
          label: '关于提供商',
          text: '留空表示跟随主对话：队友继承 Lead 当前会话的模型。选项来自当前已接入的模型提供商。',
        }),
        Select({
          name: 'provider',
          label: '提供商',
          describedBy: 'dtm-desc-provider',
          value: provider,
          disabled: blocked,
          options: providerOptions,
          onChange: (next: string) => {
            markEdited()
            setProvider(next)
            setModel('')
            setEffort('')
          },
        }),
      ),
      React.createElement(
        'div',
        { className: 'dtm-field' },
        fieldLabel('模型', 'dtm-model', {
          id: 'model',
          label: '关于模型',
          text: '选定提供商后列出该提供商的全部模型；只选了提供商、没选模型时不能保存。',
        }),
        Select({
          name: 'model',
          label: '模型',
          describedBy: 'dtm-desc-model',
          value: model,
          disabled: blocked || provider === '',
          options: modelOptions,
          onChange: (next: string) => {
            markEdited()
            setModel(next)
            setEffort('')
          },
        }),
      ),
      React.createElement(
        'div',
        { className: 'dtm-field' },
        fieldLabel('思考强度', 'dtm-effort', {
          id: 'effort',
          label: '关于思考强度',
          text: '留空交给模型默认；只有当前模型声明了思考强度档位时才有可选项。',
        }),
        Select({
          name: 'effort',
          label: '思考强度',
          describedBy: 'dtm-desc-effort',
          value: effort,
          disabled: blocked || modelEntry === undefined || (efforts.length === 0 && effort === ''),
          options: [{ value: '', label: modelEntry === undefined ? '（先选模型）' : '模型默认（不指定）' }].concat(effortOptions),
          onChange: (next: string) => {
            markEdited()
            setEffort(next)
          },
        }),
      ),
      React.createElement(
        'div',
        { className: 'dtm-row' },
        React.createElement(
          'div',
          { className: 'dtm-rowText' },
          title('普通子代理也使用此配置', {
            id: 'include-subagents',
            label: '关于普通子代理也使用此配置',
            text: '打开后，内置 subagent / subagent_fork 的后台委派也使用这套路由；单次调用显式传入的模型参数优先。已存在的子代理不会被热切换。',
          }),
          React.createElement('span', { className: 'dtm-rowHint' }, '与下方「保存」一起提交'),
        ),
        Switch({
          name: 'include-subagents',
          label: '普通子代理也使用此配置',
          checked: includeSubagents,
          disabled: blocked,
          onChange: (next: boolean) => {
            if (blocked) return
            markEdited()
            setIncludeSubagents(next)
          },
        }),
      ),
      React.createElement(
        'div',
        { className: 'dtm-actions' },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dtm-primary',
            'data-dtm': 'save',
            disabled: blocked || incomplete || !dirty,
            onClick: () => void save(),
          },
          busy ? '保存中…' : '保存',
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dtm-secondary',
            'data-dtm': 'follow',
            disabled: followDisabled,
            onClick: () => void followMain(),
          },
          dirty ? '保存并跟随主对话' : '跟随主对话',
        ),
        React.createElement(
          'span',
          { className: 'dtm-status', 'data-dtm': 'status', 'data-kind': routeStatusKind, role: routeStatusKind === 'error' ? 'alert' : 'status' },
          routeStatus,
        ),
      ),
      incomplete
        ? React.createElement('p', { className: 'dtm-hint', 'data-dtm': 'incomplete' }, '选了提供商还要选模型才能保存；想不覆写就点「跟随主对话」。')
        : null,
      load.step === 'ready' && load.store !== ''
        ? React.createElement(
          'div',
          { className: 'dtm-foot' },
          '配置文件',
          tip(
            'store',
            '关于配置文件位置',
            '设置页把生效配置写入 ' + load.store + '；没有这个文件时跟随主对话或使用部署的初始配置。直接编辑该 JSON 也会立即生效。',
            'top',
          ),
        )
        : null,
    ),

    // ── 模型预设 ────────────────────────────────────────────────────────
    React.createElement(
      'section',
      { className: 'dtm-card', 'data-dtm': 'card-presets', 'aria-labelledby': 'dtm-presets-title' },
      React.createElement(
        'div',
        { className: 'dtm-cardHead' },
        React.createElement('h3', { className: 'dtm-cardTitle', id: 'dtm-presets-title' }, '模型预设'),
        tip(
          'presets',
          '关于模型预设',
          '这里保存的预设会替换主对话输入框下方的模型选择器：只列出预设，点一下就把提供商、模型、思考强度一起切好。预设只影响当前主对话会话的模型选择，不改写队友路由，也不会热切换已存在的队友；想临时用预设之外的模型时，仍可用 /model 命令打开完整模型列表。最多 ' + PRESET_LIMIT + ' 条，名称不能重复。',
        ),
      ),
      React.createElement(
        'p',
        { className: 'dtm-rowDesc' },
        '保存后，输入框下方的模型选择器只显示这些预设；没有预设时仍显示宿主原生的完整模型选择器。',
      ),
      presetDrafts.length === 0
        ? React.createElement('p', { className: 'dtm-hint', 'data-dtm': 'preset-empty' }, '还没有预设。点「添加预设」填好名称、提供商、模型并保存后，对话框才会切换成预设选择器。')
        : React.createElement(
          'div',
          { className: 'dtm-presetList' },
          presetRows.map((entry) => React.createElement(
            'div',
            { className: 'dtm-presetRow', 'data-dtm': 'preset-row-' + entry.index, key: String(entry.index) },
            React.createElement(
              'div',
              { className: 'dtm-presetHead' },
              React.createElement('input', {
                className: 'dtm-input',
                type: 'text',
                value: entry.row.name,
                maxLength: 40,
                placeholder: '预设名称（例如「深度思考」）',
                'aria-label': '第 ' + (entry.index + 1) + ' 条预设的名称',
                'data-dtm': 'preset-name-' + entry.index,
                disabled: presetBlocked,
                onChange: (event: any) => updatePresetField(entry.index, 'name', event.target.value),
              }),
              React.createElement(
                'button',
                {
                  type: 'button',
                  className: 'dtm-secondary dtm-presetRemove',
                  'data-dtm': 'preset-remove-' + entry.index,
                  'aria-label': '删除第 ' + (entry.index + 1) + ' 条预设',
                  disabled: presetBlocked,
                  onClick: () => removePreset(entry.index),
                },
                '删除',
              ),
            ),
            React.createElement(
              'div',
              { className: 'dtm-presetGrid' },
              Select({
                name: 'preset-provider-' + entry.index,
                label: '第 ' + (entry.index + 1) + ' 条预设的提供商',
                value: entry.row.provider,
                disabled: presetBlocked,
                options: entry.providerOptions,
                onChange: (next: string) => updatePresetField(entry.index, 'provider', next),
              }),
              Select({
                name: 'preset-model-' + entry.index,
                label: '第 ' + (entry.index + 1) + ' 条预设的模型',
                value: entry.row.model,
                disabled: presetBlocked || entry.row.provider === '',
                options: entry.modelOptions,
                onChange: (next: string) => updatePresetField(entry.index, 'model', next),
              }),
              Select({
                name: 'preset-effort-' + entry.index,
                label: '第 ' + (entry.index + 1) + ' 条预设的思考强度',
                value: entry.row.effort,
                disabled: presetBlocked || entry.rowModel === undefined || (entry.rowEfforts.length === 0 && entry.row.effort === ''),
                options: entry.effortOptions,
                onChange: (next: string) => updatePresetField(entry.index, 'effort', next),
              }),
            ),
          )),
        ),
      React.createElement(
        'div',
        { className: 'dtm-actions' },
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dtm-secondary',
            'data-dtm': 'preset-add',
            disabled: presetBlocked || presetDrafts.length >= PRESET_LIMIT,
            onClick: () => addPreset(),
          },
          '+ 添加预设',
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            className: 'dtm-primary',
            'data-dtm': 'preset-save',
            disabled: presetBlocked || !presetDirty || presetIncomplete || presetDuplicate,
            onClick: () => void savePresets(),
          },
          presetBusy ? '保存中…' : '保存预设',
        ),
        React.createElement(
          'span',
          {
            className: 'dtm-status',
            'data-dtm': 'preset-status',
            'data-kind': presetStatusKindShown,
            role: presetStatusKindShown === 'error' ? 'alert' : (presetLive ? 'status' : undefined),
          },
          presetStatusText,
        ),
      ),
      presetIncomplete
        ? React.createElement('p', { className: 'dtm-hint', 'data-dtm': 'preset-incomplete' }, '每行都要有名称、提供商和模型才能保存。')
        : null,
      presetDuplicate
        ? React.createElement('p', { className: 'dtm-hint', 'data-dtm': 'preset-duplicate' }, '预设名称不能重复。')
        : null,
      invalidConfig
        ? React.createElement('p', { className: 'dtm-hint', 'data-dtm': 'preset-config-invalid' }, '配置文件无效，修复后才能保存预设。')
        : null,
      presetUnavailable === ''
        ? null
        : React.createElement(
          'p',
          { className: 'dtm-hint', 'data-dtm': 'preset-unavailable' },
          '当前 Host 还没有提供预设接口（' + presetUnavailable + '）：重启 dsh-web 后即可保存并使用模型预设。',
        ),
      presetDrafts.length >= PRESET_LIMIT
        ? React.createElement('p', { className: 'dtm-hint', 'data-dtm': 'preset-limit' }, '最多 ' + PRESET_LIMIT + ' 条预设。')
        : null,
    ),
  )
}

/**
 * 对话框模型预设选择器：遮蔽宿主原生模型选择器（single 槽，priority -1 低于原生 0 即胜出）。
 *
 * 只列预设，点一下把 provider/model/reasoningEffort 一次提交；当前选择与该预设一致时，
 * 触发按钮显示预设名。目录与提交都走宿主模型选择插件暴露的 per-session
 * `modelDirectories`（与 /model 命令、原生选择器同一份数据与同一条 `session.selectModel`
 * 提交路径），因此切换、失败与宿主持久化语义和原生选择器完全一致。
 */
function PresetModelSelect(props: any): any {
  const { locked, available, directory, load, select, onPendingChange } = props
  const [snapshot, setSnapshot] = React.useState<any>(() => (directory === undefined ? undefined : directory.getSnapshot()))
  const [store, setStore] = React.useState<PresetStoreState>(() => presetSnapshot())
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [placement, setPlacement] = React.useState<any>(null)
  const rootRef = React.useRef<any>(null)
  const triggerRef = React.useRef<any>(null)
  const menuRef = React.useRef<any>(null)
  /** 卸载后丢弃晚到的选择结果，避免往已销毁的组件写状态。 */
  const alive = React.useRef(true)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  React.useEffect(() => {
    onPendingChange?.(busy)
    return () => onPendingChange?.(false)
  }, [busy, onPendingChange])

  // 共享目录快照：别的入口（/model 命令）切换模型后这里同步跟随。
  React.useEffect(() => {
    if (directory === undefined) return undefined
    const sync = (): void => setSnapshot(directory.getSnapshot())
    sync()
    const stop = directory.subscribe(sync)
    return () => {
      if (typeof stop === 'function') stop()
    }
  }, [directory])

  React.useEffect(() => {
    const sync = (): void => setStore(presetSnapshot())
    sync()
    return subscribePresets(sync)
  }, [])

  // 原生选择器同样是挂载时拉一次目录：触发按钮的模型名/强度名来自它。
  React.useEffect(() => {
    if (available === true && typeof load === 'function') load()
  }, [available, load])

  React.useEffect(() => {
    if (locked === true && open) setOpen(false)
  }, [locked, open])

  /** 量一次触发按钮的矩形：固定定位菜单向上展开、右缘对齐。 */
  const measure = (): void => {
    const rect = triggerRef.current?.getBoundingClientRect?.()
    if (rect === undefined || typeof window === 'undefined') return
    const width = menuRef.current?.offsetWidth ?? Math.min(240, window.innerWidth - 24)
    // Right-align to the trigger when possible; a left sidebar may sit closer
    // to the viewport edge than the menu's full width.
    const right = Math.max(12, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 12))
    setPlacement({
      right: Math.round(right),
      bottom: Math.max(12, Math.round(window.innerHeight - rect.top + 8)),
      maxHeight: Math.max(160, Math.round(rect.top - 20)),
    })
  }

  React.useLayoutEffect(() => { if (open) measure() }, [open, store.presets])

  // 打开后窗口尺寸变化或阅读区滚动就关闭菜单，避免悬在过期坐标。
  React.useEffect(() => {
    if (!open || typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const closeOutside = (event: any): void => {
      const target = event?.target
      if (typeof Node !== 'undefined' && target instanceof Node) {
        if (rootRef.current?.contains?.(target) === true) return
        if (menuRef.current?.contains?.(target) === true) return
      }
      setOpen(false)
    }
    const close = (): void => setOpen(false)
    document.addEventListener('mousedown', closeOutside)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('mousedown', closeOutside)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [open])

  // 子代理会话不提供模型选择（与原生选择器一致），什么都不渲染。
  if (available === false) return null

  const groups: any[] = Array.isArray(snapshot?.groups) ? snapshot.groups : []
  const presets: Preset[] = store.presets
  const selection = snapshot?.current ?? null
  const active = presets.find((preset: Preset) => presetMatches(preset, selection))
  const labels = selectionLabels(groups, selection)
  const triggerName = active === undefined ? labels.model : active.name
  const triggerEffort = active === undefined ? labels.effort : undefined
  const selecting = busy || snapshot?.status === 'selecting'
  const triggerLabel = triggerEffort === undefined ? triggerName : triggerName + ' · ' + triggerEffort

  const apply = (preset: Preset): void => {
    if (locked === true || busy || typeof select !== 'function') return
    // 已经是当前选择：与原生选择器一致，只关菜单，不重复提交。
    if (presetMatches(preset, selection)) {
      setOpen(false)
      return
    }
    setError('')
    setBusy(true)
    void (async () => {
      try {
        const result = await select({
          provider: preset.provider,
          model: preset.model,
          ...(preset.reasoningEffort === undefined ? {} : { reasoningEffort: preset.reasoningEffort }),
        })
        if (!alive.current) return
        if (result !== undefined && result !== null && result.ok === false) {
          // 与宿主原生选择器一致：会话被别的 DSH 实例占用时给出可操作的中文说明。
          const code = String(result.error?.code ?? '')
          setError(code === 'session/writer-held'
            ? '当前会话已被占用（可能其他 DSH 实例正在运行），请退出其他实例后重试'
            : String(result.error?.message ?? code ?? '宿主拒绝了这次模型切换'))
          return
        }
        setOpen(false)
        queueMicrotask(() => {
          triggerRef.current?.focus?.()
        })
      } catch (failure) {
        if (alive.current) setError(message(failure))
      } finally {
        if (alive.current) setBusy(false)
      }
    })()
  }

  const toggle = (): void => {
    if (locked === true) return
    if (open) {
      setOpen(false)
      return
    }
    setError('')
    // 打开前同步量一次位置：避免菜单先出现在固定定位的默认位置再跳过去。
    measure()
    setOpen(true)
    void refreshPresets()
  }

  const menu = open && typeof document !== 'undefined'
    ? createPortal(
      React.createElement(
        'div',
        {
          ref: menuRef,
          className: 'dtm-seatMenu',
          role: 'menu',
          'aria-label': '模型预设',
          'data-dtm': 'preset-menu',
          style: placement === null
            ? undefined
            : { right: placement.right + 'px', bottom: placement.bottom + 'px', maxHeight: placement.maxHeight + 'px' },
        },
        error === ''
          ? null
          : React.createElement('div', { className: 'dtm-seatError', role: 'alert', 'data-dtm': 'preset-error' }, error),
        presets.length === 0
          ? React.createElement(
            'div',
            { className: 'dtm-seatNote', 'data-dtm': 'preset-empty' },
            store.status === 'error'
              ? '预设读取失败：' + store.error
              : '尚未配置模型预设。到「设置 → 团队协作 → 模型预设」添加。',
          )
          : React.createElement(
            'div',
            { className: 'dtm-seatList', role: 'group' },
            presets.map((preset: Preset) => {
              const hit = presetMatches(preset, selection)
              const detail = presetDetail(groups, preset)
              return React.createElement(
                'button',
                {
                  key: preset.name,
                  type: 'button',
                  role: 'menuitemradio',
                  'aria-checked': hit,
                  'data-dtm': 'preset-option',
                  className: 'dtm-seatOption',
                  title: preset.name + ' · ' + detail,
                  disabled: selecting,
                  onClick: () => apply(preset),
                },
                React.createElement(
                  'span',
                  { className: 'dtm-seatOptionCopy' },
                  React.createElement('span', { className: 'dtm-seatOptionName' }, preset.name),
                  React.createElement('span', { className: 'dtm-seatOptionDetail' }, detail),
                ),
                React.createElement('span', { className: 'dtm-seatCheck' }, hit ? seatCheckIcon() : null),
              )
            }),
          ),
      ),
      document.body,
    )
    : null

  return React.createElement(
    'div',
    {
      className: 'dtm-seatRoot',
      ref: rootRef,
      onKeyDown: (event: any) => {
        if (event?.key !== 'Escape' || !open) return
        event.preventDefault?.()
        setOpen(false)
        queueMicrotask(() => {
          triggerRef.current?.focus?.()
        })
      },
    },
    React.createElement('style', { key: 'dtm-seat-style' }, SEAT_STYLE),
    React.createElement(
      'button',
      {
        ref: triggerRef,
        type: 'button',
        className: 'dtm-seatTrigger',
        'data-dtm': 'preset-trigger',
        'aria-label': active === undefined
          ? '选择模型预设，当前 ' + triggerLabel
          : '模型预设：' + active.name + '（' + presetDetail(groups, active) + '）',
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-busy': selecting,
        title: active === undefined ? triggerLabel : active.name + ' · ' + presetDetail(groups, active),
        disabled: locked === true,
        onClick: toggle,
      },
      seatModelIcon(),
      React.createElement('span', { className: 'dtm-seatLabel' }, triggerName),
      triggerEffort === undefined ? null : React.createElement('span', { className: 'dtm-seatEffort' }, triggerEffort),
      seatChevronIcon(open),
    ),
    menu,
  )
}

export function apply(ctx: ClientContext): void {
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-team-model',
          order: 56,
          label: () => '团队协作',
        }, TeamModelSection),
      ),
    'dsh-team-model: settings section',
  )

  // 预设列表是插件级共享状态：打开设置页之前，对话框选择器也要能读到它。
  void refreshPresets()
  // 别的标签页保存预设后，切回本页时重新读一次（没有跨标签页的事件总线可依赖）。
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    ctx.effect(() => {
      const refreshVisible = (): void => {
        if (document.visibilityState === 'visible') void refreshPresets()
      }
      document.addEventListener('visibilitychange', refreshVisible)
      return () => document.removeEventListener('visibilitychange', refreshVisible)
    }, 'dsh-team-model: preset refresh when visible')
  }

  /**
   * 对话框模型选择器：有预设时遮蔽宿主原生 seat，没有预设（或读不到宿主
   * `modelDirectories`）时保持原生 seat 不动。
   *
   * `modelDirectories` 是宿主模型选择插件（@deepseek-ai/dsh-client-ui-model-selection）
   * 暴露的 per-session 目录服务，/model 命令与该 seat 共用同一实例：用它读当前选择、
   * 提交新选择，切换结果与其他入口天然一致。它不在 DSH 的公开插件契约里——拿不到时
   * 我们什么都不注册，用户仍看到原生的完整模型选择器，而不是一个空菜单。
   *
   * 遮蔽用 `priority: -1`：single 槽位同 priority 注册会抛错，低 priority 胜出
   * （宿主 SlotCore 的既定语义），原生 seat 是默认 0。
   */
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['slots', 'modelDirectories'], (scope: any) => {
    const models: any = scope.modelDirectories
    const sessions: any = typeof scope.get === 'function' ? scope.get('sessions') : undefined
    let disposeSeats: (() => void)[] = []
    const modelProps = (sessionId: any) => {
      const directory = models.directoryFor(sessionId)
      const available = seatAvailable(sessions, sessionId)
      return {
        available,
        directory: directory.store,
        load: () => {
          if (available) directory.load().catch(() => { /* 失败落在共享目录快照上 */ })
        },
        select: (selection: any) => (available ? directory.select(selection) : Promise.resolve(undefined)),
      }
    }
    const removeSeats = (): void => {
      for (const dispose of disposeSeats) dispose()
      disposeSeats = []
    }
    const sync = (): void => {
      const want = presetSnapshot().presets.length > 0
      if (want && disposeSeats.length === 0) {
        for (const name of ['conversation.input.model', 'video-studio.companion.model']) {
          disposeSeats.push(scope.slots.inject(name, () => scope.slots.register({
            name,
            priority: -1,
            inject: modelProps,
          }, PresetModelSelect)))
        }
      } else if (!want) removeSeats()
    }
    scope.effect(() => {
      const stop = subscribePresets(sync)
      sync()
      return () => {
        stop()
        removeSeats()
      }
    }, 'dsh-team-model: preset model seats')
  })
}
