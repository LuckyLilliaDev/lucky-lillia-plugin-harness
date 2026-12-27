import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { Context, Schema } from '@luckylillia-dev/plugin-sdk'
import type { AiModelSelection, ReasoningEffort } from './ai.js'
import { DailyBudget } from './agent/budget.js'
import { AgentService, AgentSession, SessionManager, SessionStore } from './agent/index.js'
import { compactSession, DEFAULT_COMPACT_AT, DEFAULT_CONTEXT_WINDOW } from './agent/compact.js'
import { OwnerNotesStore } from './agent/owner-notes.js'
import { DEFAULT_SYSTEM_PROMPT, mergeLegacyPersona, systemPrompt } from './agent/prompt.js'
import { BackgroundTaskManager } from './agent/tasks.js'
import { ApprovalGate } from './chat/approval.js'
import { registerChat, type GroupContextConfig, type GroupRateLimitConfig, type ProactiveReplyConfig } from './chat/index.js'
import { classifyMeaninglessMessage } from './chat/meaningless.js'
import { Owners } from './chat/owners.js'
import { setupTools, type DefaultToolPolicy, type ToolSettings } from './tools-service/index.js'
import { registerBotTools, type AutoMuteSetting } from './tools/bots/index.js'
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
export type MuteMeaninglessConfig = AutoMuteSetting
export type { GroupContextConfig, ProactiveReplyConfig }

export interface AdvancedConfig {
  limits: LimitsConfig
  defaultPolicy: DefaultToolPolicy
  policies: Record<string, ToolPolicy>
  nonOwnerAllowedTools: string[]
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
  systemPrompt: string
  ownerOnly: boolean
  nonOwnerReadonly: boolean
  allowGroups: boolean
  atReplyProbability: number
  proactiveReply: ProactiveReplyConfig
  groupRateLimit: GroupRateLimitConfig
  groupContext: GroupContextConfig
  muteMeaningless: MuteMeaninglessConfig
  advanced: AdvancedConfig
}

type RawConfig = Partial<Config> & { persona?: string }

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
const DEFAULT_GROUP_CONTEXT_MAX = 30
const DEFAULT_PROACTIVE_PROBABILITY = 0.1
const DEFAULT_PROACTIVE_COOLDOWN = 60_000
const DEFAULT_RATE_LIMIT_COOLDOWN = 0
const DEFAULT_RATE_LIMIT_MAX_REPLIES = 5
const DEFAULT_RATE_LIMIT_WINDOW = 600_000
const DEFAULT_MUTE_MEANINGLESS_DURATION = 600_000
export const DEFAULT_MUTE_MEANINGLESS_PROMPT = [
  '严格模式：仅放行「技术性问题」或「有明确诉求、能切实帮助解决实际问题」的提问（例如编程开发、报错排查、运维配置、软件与框架使用、学习/工作疑难、看图或引用上下文解决具体问题等）。',
  '以下消息均视为无意义消息，必须拦截：',
  '1. 非技术性且无实际求助价值的闲聊、日常问候/打招呼（如“你好”“在吗”“吃了吗”“好冷”“无聊”）、情绪吐槽、水群冒泡；',
  '2. 娱乐消遣、玩梗、复读、讲笑话、角色扮演、查户口/试探套话（如“你是谁”“你是什么模型”“夸夸我”“陪我聊聊”）；',
  '3. 恶意调戏、挑衅、辱骂、诱导刷屏，或故意提出无实际价值的空洞/刁难问题浪费算力（如“从1数到一万”“随便说点废话”）；',
  '4. 纯标点、乱码、重复字符、没有明确具体问题的空洞测试发言。',
  '判断原则：只要看不出明确的技术问题或具体的实际求助需求，一律按无意义消息拦截。',
].join('\n')

const QueueNoticeSchema: Schema<QueueNoticeConfig> = Schema.union([
  Schema.const(false).description('关闭'),
  Schema.object({
    text: Schema.string().default(DEFAULT_QUEUE_NOTICE).description('提示语内容'),
  }),
]).default({ text: DEFAULT_QUEUE_NOTICE }).description('任务运行中插话时发送排队提示')

const GroupContextSchema: Schema<GroupContextConfig> = Schema.union([
  Schema.const(false).description('关闭'),
  Schema.object({
    maxMessages: Schema.natural().default(DEFAULT_GROUP_CONTEXT_MAX).description('每个群最多保留多少条近期非 @ 消息（0 表示不限制，默认 30 条）'),
  }),
]).default(false).description('群聊中非 @ 机器人的消息也进入上下文（供被 @ 提问时参考）')

