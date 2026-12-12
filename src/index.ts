import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import type { AiModelSelection, ReasoningEffort } from './ai.js'
import { DailyBudget } from './agent/budget.js'
import { AgentService, AgentSession, SessionManager, SessionStore } from './agent/index.js'
import { compactSession, DEFAULT_COMPACT_AT, DEFAULT_CONTEXT_WINDOW } from './agent/compact.js'
import { systemPrompt } from './agent/prompt.js'
import { ApprovalGate } from './chat/approval.js'
import { registerChat } from './chat/index.js'
import { Owners } from './chat/owners.js'
import { ToolService, type DefaultToolPolicy, type ToolSettings } from './tools-service/index.js'
import { registerChatTools } from './tools/chat/index.js'
import { registerCommandTools } from './tools/commands/index.js'
import { registerDevTools } from './tools/dev/index.js'
import { resolveToolchain } from './tools/dev/toolchain.js'
import { registerExecTools } from './tools/exec/index.js'
import { registerFileTools } from './tools/files/index.js'
import type { Sandbox } from './tools/files/paths.js'
import type { DeployPaths } from './tools/framework/deploy.js'
import { registerFrameworkTools } from './tools/framework/index.js'
import { pluginsOf } from './tools/framework/plugins.js'
import { registerWebTools } from './tools/web/index.js'
import type { ToolPolicy } from './types.js'
import { createHarnessApiHandler } from './webui/api.js'

export type * from './types.js'

export const name = 'harness'
export const inject = ['ai', 'bots', 'commands', 'plugins'] as const

export interface LimitsConfig {
  maxSteps: number
  turnTokenBudget: number
  dailyTokenBudget: number
  toolOutputLimit: number
  contextWindow: number
  compactAt: number
  maxStoredSessions: number
}

export type QueueNoticeConfig = false | { text: string }

export interface AdvancedConfig {
  limits: LimitsConfig
  defaultPolicy: DefaultToolPolicy
  policies: Record<string, ToolPolicy>
  groupReadonly: boolean
  queueNotice: QueueNoticeConfig
  approvalTimeout: number
  maxConcurrentSessions: number
  readonlyDirs: string[]
}

export type ReasoningLevel = 'default' | ReasoningEffort

export interface Config {
  model: AiModelSelection
  reasoningEffort: ReasoningLevel
  ownerOnly: boolean
  allowGroups: boolean
  advanced: AdvancedConfig
}

const PolicySchema: Schema<ToolPolicy> = Schema.union([
  Schema.const('allow').description('自动放行'),
  Schema.const('ask').description('每次确认'),
  Schema.const('deny').description('禁止调用'),
])

const LimitsSchema: Schema<LimitsConfig> = Schema.object({
  maxSteps: Schema.natural().min(1).max(200).default(30).description('每轮最多执行几步'),
  turnTokenBudget: Schema.natural().default(2_000_000).description('每轮 Token 上限（输入 + 输出，0 表示不限）'),
  dailyTokenBudget: Schema.natural().default(10_000_000).description('每天 Token 上限（0 表示不限）'),
  toolOutputLimit: Schema.natural().min(1000).default(30_000).description('单次工具输出最多保留多少字符'),
  contextWindow: Schema.natural().min(4000).default(DEFAULT_CONTEXT_WINDOW).description('模型上下文窗口大小（token，用于自动压缩判断）'),
  compactAt: Schema.number().min(0).max(1).step(0.05).role('slider').default(DEFAULT_COMPACT_AT).description('上下文占用达到该比例时自动压缩摘要（0 表示关闭）'),
  maxStoredSessions: Schema.natural().max(100).default(10).description('磁盘最多保留多少个近期会话用于重启恢复（0 表示不落盘、纯内存运行）'),
}).collapse().description('步数、Token 与压缩限制')

const DefaultPolicySchema: Schema<DefaultToolPolicy> = Schema.union([
  Schema.const('default').description('按工具默认（只读自动放行，修改/部署每次确认）'),
  Schema.const('allow').description('全部默认放行（免确认）'),
  Schema.const('ask').description('全部每次确认'),
  Schema.const('deny').description('全部禁止（白名单模式）'),
]).default('default').description('全部工具的默认策略')

const DEFAULT_QUEUE_NOTICE = '已收到，会在下一步一并处理'

const QueueNoticeSchema: Schema<QueueNoticeConfig> = Schema.union([
  Schema.const(false).description('关闭'),
  Schema.object({
    text: Schema.string().default(DEFAULT_QUEUE_NOTICE).description('提示语内容'),
  }),
]).default({ text: DEFAULT_QUEUE_NOTICE }).description('任务运行中插话时发送排队提示')

