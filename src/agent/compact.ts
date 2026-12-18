import { cacheTokensOf, type AiProvider, type ChatMessage, type ChatPart, type ChatResult } from '../ai.js'
import { DailyBudget, estimateTokens } from './budget.js'
import type { LoopSettings } from './loop.js'
import type { AgentSession, SessionEvent } from './session.js'

export const DEFAULT_CONTEXT_WINDOW = 128_000
export const DEFAULT_COMPACT_AT = 0.8

const MAX_TOOL_OUTPUT_CHARS = 1500
const MAX_TOOL_ARGS_CHARS = 1500

const SUMMARY_SYSTEM_PROMPT = [
  '你是对话上下文压缩助手。请把较早的对话记录压缩成简洁、准确、结构化的中文摘要，供后续对话继续推进任务。',
  '请务必保留以下关键信息（没有则省略对应条目，不要编造）：',
  '1. 用户的目标、核心需求与重要约束',
  '2. 已创建或修改的文件及关键路径',
  '3. 已执行的命令、构建、测试、部署及结果',
  '4. 当前存在的错误、阻塞或未决问题',
  '5. 下一步计划与约定',
  '输出纯摘要正文，控制篇幅，去掉寒暄和重复细节。',
].join('\n')

function lastCompactionOf(events: readonly SessionEvent[]): Extract<SessionEvent, { type: 'compaction' }> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'compaction') return event
  }
  return undefined
}

function isConversationEvent(event: SessionEvent): boolean {
  return event.type === 'user' || event.type === 'assistant' || event.type === 'tool'
}

/**
 * Finds the event index `upTo` separating older turns to summarize from recent turns to keep verbatim.
 * Only splits at a clean `user` turn boundary outside any `assistant(toolCalls) -> tool` sequence.
 */
