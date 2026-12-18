import { randomUUID } from 'node:crypto'
import type { h } from '@luckylillia-dev/plugin-sdk'
import type { ChatMessage, ChatPart, ReasoningEffort, ToolCall } from '../ai.js'
import { admitSession, type ApprovalAnswer, type ApprovalRequest, type HarnessSession } from '../tools-service/guard.js'
import type { AgentSessionInfo, TodoItem } from '../types.js'

export type TurnEndReason = 'done' | 'stopped' | 'error' | 'max-steps' | 'budget' | 'loop' | 'interrupted'

/**
 * The session log (design §13.1): persisted as append-only JSONL when a SessionStore is attached. Every request to
 * the model is rebuilt from it (messagesOf), so restarts recover the exact conversation state.
 */
export type SessionEvent =
  | { type: 'session/start'; id: string; chat: string; model: string; isGroup?: boolean; time: number }
  | { type: 'user'; content: string | ChatPart[]; time: number }
  | { type: 'assistant'; content: string; reasoning?: string; thoughtSignature?: string; toolCalls?: ToolCall[]; usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number }; time: number }
  | { type: 'tool'; toolCallId: string; name: string; content: string | ChatPart[]; isError: boolean; details?: unknown; time: number }
  | { type: 'approval'; id: string; tool: string; decision: 'allowed' | 'denied' | 'timeout' | 'cancelled'; by?: string; time: number }
  | { type: 'todo'; items: TodoItem[]; time: number }
  | { type: 'compaction'; summary: string; upTo: number; time: number }
  | { type: 'turn/end'; reason: TurnEndReason; time: number }

type Unstamped<T> = T extends unknown ? Omit<T, 'time'> : never

export interface ReplyRef {
  messageId?: string
  referrer?: unknown
}

export interface SessionOrigin {
  botSid: string
  platform: string
  selfId: string
  channelId: string
  guildId?: string
}

export interface QueuedMessage {
  content: string | ChatPart[]
  reply?: ReplyRef
  userId?: string
  userName?: string
}

/** What the chat the session talks in does for it */
export interface ChatBinding {
  /** A message to the chat now (reply, progress) */
  send(text: string, reply?: ReplyRef): Promise<void>
  /** Sends a standalone native media fragment (e.g. h.image for PNG/GIF) */
  sendMedia?(fragment: h.Fragment, reply?: ReplyRef): Promise<void>
  /** Asks the owner; resolves with their answer, or a denial on timeout or abort */
  approve(request: ApprovalRequest, session: AgentSession): Promise<ApprovalAnswer>
}

export interface TurnState {
  controller: AbortController
  step: number
  tokens: number
  /** Whether every user message in this turn came from a bot owner */
  byOwner: boolean
  /** Sender userId of the message currently being answered */
  userId?: string
  /** Display name / nick of the sender */
  userName?: string
  /** The incoming message this turn is currently answering, so quotes never mix up across users */
  reply?: ReplyRef
  /** The latest progress a tool reported */
  status?: string
}

const OMITTED_IMAGE: ChatPart = { type: 'text', text: '[较早的图片已省略]' }

function stripImages(content: string | ChatPart[]): string | ChatPart[] {
  if (typeof content === 'string') return content
  let changed = false
  const next = content.map((part): ChatPart => {
    if (part.type === 'image') {
      changed = true
      return OMITTED_IMAGE
    }
    return part
  })
  return changed ? next : content
}

function eventToMessage(event: SessionEvent): ChatMessage | undefined {
  if (event.type === 'user') return { role: 'user', content: event.content }
  if (event.type === 'assistant') {
    return {
      role: 'assistant',
      content: event.content,
      ...event.toolCalls?.length ? { toolCalls: event.toolCalls } : {},
      ...event.reasoning ? { reasoning: event.reasoning } : {},
      ...event.thoughtSignature ? { thoughtSignature: event.thoughtSignature } : {},
    }
  }
  if (event.type === 'tool') return { role: 'tool', toolCallId: event.toolCallId, name: event.name, content: event.content }
  return undefined
}

/**
 * The history the model is sent. Without compaction it is append-only verbatim so every request shares the previous
 * one's prefix; after a compaction event it starts from the latest summary plus the events from `upTo` onward,
 * omitting images from earlier turns (design §12).
 */
export function messagesOf(events: readonly SessionEvent[]): ChatMessage[] {
  let cIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'compaction') {
      cIdx = i
      break
    }
  }

  if (cIdx === -1) {
    const messages: ChatMessage[] = []
    for (const event of events) {
      const msg = eventToMessage(event)
      if (msg) messages.push(msg)
    }
    return messages
  }

  const compaction = events[cIdx] as Extract<SessionEvent, { type: 'compaction' }>
  const messages: ChatMessage[] = [
    { role: 'user', content: `[较早对话的摘要]\n${compaction.summary}` },
  ]
  const start = Math.min(Math.max(0, compaction.upTo), events.length)
  for (let i = start; i < events.length; i++) {
    const event = events[i]
    if (event.type === 'compaction') continue
    const msg = eventToMessage(event)
    if (msg) messages.push(msg)
  }

  let lastUserIdx = -1
  for (let i = messages.length - 1; i >= 1; i--) {
    if (messages[i].role === 'user') {
      lastUserIdx = i
      break
    }
  }
  if (lastUserIdx > 1) {
    for (let i = 1; i < lastUserIdx; i++) {
      const msg = messages[i]
      if (typeof msg.content !== 'string') {
        const stripped = stripImages(msg.content)
        if (stripped !== msg.content) {
          messages[i] = { ...msg, content: stripped }
        }
      }
    }
  }

  return messages
}