const AdvancedSchema: Schema<AdvancedConfig> = Schema.object({
  limits: LimitsSchema,
  defaultPolicy: DefaultPolicySchema,
  policies: Schema.dict(PolicySchema).role('harness-policies').default({}).description('单个工具覆盖策略（优先于上方默认策略）'),
  groupReadonly: Schema.boolean().default(true).description('群聊仅开放只读工具（防范群消息提示注入）'),
  queueNotice: QueueNoticeSchema,
  approvalTimeout: Schema.natural().role('ms').min(10_000).default(600_000).description('等待主人确认的超时时间'),
  maxConcurrentSessions: Schema.natural().min(1).max(10).default(2).description('同时运行的会话数上限'),
  readonlyDirs: Schema.array(Schema.string()).role('harness-dirs').default([]).description('允许 AI 只读访问的额外目录'),
}).collapse().description('高级设置')

const ReasoningEffortSchema: Schema<ReasoningLevel> = Schema.union([
  Schema.const('default').description('跟随模型默认'),
  Schema.const('none').description('关闭思考'),
  Schema.const('low').description('低（更快）'),
  Schema.const('medium').description('中（推荐）'),
  Schema.const('high').description('高（更深入）'),
  Schema.const('xhigh').description('极高'),
]).default('medium').description('思考等级（不支持的模型会自动忽略）')

export const Config: Schema<Config> = Schema.object({
  model: Schema.object({
    ai: Schema.string().default(''),
    model: Schema.string().default(''),
  }).role('ai-model').description('AI 服务和模型'),
  reasoningEffort: ReasoningEffortSchema,
  ownerOnly: Schema.boolean().role('harness-owner-only').default(true).description('仅响应主人消息'),
  allowGroups: Schema.boolean().default(false).description('允许群聊触发（@机器人）'),
  advanced: AdvancedSchema,
})

function normalizeConfig(raw?: Partial<Config>): Config {
  const defaults = Config()
  const rawQueue = raw?.advanced?.queueNotice
  const queueNotice: QueueNoticeConfig = rawQueue === false
    ? false
    : rawQueue && typeof rawQueue === 'object'
      ? { text: typeof rawQueue.text === 'string' ? rawQueue.text : DEFAULT_QUEUE_NOTICE }
      : defaults.advanced.queueNotice
  return {
    model: { ...defaults.model, ...raw?.model },
    reasoningEffort: raw?.reasoningEffort ?? defaults.reasoningEffort,
    ownerOnly: raw?.ownerOnly ?? defaults.ownerOnly,
    allowGroups: raw?.allowGroups ?? defaults.allowGroups,
    advanced: {
      ...defaults.advanced,
      ...raw?.advanced,
      limits: { ...defaults.advanced.limits, ...raw?.advanced?.limits },
      policies: { ...defaults.advanced.policies, ...raw?.advanced?.policies },
      queueNotice,
      readonlyDirs: raw?.advanced?.readonlyDirs ?? defaults.advanced.readonlyDirs,
    },
  }
}

function realDirs(dirs: readonly string[]): string[] {
  const out: string[] = []
  for (const dir of dirs) {
    if (!dir) continue
    try {
      out.push(realpathSync(dir))
    } catch {}
  }
  return out
}

function toolchainReadableDirs(): string[] {
  try {
    const toolchain = resolveToolchain()
    const dirs = [...toolchain.links.entries()]
      .filter(([pkg]) => pkg !== 'typescript' && pkg !== 'vitest')
      .map(([, dir]) => dir)
    return realDirs(dirs)
  } catch {
    return []
  }
}

