// The part of the bot's plugin service (`ctx.plugins`, LuckyLilliaBot src/plugin/host/index.ts) harness uses. It is
// not in plugin-sdk and has no compatibility promise: these declarations are harness's own, checked against the bot's
// code by test/compat (HARNESS_COMPAT=1).
import type { Context } from '@luckylillia-dev/plugin-sdk'

export interface LogRecord {
  timestamp: number
  type: string
  source: string
  plugin?: { id: string; name: string; title: string }
  content: string
  dateTimeStr: string
}

export interface LogQuery {
  plugin?: string
  types?: string[]
  since?: number
  limit?: number
}

export interface HostLogs {
  recent(query?: LogQuery): LogRecord[]
}

export function logsOf(ctx: Context): HostLogs | undefined {
  return ctx.get('logs' as never) as HostLogs | undefined
}

export type PluginState = 'missing' | 'incompatible' | 'pending' | 'loading' | 'active' | 'failed' | 'disposed'

export interface PluginStatus {
  id: string
  name: string
  version?: string
  description?: string
  manifest: { title?: string | Record<string, string>; description?: string | Record<string, string> }
  disabled: boolean
  state: PluginState
  error?: string
  missingDeps: string[]
  reloadCount: number
  builtin?: boolean
  core?: boolean
  title?: string
  service: { required: string[]; optional: string[]; implements: string[] }
  listenerError?: { at: number; message: string; count: number }
  trusted?: boolean
}

export interface DependencyReport {
  dependencies: { name: string; required: boolean; available: boolean; provider?: string; candidates: string[] }[]
  packages?: { name: string; range: string; version?: string; entries: string[]; state: string }[]
  conflicts: { service: string; with: string[] }[]
}

export interface PluginDescription {
  /** schemastery toJSON() */
  schema: unknown
  /** Secrets masked */
  effective: unknown
  rev: string
  /** Dotted paths of the masked fields */
  secrets?: string[]
}

export type ReloadResult = { status: 'reloaded' } | { status: 'restart-required'; reason: string }

export interface ConfigSetPatch {
  kind: 'set'
  path: string[]
  /** Read the way the field's schema says, e.g. `true` for a boolean */
  raw: string
}

export interface PluginsApi {
  readonly config: { readonly roots: string[] }
  list(): PluginStatus[]
  get(id: string): PluginStatus
  dependencies(id: string): DependencyReport
  /** Secrets masked; never entrySettings(), which hands them out as they are */
  describe(id: string): Promise<PluginDescription>
  patchConfig(id: string, patches: readonly ConfigSetPatch[]): Promise<PluginStatus>
  enable(id: string, options?: { rules?: boolean; trust?: boolean }): Promise<PluginStatus>
  disable(id: string): Promise<PluginStatus>
  scan(): Promise<unknown>
  add(name: string, config?: unknown, options?: { trust?: boolean; disabled?: boolean }): Promise<PluginStatus>
  reload(id: string): Promise<ReloadResult>
  withPackageMutation<T>(root: string, task: () => Promise<T>): Promise<T>
}

export function pluginsOf(ctx: Context): PluginsApi {
  const plugins = ctx.get('plugins') as PluginsApi | undefined
  if (!plugins) throw new Error('插件服务（ctx.plugins）不可用')
  return plugins
}

/** The host's PluginTrustRequiredError, told apart without its class */
export function isTrustError(error: unknown): boolean {
  return error instanceof Error && (error.constructor.name === 'PluginTrustRequiredError' || /has not been trusted/.test(error.message))
}

export function titleOf(status: PluginStatus): string {
  const title = status.title ?? status.manifest.title
  if (typeof title === 'string' && title.trim()) return title.trim()
  if (title && typeof title === 'object') return title.zh ?? title['zh-CN'] ?? title.en ?? status.name
  return status.name.replace(/^(@[^/]+\/)?luckylillia-plugin-/, '')
}

/** An entry by its id, or by its package name when that has a single entry */
export function findEntry(plugins: PluginsApi, key: string): PluginStatus | string {
  const all = plugins.list()
  const byId = all.find(status => status.id === key)
  if (byId) return byId
  const named = all.filter(status => status.name === key)
  if (named.length === 1) return named[0]
  if (named.length > 1) return `${key} 有 ${named.length} 个条目：${named.map(status => status.id).join('、')}，请用条目 id`
  return `没有找到插件 ${key}；用 plugin_list 看条目 id 和包名`
}