export interface ModelOverride {
  ai?: string
  model?: string
  reasoningEffort?: ReasoningEffort
}

export interface SessionInit {
  id?: string
  createdAt?: number
  isGroup?: boolean
  /** True for child sessions spawned by delegate_agent (blocks nested sub-agent recursion) */
  isSubagent?: boolean
  events?: SessionEvent[]
  onEvent?: (event: SessionEvent, sessionId: string) => void
  onProgress?: (text: string) => void
}

export class AgentSession implements HarnessSession {
  readonly id: string
  readonly createdAt: number
  readonly isGroup: boolean
  readonly isSubagent: boolean
  readonly events: SessionEvent[] = []
  readonly reads = new Map<string, number>()
  readonly todo: TodoItem[] = []
  /** Messages waiting for the next step (string or rich QueuedMessage carrying its reply ref) */
  readonly queue: (string | ChatPart[] | QueuedMessage)[] = []
  /** Tools the owner allowed for the rest of the session (/y!) */
  readonly allowed = new Set<string>()
  readonly usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number } = { input: 0, output: 0 }
  /** Usage of the last answer, and how many messages the history had then: the base of the next estimate */
  lastUsage?: { tokens: number; messages: number }
  /** Per-session dynamic model override (set by /model or model_switch) */
  modelOverride?: ModelOverride
  /** Latest bot / channel / guild this session received messages from */
  origin?: SessionOrigin
  /** Last non-@ group ambient message sequence number already attached to this session */
  lastGroupSeq = 0
  turn?: TurnState
  closed = false
  /** For other plugins' tools (types.ts AgentSession) */
  get byOwner(): boolean {
    return this.turn?.byOwner === true
  }
  get userId(): string | undefined {
    return this.turn?.userId
  }
  private readonly onEvent?: (event: SessionEvent, sessionId: string) => void
  private readonly onProgress?: (text: string) => void

  constructor(
    readonly chat: string,
    readonly workspace: string,
    readonly model: string,
    private readonly binding: ChatBinding,
    init: SessionInit = {},
  ) {
    this.id = init.id ?? randomUUID()
    this.createdAt = init.createdAt ?? Date.now()
    this.isGroup = !!init.isGroup
    this.isSubagent = !!init.isSubagent
    this.onEvent = init.onEvent
    this.onProgress = init.onProgress
    admitSession(this)
    if (init.events?.length) {
      this.events.push(...init.events)
      this.hydrateFromEvents()
    } else {
      this.log({ type: 'session/start', id: this.id, chat, model, ...this.isGroup ? { isGroup: true } : {} })
    }
  }

  private hydrateFromEvents() {
    let msgCount = 0
    for (let i = 0; i < this.events.length; i++) {
      const event = this.events[i]
      if (event.type === 'user' || event.type === 'tool') {
        msgCount++
      } else if (event.type === 'assistant') {
        msgCount++
        if (event.usage) {
          this.usage.input += event.usage.input
          this.usage.output += event.usage.output
          if (event.usage.cacheRead) this.usage.cacheRead = (this.usage.cacheRead ?? 0) + event.usage.cacheRead
          if (event.usage.cacheWrite) this.usage.cacheWrite = (this.usage.cacheWrite ?? 0) + event.usage.cacheWrite
          this.lastUsage = { tokens: event.usage.input + event.usage.output, messages: msgCount }
        }
      } else if (event.type === 'todo') {
        this.todo.splice(0, this.todo.length, ...event.items.map(item => ({ ...item })))
      } else if (event.type === 'compaction') {
        this.lastUsage = undefined
        const start = Math.min(Math.max(0, event.upTo), i)
        msgCount = 1
        for (let j = start; j < i; j++) {
          const prev = this.events[j]
          if (prev.type === 'user' || prev.type === 'assistant' || prev.type === 'tool') msgCount++
        }
      }
    }
  }

  log(event: Unstamped<SessionEvent>) {
    const stamped = { ...event, time: Date.now() } as SessionEvent
    this.events.push(stamped)
    this.onEvent?.(stamped, this.id)
  }

  setTodo(items: readonly TodoItem[]) {
    const copy = items.map(item => ({ content: item.content, status: item.status }))
    this.todo.splice(0, this.todo.length, ...copy)
    this.log({ type: 'todo', items: copy })
  }

  messages(): ChatMessage[] {
    return messagesOf(this.events)
  }

  send(text: string, reply?: ReplyRef): Promise<void> {
    return this.binding.send(text, reply ?? this.turn?.reply)
  }

  sendMedia(fragment: h.Fragment, reply?: ReplyRef): Promise<void> {
    if (!this.binding.sendMedia) return Promise.reject(new Error('当前会话不支持原生媒体发送'))
    return this.binding.sendMedia(fragment, reply ?? this.turn?.reply)
  }

  async approve(request: ApprovalRequest): Promise<ApprovalAnswer> {
    if (this.allowed.has(request.tool.name) && request.tool.sessionApproval !== false) return { allowed: true }
    return this.binding.approve(request, this)
  }

  progress(text: string) {
    if (this.turn) this.turn.status = text
    this.onProgress?.(text)
  }

  displayModel(): string {
    const ov = this.modelOverride
    if (ov?.ai && ov?.model) return `${ov.ai}/${ov.model}`
    if (ov?.model) return ov.model
    if (ov?.ai) return ov.ai
    return this.model
  }

  info(): AgentSessionInfo {
    return {
      id: this.id,
      chat: this.chat,
      model: this.displayModel(),
      createdAt: this.createdAt,
      running: !!this.turn,
      step: this.turn?.step ?? 0,
      queued: this.queue.length,
      todo: this.todo.map(item => ({ ...item })),
      usage: { ...this.usage },
    }
  }
}
