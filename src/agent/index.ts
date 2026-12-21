import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import type { ChatPart } from '../ai.js'
import type { Agent, AgentSessionInfo } from '../types.js'
import { redactErrorUrls, runTurn, type LoopDeps, type TurnOutcome } from './loop.js'
import { AgentSession, type ChatBinding, type ReplyRef } from './session.js'
import { repairEvents, type SessionStore } from './store.js'

export { AgentSession, type ChatBinding } from './session.js'
export type { TurnOutcome } from './loop.js'
export { SessionStore } from './store.js'

export interface ManagerDeps extends LoopDeps {
  workspace: string
  model: () => string
  maxConcurrent: () => number
  store?: SessionStore
}

/** Sessions by chat, one turn at a time each, a few turns at a time in all (design §7) */
export class SessionManager {
  private readonly sessions = new Map<string, AgentSession>()
  private running = 0
  private readonly waiting: (() => void)[] = []
  private readonly turns = new Set<Promise<unknown>>()

  constructor(readonly deps: ManagerDeps) {}

  of(chat: string): AgentSession | undefined {
    return this.sessions.get(chat)
  }

  all(): AgentSession[] {
    return [...this.sessions.values()]
  }

  /** The chat's session, restored from disk when available, or a new one when `fresh`; the old one is stopped */
  open(chat: string, binding: ChatBinding, fresh = false, options: { isGroup?: boolean } = {}): AgentSession {
    const current = this.sessions.get(chat)
    if (current && !fresh) return current
    if (current) this.close(current)
    const store = this.deps.store
    if (!fresh && store) {
      const saved = store.loadLatest(chat)
      if (saved) {
        const repairs = repairEvents(saved.events)
        for (const event of repairs) store.append(saved.id, event)
        const restored = new AgentSession(chat, this.deps.workspace, this.deps.model(), binding, {
          id: saved.id,
          createdAt: saved.createdAt,
          isGroup: options.isGroup ?? saved.isGroup,
          events: [...saved.events, ...repairs],
          onEvent: (event, id) => store.append(id, event),
        })
        this.sessions.set(chat, restored)
        return restored
      }
    }
    const session = new AgentSession(chat, this.deps.workspace, this.deps.model(), binding, {
      isGroup: options.isGroup,
      onEvent: store ? (event, id) => store.append(id, event) : undefined,
    })
    this.sessions.set(chat, session)
    return session
  }

  close(session: AgentSession) {
    session.closed = true
    this.stop(session)
    if (this.sessions.get(session.chat) === session) this.sessions.delete(session.chat)
  }

  stop(session: AgentSession): boolean {
    session.queue.length = 0
    if (!session.turn || session.turn.controller.signal.aborted) return false
    session.turn.controller.abort(new Error('stopped'))
    return true
  }

  /**
   * A message for the session: starts a turn, or joins the running one before its next request (`queued`).
   * `onWait` is told when the turn waits for another session's to end.
   */
  submit(
    session: AgentSession,
    content: string | ChatPart[],
    onWait?: () => void,
    options: { byOwner?: boolean; reply?: ReplyRef; userId?: string; userName?: string } = {},
  ): Promise<TurnOutcome> | 'queued' {
    const byOwner = options.byOwner ?? true
    if (session.turn) {
      // Never elevate privileges if a non-owner interjects into an active turn
      if (!byOwner) session.turn.byOwner = false
      const hasMeta = options.reply || options.userId !== undefined || options.userName !== undefined
      session.queue.push(hasMeta
        ? {
            content,
            ...options.reply ? { reply: options.reply } : {},
            ...options.userId !== undefined ? { userId: options.userId } : {},
            ...options.userName !== undefined ? { userName: options.userName } : {},
          }
        : content)
      return 'queued'
    }
    const controller = new AbortController()
    session.turn = {
      controller,
      step: 0,
      tokens: 0,
      byOwner,
      ...options.userId !== undefined ? { userId: options.userId } : {},
      ...options.userName !== undefined ? { userName: options.userName } : {},
      ...options.reply ? { reply: options.reply } : {},
    }
    session.log({ type: 'user', content })
    const task = (async () => {
      try {
        if (!await this.acquire(controller.signal, onWait)) {
          session.log({ type: 'turn/end', reason: 'stopped' })
          return { reason: 'stopped', text: '已停止', steps: 0, tokens: 0 } satisfies TurnOutcome
        }
        try {
          return await runTurn(session, this.deps)
        } finally {
          this.release()
        }
      } catch (error) {
        session.log({ type: 'turn/end', reason: 'error' })
        return { reason: 'error', text: `出错了：${redactErrorUrls(error instanceof Error ? error.message : String(error))}`, steps: session.turn?.step ?? 0, tokens: session.turn?.tokens ?? 0 } satisfies TurnOutcome
      } finally {
        session.turn = undefined
      }
    })()
    this.turns.add(task)
    task.finally(() => this.turns.delete(task))
    return task
  }

  /** Resolves once no turn runs; for tests and disposal */
  async idle() {
    while (this.turns.size) await Promise.allSettled([...this.turns])
  }

  dispose() {
    for (const session of this.all()) this.close(session)
  }

  private async acquire(signal: AbortSignal, onWait?: () => void): Promise<boolean> {
    if (this.running < Math.max(1, this.deps.maxConcurrent())) {
      this.running++
      return true
    }
    onWait?.()
    return new Promise((resolve) => {
      const wake = () => {
        signal.removeEventListener('abort', cancel)
        this.running++
        resolve(true)
      }
      const cancel = () => {
        const index = this.waiting.indexOf(wake)
        if (index >= 0) this.waiting.splice(index, 1)
        resolve(false)
      }
      this.waiting.push(wake)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  private release() {
    this.running--
    while (this.waiting.length && this.running < Math.max(1, this.deps.maxConcurrent())) this.waiting.shift()!()
  }
}

/** `ctx.agent`: the sessions, to look at. Calls through ctx run on a shadow, so the state lives in the manager */
export class AgentService extends Service implements Agent {
  constructor(ctx: Context, private readonly manager: SessionManager) {
    super(ctx, 'agent')
  }

  list(): AgentSessionInfo[] {
    return this.manager.all().map(session => session.info())
  }

  get(id: string): AgentSessionInfo | undefined {
    return this.manager.all().find(session => session.id === id)?.info()
  }
}