export async function apply(ctx: Context, raw?: Partial<Config>) {
  const state = { current: normalizeConfig(raw) }
  const toolSettings: { current: ToolSettings } = {
    current: {
      defaultPolicy: state.current.advanced.defaultPolicy,
      policies: state.current.advanced.policies,
      outputLimit: state.current.advanced.limits.toolOutputLimit,
    },
  }

  let disposed = false
  ctx.effect(() => () => {
    disposed = true
  })

  // Register ToolService synchronously so ctx.tools and ctx.tool() are immediately available
  const tools = new ToolService(ctx, toolSettings)

  const dataDir = await ctx.storage.dir()
  if (disposed) return

  const workspaceDir = path.join(dataDir, 'workspace')
  const backupsDir = path.join(dataDir, 'backups')
  const sessionsDir = path.join(dataDir, 'sessions')
  mkdirSync(workspaceDir, { recursive: true })
  const workspace = realpathSync(workspaceDir)

  const toolchainDirs = toolchainReadableDirs()
  const pluginRoots = (() => {
    try {
      return pluginsOf(ctx).config.roots
    } catch {
      return []
    }
  })()
  const readonly = [backupsDir, ...pluginRoots].map((dir) => {
    try {
      return realpathSync(dir)
    } catch {
      return path.resolve(dir)
    }
  })

  let userReadonlyDirs = realDirs(state.current.advanced.readonlyDirs)
  const sandbox: Sandbox = {
    workspace,
    readable: [...new Set([...userReadonlyDirs, ...toolchainDirs])],
    readonly,
  }
  let prompt = systemPrompt({ workspace, readonlyDirs: userReadonlyDirs })

  const aiInfo = () => ctx.ai.get(state.current.model.ai || undefined)
  const warnIfNoTools = () => {
    const selected = aiInfo()
    if (selected?.tools === false) {
      ctx.logger('harness').warn(`selected AI "${selected.name}" has tool calling disabled (tools: false); harness requires tool calling`)
    }
  }
  warnIfNoTools()

  // Apply config edits in place without restarting harness or dropping active sessions
  ctx.on('internal/update', (nextRaw: Partial<Config>) => {
    const next = normalizeConfig(nextRaw)
    state.current = next
    toolSettings.current = {
      defaultPolicy: next.advanced.defaultPolicy,
      policies: next.advanced.policies,
      outputLimit: next.advanced.limits.toolOutputLimit,
    }
    const nextReadonlyDirs = realDirs(next.advanced.readonlyDirs)
    if (nextReadonlyDirs.join('\0') !== userReadonlyDirs.join('\0')) {
      userReadonlyDirs = nextReadonlyDirs
      sandbox.readable = [...new Set([...userReadonlyDirs, ...toolchainDirs])]
      prompt = systemPrompt({ workspace, readonlyDirs: userReadonlyDirs })
    }
    warnIfNoTools()
    store.prune()
  })

  const modelLabel = () => {
    const info = aiInfo()
    const aiName = state.current.model.ai || info?.name || ''
    const modelName = state.current.model.model || info?.models[0] || info?.model || ''
    if (aiName && modelName) return `${aiName}/${modelName}`
    return modelName || aiName || '默认'
  }

  const daily = new DailyBudget(path.join(dataDir, 'daily-budget.json'), () => state.current.advanced.limits.dailyTokenBudget)
  const store = new SessionStore(sessionsDir, {
    maxSessions: () => state.current.advanced.limits.maxStoredSessions,
  })
  store.prune()
  const paths: DeployPaths = { workspace, backups: backupsDir }

  const GROUP_READONLY_NOTE = '\n\n当前处于群聊只读模式：只能使用只读工具查看信息，不能修改文件、部署插件或改配置；若主人要求修改或部署，提醒对方私聊进行。'
  const isGroupReadonly = (session: AgentSession) => session.isGroup && state.current.advanced.groupReadonly

  // Guard rail in addition to filtering specs: block non-readonly tool calls in read-only group chats
  ctx.on('harness/tool-before', (event, next) => {
    if (event.session instanceof AgentSession && isGroupReadonly(event.session) && !event.tool.readonly) {
      return { block: true, reason: `当前处于群聊只读模式，不能调用 ${event.tool.name}；请私聊机器人执行修改或部署操作` }
    }
    return next()
  })

  const loopSettings = () => ({
    ai: state.current.model.ai || undefined,
    model: state.current.model.model || undefined,
    reasoningEffort: state.current.reasoningEffort === 'default' ? undefined : state.current.reasoningEffort,
    maxSteps: state.current.advanced.limits.maxSteps,
    turnTokenBudget: state.current.advanced.limits.turnTokenBudget,
    contextWindow: state.current.advanced.limits.contextWindow,
    compactAt: state.current.advanced.limits.compactAt,
  })

  const manager = new SessionManager({
    workspace,
    model: modelLabel,
    maxConcurrent: () => state.current.advanced.maxConcurrentSessions,
    ai: () => ctx.ai,
    tools,
    system: session => isGroupReadonly(session) ? prompt + GROUP_READONLY_NOTE : prompt,
    readonlyOnly: isGroupReadonly,
    settings: loopSettings,
    daily,
    store,
  })
  new AgentService(ctx, manager)

  const approvals = new ApprovalGate(() => state.current.advanced.approvalTimeout)
  ctx.effect(() => () => {
    approvals.dispose()
    manager.dispose()
    void store.flush()
  })

  registerFileTools(ctx, sandbox)
  registerDevTools(ctx, sandbox)
  registerExecTools(ctx, sandbox)
  registerWebTools(ctx)
  registerCommandTools(ctx)
  registerFrameworkTools(ctx, paths)
  registerChatTools(ctx)
  registerChat(ctx, {
    manager,
    approvals,
    daily,
    dailyBudget: () => state.current.advanced.limits.dailyTokenBudget,
    paths,
    model: modelLabel,
    ownerOnly: () => state.current.ownerOnly,
    allowGroups: () => state.current.allowGroups,
    queueNotice: () => {
      const notice = state.current.advanced.queueNotice
      return notice === false ? '' : notice.text
    },
    compact: session => compactSession(session, { ai: () => ctx.ai, settings: loopSettings, daily }, new AbortController().signal, { keepRecentTurns: 1 }),
  })

  // Optional WebUI API: tools, status, session history/details, stop/delete, and in-page approvals
  const owners = new Owners(ctx)
  const apiHandler = createHarnessApiHandler({
    tools,
    manager,
    approvals,
    owners,
    daily,
    dailyBudget: () => state.current.advanced.limits.dailyTokenBudget,
    store,
  })
  ctx.inject(['webuiServer'], (scope) => {
    scope.webuiServer.route('/api/harness', { fetch: apiHandler })
  })
}
