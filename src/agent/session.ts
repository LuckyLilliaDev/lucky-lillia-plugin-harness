import { randomUUID } from 'node:crypto'
import type { ChatMessage, ChatPart, ToolCall } from '../ai.js'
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
  | { type: 'assistant'; content: string; reasoning?: string; toolCalls?: ToolCall[]; usage?: { input: number; output: number }; time: number }
  | { type: 'tool'; toolCallId: string; name: string; content: string | ChatPart[]; isError: boolean; details?: unknown; time: number }
  | { type: 'approval'; id: string; tool: string; decision: 'allowed' | 'denied' | 'timeout' | 'cancelled'; by?: string; time: number }
  | { type: 'todo'; items: TodoItem[]; time: number }
  | { type: 'compaction'; summary: string; upTo: number; time: number }
  | { type: 'turn/end'; reason: TurnEndReason; time: number }

type Unstamped<T> = T extends unknown ? Omit<T, 'time'> : never

/** What the chat the session talks in does for it */
export interface ChatBinding {
  /** A message to the chat now (reply, progress) */
  send(text: string): Promise<void>
  /** Asks the owner; resolves with their answer, or a denial on timeout or abort */
  approve(request: ApprovalRequest, session: AgentSession): Promise<ApprovalAnswer>
}

export interface TurnState {
  controller: AbortController
  step: number
  tokens: number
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
    }
  }
  if (event.type === 'tool') return { role: 'tool', toolCallId: event.toolCallId, content: event.content }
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

export interface SessionInit {
  id?: string
  createdAt?: number
  isGroup?: boolean
  events?: SessionEvent[]
  onEvent?: (event: SessionEvent, sessionId: string) => void
}

export class AgentSession implements HarnessSession {
  readonly id: string
  readonly createdAt: number
  readonly isGroup: boolean
  readonly events: SessionEvent[] = []
  readonly reads = new Map<string, number>()
  readonly todo: TodoItem[] = []
  /** Messages waiting for the next step */
  readonly queue: (string | ChatPart[])[] = []
  /** Tools the owner allowed for the rest of the session (/y!) */
  readonly allowed = new Set<string>()
  readonly usage = { input: 0, output: 0 }
  /** Usage of the last answer, and how many messages the history had then: the base of the next estimate */
  lastUsage?: { tokens: number; messages: number }
  turn?: TurnState
  closed = false
  private readonly onEvent?: (event: SessionEvent, sessionId: string) => void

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
    this.onEvent = init.onEvent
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

  send(text: string): Promise<void> {
    return this.binding.send(text)
  }

  async approve(request: ApprovalRequest): Promise<ApprovalAnswer> {
    if (this.allowed.has(request.tool.name) && request.tool.sessionApproval !== false) return { allowed: true }
    return this.binding.approve(request, this)
  }

  progress(text: string) {
    if (this.turn) this.turn.status = text
  }

  info(): AgentSessionInfo {
    return {
      id: this.id,
      chat: this.chat,
      model: this.model,
      createdAt: this.createdAt,
      running: !!this.turn,
      step: this.turn?.step ?? 0,
      queued: this.queue.length,
      todo: this.todo.map(item => ({ ...item })),
      usage: { ...this.usage },
    }
  }
}
