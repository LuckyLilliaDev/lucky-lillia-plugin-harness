import type { ReasoningEffort } from '../ai.js'
import { formatTokens } from './budget.js'
import { runTurn, type LoopDeps } from './loop.js'
import { AgentSession, type ChatBinding, type ReplyRef, type SessionEvent } from './session.js'

export const MAX_PROGRESS_CHARS = 30
export const DEFAULT_BG_TIMEOUT_MS = 900_000
const DEFAULT_ESTIMATED_MS = 180_000
const MAX_HISTORY = 20

export type BackgroundTaskStatus = 'running' | 'done' | 'error' | 'cancelled' | 'timeout'

export interface BackgroundTaskInfo {
  id: string
  chat: string
  model: string
  task: string
  status: BackgroundTaskStatus
  progress: number
  phase: string
  startedAt: number
  finishedAt?: number
  steps?: number
  tokens?: number
  resultPreview?: string
}

export interface StartBackgroundTaskOptions {
  parent: AgentSession
  ai: string
  model: string
  label: string
  task: string
  reasoningEffort?: ReasoningEffort
  maxSteps?: number
  timeoutMs?: number
  estimatedMs?: number
  deps: LoopDeps
}

interface InternalTask {
  info: BackgroundTaskInfo
  controller: AbortController
  promise: Promise<void>
  timedOut: boolean
}

const TOOL_PHASE_LABELS: Record<string, string> = {
  read: '读取文件',
  list: '浏览目录',
  glob: '查找文件',
  grep: '搜索代码',
  write: '编写文件',
  edit: '修改代码',
  exec: '运行命令',
  plugin_create: '创建插件',
  plugin_build: '构建插件',
  plugin_test: '运行测试',
  plugin_deploy: '部署插件',
  web_search: '联网搜索',
  web_fetch: '抓取网页',
  web_read: '读取网页',
  web_screenshot: '网页截图',
  html_render: '渲染图片',
  chat_history: '查看记录',
  guild_members: '查看群成员',
  ai_chat: '调用模型',
}

/**
 * Formats a 25%/50%/75% milestone update guaranteed to stay strictly within 30 characters.
 * Example: `25% 正在渲染图片` (10 chars).
 */
export function formatMilestoneText(pct: 25 | 50 | 75, phase: string): string {
  const prefix = `${pct}% `
  const clean = phase.replace(/\s+/g, '').trim() || '处理中'
  const prefixChars = [...prefix]
  const budget = Math.max(0, MAX_PROGRESS_CHARS - prefixChars.length)
  if (budget === 0) return prefixChars.slice(0, MAX_PROGRESS_CHARS).join('').trimEnd()
  const body = [...clean].slice(0, budget).join('')
  return `${prefix}${body}`.trimEnd()
}

function phaseForTool(name: string): string {
  return TOOL_PHASE_LABELS[name] ?? '执行工具中'
}

/**
 * Runs delegated long-running AgentSessions in the background so the foreground QQ chat stays
 * completely non-blocking, reporting concise (<= 20 char) progress at 25% / 50% / 75% and
 * delivering the final output directly to the originating chat when complete.
 */
export class BackgroundTaskManager {
  private seq = 0
  private readonly tasks = new Map<string, InternalTask>()
  private readonly history: BackgroundTaskInfo[] = []
  private readonly tickIntervalMs: number

  constructor(options: { tickIntervalMs?: number } = {}) {
    this.tickIntervalMs = options.tickIntervalMs ?? 5_000
  }