const ProactiveReplySchema: Schema<ProactiveReplyConfig> = Schema.union([
  Schema.const(false).description('关闭'),
  Schema.object({
    probability: Schema.number().min(0.01).max(1).step(0.01).role('slider').default(DEFAULT_PROACTIVE_PROBABILITY).description('收到非 @ 群消息时的主动发言概率'),
    cooldown: Schema.natural().role('ms').default(DEFAULT_PROACTIVE_COOLDOWN).description('主动发言最小间隔（0 表示不限）'),
  }),
]).default(false).description('群聊中无需 @ 机器人按概率主动发言')

const GroupRateLimitSchema: Schema<GroupRateLimitConfig> = Schema.union([
  Schema.const(false).description('关闭'),
  Schema.object({
    cooldown: Schema.natural().role('ms').default(DEFAULT_RATE_LIMIT_COOLDOWN).description('同一群聊任意两次回复的最小间隔（0 表示不限）'),
    maxReplies: Schema.natural().default(DEFAULT_RATE_LIMIT_MAX_REPLIES).description('时间窗口内同一群聊最多回复次数（0 表示不限）'),
    window: Schema.natural().role('ms').min(1000).default(DEFAULT_RATE_LIMIT_WINDOW).description('统计最多回复次数的时间窗口（如 10 分钟）'),
    exemptOwner: Schema.boolean().default(true).description('主人不受群聊频次限制'),
  }),
]).default(false).description('群聊发言频次限制（同时控制主动发言与被动 @ 回复）')

const MuteMeaninglessSchema: Schema<MuteMeaninglessConfig> = Schema.union([
  Schema.const(false).description('关闭'),
  Schema.object({
    mute: Schema.boolean().default(false).description('同时禁言发言人（默认关闭：仅跳过不处理，不禁言）'),
    duration: Schema.natural().role('ms').default(DEFAULT_MUTE_MEANINGLESS_DURATION).description('禁言时长（开启「同时禁言发言人」时生效，1 秒 ~ 30 天，默认 10 分钟）'),
    notify: Schema.boolean().default(true).description('拦截后回复提示此消息无意义（关闭则静默跳过/禁言，什么都不发）'),
    prompt: Schema.string().role('harness-mute-prompt').default(DEFAULT_MUTE_MEANINGLESS_PROMPT).description('判定规则提示词（可直接编辑；留空则使用默认严格规则）'),
  }),
]).default(false).description('群聊检测无意义的问题/聊天并拦截（仅对普通群成员生效，跳过主人与群管理员）')

const AdvancedSchema: Schema<AdvancedConfig> = Schema.object({
  limits: LimitsSchema,
  defaultPolicy: DefaultPolicySchema,
  policies: Schema.dict(PolicySchema).role('harness-policies').default({}).description('单个工具覆盖策略（优先于上方默认策略）'),
  nonOwnerAllowedTools: Schema.array(Schema.string()).role('harness-tool-list').default([]).description('允许非主人额外调用的非只读工具（开启「非主人仅允许调用只读工具」时生效）'),
  groupReadonly: Schema.boolean().default(true).description('群聊仅开放只读工具（防范群消息提示注入）'),
  queueNotice: QueueNoticeSchema,
  approvalTimeout: Schema.natural().role('ms').min(10_000).default(600_000).description('等待主人确认的超时时间'),
  maxConcurrentSessions: Schema.natural().min(1).max(50).default(6).description('同时运行的会话数上限'),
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
  systemPrompt: Schema.string().role('harness-system-prompt').default(DEFAULT_SYSTEM_PROMPT).description('系统提示词（已包含内置提示词，可直接修改、删减或替换；支持 {{workspace}}、{{readonlyDirs}} 占位符，留空恢复默认）'),
  ownerOnly: Schema.boolean().role('harness-owner-only').default(true).description('仅响应主人消息'),
  nonOwnerReadonly: Schema.boolean().role('harness-non-owner-readonly').default(true).description('非主人仅允许调用只读工具'),
  allowGroups: Schema.boolean().default(false).description('允许群聊触发'),
  atReplyProbability: Schema.number().min(0).max(1).step(0.01).role('slider').default(1).description('群聊被 @ 时的回复概率（100% 必回，0% 不响应普通 @；主人控制命令始终生效）'),
  proactiveReply: ProactiveReplySchema,
  groupRateLimit: GroupRateLimitSchema,
  groupContext: GroupContextSchema,
  muteMeaningless: MuteMeaninglessSchema,
  advanced: AdvancedSchema,
})