export function findSplitIndex(events: readonly SessionEvent[], keepRecentTurns = 2): number | undefined {
  const prev = lastCompactionOf(events)
  const scanStart = prev ? Math.min(Math.max(0, prev.upTo), events.length) : 0

  const pendingToolCalls = new Set<string>()
  const cleanUserIndices: number[] = []

  for (let i = scanStart; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'assistant') {
      if (event.toolCalls?.length) {
        for (const call of event.toolCalls) pendingToolCalls.add(call.id)
      }
    } else if (event.type === 'tool') {
      pendingToolCalls.delete(event.toolCallId)
    } else if (event.type === 'turn/end') {
      pendingToolCalls.clear()
    } else if (event.type === 'user') {
      if (pendingToolCalls.size === 0) cleanUserIndices.push(i)
    }
  }

  if (cleanUserIndices.length < 2) return undefined

  const keep = Math.min(Math.max(1, keepRecentTurns), cleanUserIndices.length - 1)
  const initialPos = cleanUserIndices.length - keep

  for (let pos = initialPos; pos < cleanUserIndices.length; pos++) {
    const candidate = cleanUserIndices[pos]
    let conversationCount = 0
    for (let i = scanStart; i < candidate; i++) {
      if (isConversationEvent(events[i])) conversationCount++
    }
    if (conversationCount >= 2) return candidate
  }

  return undefined
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n...（已截断，原文共 ${text.length} 字符）`
}

function formatContent(content: string | ChatPart[]): string {
  if (typeof content === 'string') return content
  return content
    .map(part => (part.type === 'image' ? '[图片]' : part.text))
    .join('\n')
}

/** Formats older events (plus any previous summary) into a compact transcript for the summarizer model */
export function renderForSummary(events: readonly SessionEvent[], previousSummary?: string): string {
  const sections: string[] = []
  if (previousSummary?.trim()) {
    sections.push(`[之前的摘要]\n${previousSummary.trim()}`)
  }

  for (const event of events) {
    if (event.type === 'user') {
      const text = formatContent(event.content).trim()
      if (text) sections.push(`用户：${text}`)
    } else if (event.type === 'assistant') {
      const parts: string[] = []
      if (event.content.trim()) parts.push(event.content.trim())
      if (event.toolCalls?.length) {
        for (const call of event.toolCalls) {
          parts.push(`[调用工具 ${call.name}] ${truncateText(call.arguments, MAX_TOOL_ARGS_CHARS)}`)
        }
      }
      if (parts.length) sections.push(`助手：${parts.join('\n')}`)
    } else if (event.type === 'tool') {
      const label = event.isError ? '错误' : '结果'
      const text = truncateText(formatContent(event.content).trim(), MAX_TOOL_OUTPUT_CHARS)
      sections.push(`[工具 ${event.name} ${label}] ${text}`)
    }
  }

  return sections.join('\n\n')
}

async function requestSummary(
  ai: AiProvider,
  messages: ChatMessage[],
  settings: LoopSettings,
  signal: AbortSignal,
): Promise<ChatResult> {
  const baseOptions = {
    ai: settings.ai || undefined,
    model: settings.model || undefined,
    signal,
  }
  if (typeof ai.streamChat === 'function') {
    let result: ChatResult | undefined
    let text = ''
    for await (const chunk of ai.streamChat(messages, {
      ...baseOptions,
      body: { stream_options: { include_usage: true } },
    })) {
      if (chunk.type === 'text') text += chunk.text
      else if (chunk.type === 'done') result = chunk.result
    }
    if (result) return result
    if (text) {
      return { text, ai: settings.ai ?? '', model: settings.model ?? '', raw: {} }
    }
    throw new Error('Summary stream ended without a result')
  }
  return ai.chat(messages, baseOptions)
}

export interface CompactDeps {
  ai: () => AiProvider
  settings: () => LoopSettings
  daily: DailyBudget
}

export interface CompactResult {
  compacted: boolean
  summary?: string
  upTo?: number
}

/**
 * Summarizes older turns into a `compaction` event (design §12, §13.1).
 * Leaves `session.events` untouched and returns `{ compacted: false }` when there is not enough history to compact.
 */
export async function compactSession(
  session: AgentSession,
  deps: CompactDeps,
  signal: AbortSignal,
  options?: { keepRecentTurns?: number },
): Promise<CompactResult> {
  const upTo = findSplitIndex(session.events, options?.keepRecentTurns ?? 2)
  if (upTo === undefined) return { compacted: false }

  const prev = lastCompactionOf(session.events)
  const sliceStart = prev ? Math.min(Math.max(0, prev.upTo), upTo) : 0
  const transcript = renderForSummary(session.events.slice(sliceStart, upTo), prev?.summary)
  if (!transcript.trim()) return { compacted: false }

  const promptMessages: ChatMessage[] = [
    { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
    { role: 'user', content: `请将以下较早的对话记录压缩为简洁的摘要：\n\n${transcript}` },
  ]

  const result = await requestSummary(deps.ai(), promptMessages, deps.settings(), signal)
  if (signal.aborted) return { compacted: false }

  const input = result.usage?.input ?? estimateTokens(promptMessages)
  const output = result.usage?.output ?? estimateTokens(result.text)
  const { cacheRead, cacheWrite } = cacheTokensOf(result.usage)
  session.usage.input += input
  session.usage.output += output
  if (cacheRead > 0) session.usage.cacheRead = (session.usage.cacheRead ?? 0) + cacheRead
  if (cacheWrite > 0) session.usage.cacheWrite = (session.usage.cacheWrite ?? 0) + cacheWrite
  await deps.daily.add(input + output, {
    input,
    output,
    cacheRead,
    cacheWrite,
    model: result.model || deps.settings().model || session.model,
  })

  const summary = result.text.trim()
  if (!summary) return { compacted: false }

  session.log({ type: 'compaction', summary, upTo })
  session.lastUsage = undefined
  return { compacted: true, summary, upTo }
}