  start(options: StartBackgroundTaskOptions): BackgroundTaskInfo {
    const id = String(++this.seq)
    const { parent, ai, model, label, task, reasoningEffort, maxSteps } = options
    const timeoutMs = options.timeoutMs ?? DEFAULT_BG_TIMEOUT_MS
    const estimatedMs = Math.max(1_000, options.estimatedMs ?? DEFAULT_ESTIMATED_MS)
    const originReply: ReplyRef | undefined = parent.turn?.reply
      ? { messageId: parent.turn.reply.messageId, referrer: parent.turn.reply.referrer }
      : undefined

    const controller = new AbortController()
    const info: BackgroundTaskInfo = {
      id,
      chat: parent.chat,
      model: label,
      task: task.trim().slice(0, 120),
      status: 'running',
      progress: 0,
      phase: '任务启动',
      startedAt: Date.now(),
    }

    const emitted = new Set<25 | 50 | 75>()
    const sendMilestone = (pct: 25 | 50 | 75, phase: string) => {
      if (info.status !== 'running' || emitted.has(pct)) return
      emitted.add(pct)
      info.progress = Math.max(info.progress, pct)
      info.phase = phase
      const text = formatMilestoneText(pct, phase)
      void parent.send(text, originReply).catch(() => {})
    }

    const advanceTo = (rawPct: number, phase: string) => {
      if (info.status !== 'running') return
      const pct = Math.min(99, Math.max(info.progress, Math.floor(rawPct)))
      info.progress = pct
      if (phase) info.phase = phase
      for (const milestone of [25, 50, 75] as const) {
        if (pct >= milestone && !emitted.has(milestone)) {
          sendMilestone(milestone, phase)
        }
      }
    }

    const baseDeps = options.deps
    const expectedSteps = Math.max(3, Math.min(12, maxSteps ?? Math.min(10, baseDeps.settings().maxSteps)))
    let completedSteps = 0

    const childBinding: ChatBinding = {
      send: (text, reply) => parent.send(text, reply ?? originReply),
      sendMedia: (fragment, reply) => parent.sendMedia(fragment, reply ?? originReply),
      approve: request => parent.approve(request),
    }

    const handleChildEvent = (event: SessionEvent) => {
      if (info.status !== 'running') return
      if (event.type === 'todo' && event.items.length > 0) {
        const done = event.items.filter(item => item.status === 'done').length
        const active = event.items.find(item => item.status === 'in_progress')
        const pct = Math.floor((done / event.items.length) * 100)
        const phase = active?.content?.slice(0, 24) || (done > 0 ? `已完成${done}/${event.items.length}项` : '规划任务中')
        if (pct >= 25) advanceTo(pct, phase)
        else info.phase = phase
        return
      }
      if (event.type === 'assistant') {
        completedSteps++
        const firstTool = event.toolCalls?.[0]?.name
        const phase = firstTool ? phaseForTool(firstTool) : '整理结果中'
        // Map step count monotonically across 25% -> 50% -> 75%
        const stepPct = Math.min(80, Math.round((completedSteps / expectedSteps) * 85))
        if (completedSteps === 1 && stepPct < 25) {
          advanceTo(25, phase)
        } else {
          advanceTo(stepPct, phase)
        }
        return
      }
      if (event.type === 'tool') {
        info.phase = phaseForTool(event.name)
      }
    }

    const child = new AgentSession(parent.chat, parent.workspace, label, childBinding, {
      isGroup: parent.isGroup,
      isSubagent: true,
      onEvent: handleChildEvent,
      onProgress: (text) => {
        if (text.trim()) info.phase = text.trim().slice(0, 24)
      },
    })
    child.origin = parent.origin ? { ...parent.origin } : undefined
    child.modelOverride = {
      ai,
      model,
      ...reasoningEffort ? { reasoningEffort } : {},
    }
    child.turn = {
      controller,
      step: 0,
      tokens: 0,
      byOwner: parent.turn?.byOwner ?? true,
      userId: parent.turn?.userId,
      userName: parent.turn?.userName,
      reply: originReply,
    }
    child.log({ type: 'user', content: task.trim() })

    const subDeps: LoopDeps = {
      ...baseDeps,
      settings: () => {
        const base = baseDeps.settings()
        const cap = maxSteps ?? Math.min(15, base.maxSteps)
        return { ...base, maxSteps: Math.max(1, Math.min(50, cap)) }
      },
    }

    const entry: InternalTask = { info, controller, promise: Promise.resolve(), timedOut: false }

    const timeoutTimer = setTimeout(() => {
      if (info.status !== 'running') return
      entry.timedOut = true
      controller.abort(new Error(`后台任务超时（${Math.round(timeoutMs / 1000)} 秒）`))
    }, timeoutMs)
    timeoutTimer.unref?.()

    // Time-based fallback milestones for slow single-step reasoning models (e.g. xhigh)
    const progressTimer = setInterval(() => {
      if (info.status !== 'running') return
      const elapsed = Date.now() - info.startedAt
      const timePct = Math.min(75, Math.floor((elapsed / estimatedMs) * 100))
      if (timePct >= 75 && !emitted.has(75)) sendMilestone(75, info.phase === '任务启动' ? '模型仍在处理' : info.phase)
      else if (timePct >= 50 && !emitted.has(50)) sendMilestone(50, info.phase === '任务启动' ? '模型推理生成中' : info.phase)
      else if (timePct >= 25 && !emitted.has(25)) sendMilestone(25, info.phase === '任务启动' ? '模型深度思考中' : info.phase)
    }, this.tickIntervalMs)
    progressTimer.unref?.()

    entry.promise = (async () => {
      try {
        const outcome = await runTurn(child, subDeps)
        parent.usage.input += child.usage.input
        parent.usage.output += child.usage.output
        if (child.usage.cacheRead) parent.usage.cacheRead = (parent.usage.cacheRead ?? 0) + child.usage.cacheRead
        if (child.usage.cacheWrite) parent.usage.cacheWrite = (parent.usage.cacheWrite ?? 0) + child.usage.cacheWrite
        info.steps = outcome.steps
        info.tokens = outcome.tokens
        info.finishedAt = Date.now()

        if (entry.timedOut) {
          info.status = 'timeout'
          info.phase = '已超时'
          info.resultPreview = `超时（${Math.round(timeoutMs / 1000)}秒）`
          await parent.send(`后台任务 #${id}（${label}）超时（${Math.round(timeoutMs / 1000)} 秒内未完成）。`, originReply).catch(() => {})
          return
        }
        if (outcome.reason === 'stopped' || controller.signal.aborted) {
          info.status = 'cancelled'
          info.phase = '已取消'
          info.resultPreview = '已取消'
          return
        }
        if (outcome.reason === 'error') {
          info.status = 'error'
          info.phase = '执行失败'
          info.resultPreview = outcome.text.slice(0, 120)
          await parent.send(`后台任务 #${id}（${label}）出错：${outcome.text}`, originReply).catch(() => {})
          return
        }

        info.status = 'done'
        info.progress = 100
        info.phase = '已完成'
        const finalText = outcome.text.trim()
        info.resultPreview = finalText.slice(0, 120)
        if (finalText) {
          const sec = Math.max(1, Math.round((info.finishedAt - info.startedAt) / 1000))
          const header = `**后台任务 #${id} 完成**（${label} · ${sec}s · ${formatTokens(outcome.tokens)} tokens）`
          await parent.send(`${header}\n\n${finalText}`, originReply).catch(() => {})
        }
      } catch (error) {
        info.finishedAt = Date.now()
        if (entry.timedOut) {
          info.status = 'timeout'
          info.phase = '已超时'
          await parent.send(`后台任务 #${id}（${label}）超时。`, originReply).catch(() => {})
        } else if (controller.signal.aborted) {
          info.status = 'cancelled'
          info.phase = '已取消'
        } else {
          info.status = 'error'
          info.phase = '执行失败'
          const msg = error instanceof Error ? error.message : String(error)
          info.resultPreview = msg.slice(0, 120)
          await parent.send(`后台任务 #${id}（${label}）执行失败：${msg}`, originReply).catch(() => {})
        }
      } finally {
        clearTimeout(timeoutTimer)
        clearInterval(progressTimer)
        child.turn = undefined
        child.closed = true
        this.tasks.delete(id)
        this.history.unshift({ ...info })
        if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY
      }
    })()

    this.tasks.set(id, entry)
    return { ...info }
  }