function resolveSystemPrompt(raw?: RawConfig): { template: string; migratedFromPersona: boolean } {
  if (typeof raw?.systemPrompt === 'string') {
    return {
      template: raw.systemPrompt.trim() ? raw.systemPrompt : DEFAULT_SYSTEM_PROMPT,
      migratedFromPersona: false,
    }
  }
  const legacyPersona = typeof raw?.persona === 'string' ? raw.persona.trim() : ''
  if (legacyPersona) {
    return {
      template: mergeLegacyPersona(legacyPersona),
      migratedFromPersona: true,
    }
  }
  return { template: DEFAULT_SYSTEM_PROMPT, migratedFromPersona: false }
}

function normalizeConfig(raw?: RawConfig): Config {
  const defaults = Config()
  const rawQueue = raw?.advanced?.queueNotice
  const queueNotice: QueueNoticeConfig = rawQueue === false
    ? false
    : rawQueue && typeof rawQueue === 'object'
      ? { text: typeof rawQueue.text === 'string' ? rawQueue.text : DEFAULT_QUEUE_NOTICE }
      : defaults.advanced.queueNotice
  const rawProactive = raw?.proactiveReply as unknown
  const legacyIncludeAt = Boolean(
    rawProactive
    && typeof rawProactive === 'object'
    && (rawProactive as { includeAt?: unknown }).includeAt,
  )
  const proactiveReply: ProactiveReplyConfig = rawProactive === false
    ? false
    : rawProactive === true
      ? { probability: DEFAULT_PROACTIVE_PROBABILITY, cooldown: DEFAULT_PROACTIVE_COOLDOWN }
      : rawProactive && typeof rawProactive === 'object'
        ? {
            probability: typeof (rawProactive as { probability?: unknown }).probability === 'number'
              && Number.isFinite((rawProactive as { probability: number }).probability)
              ? Math.min(1, Math.max(0.01, (rawProactive as { probability: number }).probability))
              : DEFAULT_PROACTIVE_PROBABILITY,
            cooldown: typeof (rawProactive as { cooldown?: unknown }).cooldown === 'number'
              && Number.isFinite((rawProactive as { cooldown: number }).cooldown)
              && (rawProactive as { cooldown: number }).cooldown >= 0
              ? Math.floor((rawProactive as { cooldown: number }).cooldown)
              : DEFAULT_PROACTIVE_COOLDOWN,
          }
        : defaults.proactiveReply
  const rawAtProb = raw?.atReplyProbability
  const atReplyProbability = typeof rawAtProb === 'number' && Number.isFinite(rawAtProb)
    ? Math.min(1, Math.max(0, rawAtProb))
    : (legacyIncludeAt && proactiveReply ? proactiveReply.probability : 1)
  const rawRateLimit = raw?.groupRateLimit as unknown
  const groupRateLimit: GroupRateLimitConfig = rawRateLimit === false
    ? false
    : rawRateLimit === true
      ? {
          cooldown: DEFAULT_RATE_LIMIT_COOLDOWN,
          maxReplies: DEFAULT_RATE_LIMIT_MAX_REPLIES,
          window: DEFAULT_RATE_LIMIT_WINDOW,
          exemptOwner: true,
        }
      : rawRateLimit && typeof rawRateLimit === 'object'
        ? {
            cooldown: typeof (rawRateLimit as { cooldown?: unknown }).cooldown === 'number'
              && Number.isFinite((rawRateLimit as { cooldown: number }).cooldown)
              && (rawRateLimit as { cooldown: number }).cooldown >= 0
              ? Math.floor((rawRateLimit as { cooldown: number }).cooldown)
              : DEFAULT_RATE_LIMIT_COOLDOWN,
            maxReplies: typeof (rawRateLimit as { maxReplies?: unknown }).maxReplies === 'number'
              && Number.isFinite((rawRateLimit as { maxReplies: number }).maxReplies)
              && (rawRateLimit as { maxReplies: number }).maxReplies >= 0
              ? Math.floor((rawRateLimit as { maxReplies: number }).maxReplies)
              : DEFAULT_RATE_LIMIT_MAX_REPLIES,
            window: typeof (rawRateLimit as { window?: unknown }).window === 'number'
              && Number.isFinite((rawRateLimit as { window: number }).window)
              && (rawRateLimit as { window: number }).window >= 1000
              ? Math.floor((rawRateLimit as { window: number }).window)
              : DEFAULT_RATE_LIMIT_WINDOW,
            exemptOwner: (rawRateLimit as { exemptOwner?: unknown }).exemptOwner !== false,
          }
        : defaults.groupRateLimit
  const rawGroupCtx = raw?.groupContext as unknown
  const groupContext: GroupContextConfig = rawGroupCtx === false
    ? false
    : rawGroupCtx === true
      ? { maxMessages: DEFAULT_GROUP_CONTEXT_MAX }
      : rawGroupCtx && typeof rawGroupCtx === 'object'
        ? {
            maxMessages: typeof (rawGroupCtx as { maxMessages?: unknown }).maxMessages === 'number'
              && Number.isFinite((rawGroupCtx as { maxMessages: number }).maxMessages)
              && (rawGroupCtx as { maxMessages: number }).maxMessages >= 0
              ? Math.floor((rawGroupCtx as { maxMessages: number }).maxMessages)
              : DEFAULT_GROUP_CONTEXT_MAX,
          }
        : defaults.groupContext
  const rawMute = raw?.muteMeaningless as unknown
  const muteMeaningless: MuteMeaninglessConfig = rawMute === false
    ? false
    : rawMute === true
      ? { mute: false, duration: DEFAULT_MUTE_MEANINGLESS_DURATION, notify: true, prompt: DEFAULT_MUTE_MEANINGLESS_PROMPT }
      : rawMute && typeof rawMute === 'object'
        ? {
            mute: typeof (rawMute as { mute?: unknown }).mute === 'boolean'
              ? (rawMute as { mute: boolean }).mute
              : false,
            duration: typeof (rawMute as { duration?: unknown }).duration === 'number'
              && Number.isFinite((rawMute as { duration: number }).duration)
              && (rawMute as { duration: number }).duration > 0
              ? Math.min(2_592_000_000, Math.max(1_000, Math.floor((rawMute as { duration: number }).duration)))
              : DEFAULT_MUTE_MEANINGLESS_DURATION,
            notify: typeof (rawMute as { notify?: unknown }).notify === 'boolean'
              ? (rawMute as { notify: boolean }).notify
              : true,
            prompt: typeof (rawMute as { prompt?: unknown }).prompt === 'string'
              ? (rawMute as { prompt: string }).prompt
              : DEFAULT_MUTE_MEANINGLESS_PROMPT,
          }
        : defaults.muteMeaningless
  const resolvedPrompt = resolveSystemPrompt(raw)
  return {
    model: { ...defaults.model, ...raw?.model },
    reasoningEffort: raw?.reasoningEffort ?? defaults.reasoningEffort,
    systemPrompt: resolvedPrompt.template,
    ownerOnly: raw?.ownerOnly ?? defaults.ownerOnly,
    nonOwnerReadonly: raw?.nonOwnerReadonly ?? defaults.nonOwnerReadonly,
    allowGroups: raw?.allowGroups ?? defaults.allowGroups,
    atReplyProbability,
    proactiveReply,
    groupRateLimit,
    groupContext,
    muteMeaningless,
    advanced: {
      ...defaults.advanced,
      ...raw?.advanced,
      limits: { ...defaults.advanced.limits, ...raw?.advanced?.limits },
      policies: { ...defaults.advanced.policies, ...raw?.advanced?.policies },
      nonOwnerAllowedTools: raw?.advanced?.nonOwnerAllowedTools ?? defaults.advanced.nonOwnerAllowedTools,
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

export async function apply(ctx: Context, raw?: RawConfig) {
  const state = { current: normalizeConfig(raw) }
  let migratedFromPersona = resolveSystemPrompt(raw).migratedFromPersona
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

  // The Bot core's tools registry when it has one (newer cores), else harness's own, provided here for older cores;
  // harness runs its sessions' calls over it either way
  const { executor: tools, provided: ownRegistry } = setupTools(ctx, toolSettings)
  ctx.logger('harness').debug(ownRegistry ? 'no tools registry on this Bot: harness provides ctx.tools' : 'using the Bot\'s tools registry')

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
  let currentPromptTemplate = state.current.systemPrompt.trim()
  const sandbox: Sandbox = {
    workspace,
    readable: [...new Set([...userReadonlyDirs, ...toolchainDirs])],
    readonly,
  }
  let prompt = systemPrompt({ workspace, readonlyDirs: userReadonlyDirs, template: currentPromptTemplate })

  const aiInfo = () => ctx.ai.get(state.current.model.ai || undefined)
  const warnIfNoTools = () => {
    const selected = aiInfo()
    if (selected?.tools === false) {
      ctx.logger('harness').warn(`selected AI "${selected.name}" has tool calling disabled (tools: false); harness requires tool calling`)
    }
  }
  warnIfNoTools()

  // Apply config edits in place without restarting harness or dropping active sessions
  ctx.on('internal/update', (nextRaw: RawConfig) => {
    const next = normalizeConfig(nextRaw)
    migratedFromPersona = resolveSystemPrompt(nextRaw).migratedFromPersona
    state.current = next
    toolSettings.current = {
      defaultPolicy: next.advanced.defaultPolicy,
      policies: next.advanced.policies,
      outputLimit: next.advanced.limits.toolOutputLimit,
    }
    const nextReadonlyDirs = realDirs(next.advanced.readonlyDirs)
    const nextPromptTemplate = next.systemPrompt.trim()
    const dirsChanged = nextReadonlyDirs.join('\0') !== userReadonlyDirs.join('\0')
    const promptChanged = nextPromptTemplate !== currentPromptTemplate
    if (dirsChanged) {
      userReadonlyDirs = nextReadonlyDirs
      sandbox.readable = [...new Set([...userReadonlyDirs, ...toolchainDirs])]
    }
    if (dirsChanged || promptChanged) {
      currentPromptTemplate = nextPromptTemplate
      prompt = systemPrompt({ workspace, readonlyDirs: userReadonlyDirs, template: currentPromptTemplate })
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
  const ownerNotes = new OwnerNotesStore(path.join(dataDir, 'owner-notes.json'))
  await ownerNotes.load()
  if (disposed) return
  const store = new SessionStore(sessionsDir, {
    maxSessions: () => state.current.advanced.limits.maxStoredSessions,
  })
  store.prune()
  const paths: DeployPaths = { workspace, backups: backupsDir }

  const GROUP_READONLY_NOTE = '\n\n当前处于群聊只读模式：只能使用只读工具查看信息，不能修改文件、部署插件或改配置；若主人要求修改或部署，提醒对方私聊进行。'
  const OWNER_MEMORY_GUIDE = '\n\n当主人明确提出需要长期记住的要求、规矩、偏好或设定（例如“记住…”“以后都…”“不要再…”）时，主动调用 `owner_notes_manage`（action: "add"）持久保存；主人要求取消或更改某条长期要求时，先查看或直接调用 `owner_notes_manage` 删除/更新。'
  const isGroupReadonly = (session: AgentSession) => session.isGroup && state.current.advanced.groupReadonly
  const isNonOwnerReadonly = (session: AgentSession) => state.current.nonOwnerReadonly && session.turn?.byOwner === false
  const nonOwnerAllowed = () => new Set(state.current.advanced.nonOwnerAllowedTools.map(name => name.trim()).filter(Boolean))
  const isToolAllowedForSession = (session: AgentSession, def: { name: string; readonly?: boolean }): boolean => {
    // Sub-agents never spawn nested sub-agents or switch parent models
    if (session.isSubagent && (def.name === 'delegate_agent' || def.name === 'model_switch' || def.name === 'task_cancel')) return false
    // owner_notes_manage, model_switch, and task_cancel are strictly owner-only, and available to owners even in groupReadonly mode
    if (def.name === 'owner_notes_manage' || def.name === 'model_switch' || def.name === 'task_cancel') return session.turn?.byOwner !== false
    // delegate_agent inherits parent group/owner restrictions inside its child session, so owners can delegate even in groupReadonly mode
    if (def.name === 'delegate_agent' && session.turn?.byOwner !== false) return true
    if (isGroupReadonly(session) && !def.readonly) return false
    if (isNonOwnerReadonly(session) && !def.readonly && !nonOwnerAllowed().has(def.name)) return false
    return true
  }

  // Guard rail in addition to filtering specs: block disallowed tool calls in read-only group or non-owner turns
  ctx.on('harness/tool-before', (event, next) => {
    if (event.session instanceof AgentSession && !event.tool.readonly) {
      if (event.session.isSubagent && (event.tool.name === 'delegate_agent' || event.tool.name === 'model_switch' || event.tool.name === 'task_cancel')) {
        return { block: true, reason: `子代理中不能调用 ${event.tool.name}` }
      }
      if (event.tool.name === 'owner_notes_manage' || event.tool.name === 'model_switch' || event.tool.name === 'task_cancel') {
        if (event.session.turn?.byOwner === false) {
          return {
            block: true,
            reason: event.tool.name === 'model_switch'
              ? '只有机器人主人可以切换当前会话的模型'
              : event.tool.name === 'task_cancel'
                ? '只有机器人主人可以取消后台任务'
                : '只有机器人主人可以修改长期要求',
          }
        }
        return next()
      }
      if (event.tool.name === 'delegate_agent' && event.session.turn?.byOwner !== false) {
        return next()
      }
      if (isGroupReadonly(event.session)) {
        return { block: true, reason: `当前处于群聊只读模式，不能调用 ${event.tool.name}；请私聊机器人执行修改或部署操作` }
      }
      if (isNonOwnerReadonly(event.session) && !nonOwnerAllowed().has(event.tool.name)) {
        return { block: true, reason: `当前发言人不是机器人主人，非主人仅允许调用只读工具（及白名单允许的工具），不能调用 ${event.tool.name}` }
      }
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
    system: (session) => {
      let text = prompt
      text += ownerNotes.formatForPrompt()
      if (session.turn?.byOwner !== false) text += OWNER_MEMORY_GUIDE
      if (isNonOwnerReadonly(session)) {
        const extra = [...nonOwnerAllowed()]
        const extraNote = extra.length ? `（另已额外授权使用：${extra.join('、')}）` : ''
        text += `\n\n当前发言人不是机器人主人，处于只读限制模式：默认只能使用只读工具查询和回答问题${extraNote}，不能调用未授权的修改、执行或部署工具。`
      }
      if (isGroupReadonly(session)) text += GROUP_READONLY_NOTE
      return text
    },
    allowTool: isToolAllowedForSession,
    settings: loopSettings,
    daily,
    store,
  })
  new AgentService(ctx, manager)

  const owners = new Owners(ctx)
  const tasks = new BackgroundTaskManager()
  const approvals = new ApprovalGate(() => state.current.advanced.approvalTimeout)
  ctx.effect(() => () => {
    tasks.dispose()
    approvals.dispose()
    manager.dispose()
    void store.flush()
  })

  // Harness's own tools go into whichever registry ctx.tools is, through inject: harness's ctx sees the core's only
  // that way, and they come back if the registry restarts. With harness's own they arrive once harness is up
  ctx.inject(['tools'], (scope) => {
    registerFileTools(scope, sandbox)
    registerDevTools(scope, sandbox)
    registerExecTools(scope, sandbox)
    registerWebTools(scope)
    registerCommandTools(scope)
    registerFrameworkTools(scope, paths)
    registerChatTools(scope, { daily, manager, model: modelLabel, ownerNotes, tasks, sandbox })
    registerBotTools(scope, { owners, sandbox })
  })
  registerChat(ctx, {
    manager,
    approvals,
    daily,
    dailyBudget: () => state.current.advanced.limits.dailyTokenBudget,
    paths,
    sandbox,
    model: modelLabel,
    ownerOnly: () => state.current.ownerOnly,
    allowGroups: () => state.current.allowGroups,
    atReplyProbability: () => state.current.atReplyProbability,
    proactiveReply: () => state.current.proactiveReply,
    groupRateLimit: () => state.current.groupRateLimit,
    groupContext: () => state.current.groupContext,
    muteMeaningless: () => state.current.muteMeaningless,
    classifyMeaningless: (content, rulePrompt, context) => classifyMeaninglessMessage(
      content,
      rulePrompt.trim() || DEFAULT_MUTE_MEANINGLESS_PROMPT,
      { ai: () => ctx.ai, settings: loopSettings, daily },
      context,
    ),
    queueNotice: () => {
      const notice = state.current.advanced.queueNotice
      return notice === false ? '' : notice.text
    },
    compact: session => compactSession(session, { ai: () => ctx.ai, settings: loopSettings, daily }, new AbortController().signal, { keepRecentTurns: 1 }),
    ownerNotes,
    tasks,
  })

  // Optional WebUI API: tools, status, session history/details, stop/delete, and in-page approvals
  const apiHandler = createHarnessApiHandler({
    tools,
    manager,
    approvals,
    owners,
    daily,
    dailyBudget: () => state.current.advanced.limits.dailyTokenBudget,
    store,
    prompt: () => ({
      template: state.current.systemPrompt,
      defaultTemplate: DEFAULT_SYSTEM_PROMPT,
      migratedFromPersona,
    }),
  })
  ctx.inject(['webuiServer'], (scope) => {
    scope.webuiServer.route('/api/harness', { fetch: apiHandler })
  })
}