  running(chat?: string): BackgroundTaskInfo[] {
    const out: BackgroundTaskInfo[] = []
    for (const entry of this.tasks.values()) {
      if (chat && entry.info.chat !== chat && !entry.info.chat.startsWith(`${chat}#u:`)) continue
      out.push({ ...entry.info })
    }
    return out
  }

  list(chat?: string): BackgroundTaskInfo[] {
    const active = this.running(chat)
    const past = chat
      ? this.history.filter(item => item.chat === chat || item.chat.startsWith(`${chat}#u:`))
      : [...this.history]
    return [...active, ...past]
  }

  cancel(rawId: string): BackgroundTaskInfo | undefined {
    const id = rawId.trim().replace(/^#/, '')
    const entry = this.tasks.get(id)
    if (!entry) return undefined
    entry.info.status = 'cancelled'
    entry.info.phase = '已取消'
    entry.controller.abort(new Error('cancelled'))
    return { ...entry.info }
  }

  cancelByChat(chat: string): number {
    let count = 0
    for (const entry of this.tasks.values()) {
      if (entry.info.chat === chat || entry.info.chat.startsWith(`${chat}#u:`)) {
        entry.info.status = 'cancelled'
        entry.info.phase = '已取消'
        entry.controller.abort(new Error('cancelled'))
        count++
      }
    }
    return count
  }

  async idle(): Promise<void> {
    while (this.tasks.size) {
      await Promise.allSettled([...this.tasks.values()].map(item => item.promise))
    }
  }

  dispose() {
    for (const entry of this.tasks.values()) {
      entry.controller.abort(new Error('disposed'))
    }
    this.tasks.clear()
  }
}
