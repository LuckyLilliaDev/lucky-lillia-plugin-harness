import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { appendFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ChatPart } from '../ai.js'
import type { SessionEvent } from './session.js'

export interface SessionStoreOptions {
  /** Maximum number of session JSONL files kept on disk (default 10; 0 disables disk persistence) */
  maxSessions?: () => number
}

const DEFAULT_MAX_SESSIONS = 10
/** Inline base64 images larger than this are omitted on disk so JSONL files stay tiny */
const MAX_PERSISTED_IMAGE_CHARS = 4096

export interface StoredSession {
  id: string
  chat: string
  model: string
  isGroup?: boolean
  createdAt: number
  events: SessionEvent[]
}

export interface StoredSessionSummary {
  id: string
  chat: string
  model: string
  isGroup: boolean
  createdAt: number
  updatedAt: number
  eventCount: number
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  lastUser?: string
}

const INTERRUPTED_TOOL = '已取消：服务重启，这个调用没有执行完'

function isSafeSessionId(id: string): boolean {
  const trimmed = id.trim()
  return trimmed.length > 0 && trimmed === id && id !== '.' && !id.includes('/') && !id.includes('\\') && !id.includes('..') && !id.includes('\0')
}

export function extractUserSnippet(content: unknown): string | undefined {
  let text: string
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const item = part as { type?: unknown; text?: unknown }
      if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text)
      else if (item.type === 'image') parts.push('[图片]')
    }
    text = parts.join(' ')
  } else {
    return undefined
  }
  const normalized = text.trim().replace(/\s+/g, ' ')
  if (!normalized) return undefined
  return normalized.length > 120 ? `${normalized.slice(0, 120)}…` : normalized
}

export function summarizeStoredSession(stored: StoredSession): StoredSessionSummary {
  let updatedAt = stored.createdAt
  const usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number } = { input: 0, output: 0 }
  let lastUser: string | undefined

  for (const event of stored.events) {
    if (typeof event.time === 'number' && event.time > updatedAt) updatedAt = event.time
    if (event.type === 'assistant' && event.usage) {
      usage.input += event.usage.input
      usage.output += event.usage.output
      if (event.usage.cacheRead) usage.cacheRead = (usage.cacheRead ?? 0) + event.usage.cacheRead
      if (event.usage.cacheWrite) usage.cacheWrite = (usage.cacheWrite ?? 0) + event.usage.cacheWrite
    } else if (event.type === 'user') {
      const snippet = extractUserSnippet(event.content)
      if (snippet) lastUser = snippet
    }
  }

  return {
    id: stored.id,
    chat: stored.chat,
    model: stored.model,
    isGroup: !!stored.isGroup,
    createdAt: stored.createdAt,
    updatedAt,
    eventCount: stored.events.length,
    usage,
    ...lastUser ? { lastUser } : {},
  }
}

/** Parses a JSONL session file, silently skipping blank lines and any truncated trailing line */
export function parseJsonl(text: string): SessionEvent[] {
  const events: SessionEvent[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        events.push(parsed as SessionEvent)
      }
    } catch {
      // Ignore a half-written line from an abrupt shutdown
    }
  }
  return events
}

/**
 * Computes repair events for a session recovered after a restart (design §13.1):
 * - fills missing tool results for any unfinished assistant toolCalls
 * - closes an unfinished turn with `turn/end` (`reason: 'interrupted'`)
 */
export function repairEvents(events: readonly SessionEvent[], now = Date.now()): SessionEvent[] {
  const repairs: SessionEvent[] = []
  let lastTurnEnd = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'turn/end') {
      lastTurnEnd = i
      break
    }
  }
  const tail = events.slice(lastTurnEnd + 1)
  const answered = new Set<string>()
  for (const event of tail) {
    if (event.type === 'tool') answered.add(event.toolCallId)
  }
  for (const event of tail) {
    if (event.type !== 'assistant' || !event.toolCalls?.length) continue
    for (const call of event.toolCalls) {
      if (answered.has(call.id)) continue
      answered.add(call.id)
      repairs.push({
        type: 'tool',
        toolCallId: call.id,
        name: call.name,
        content: INTERRUPTED_TOOL,
        isError: true,
        time: now,
      })
    }
  }
  const hasOpenTurn = tail.some(event =>
    event.type === 'user' || event.type === 'assistant' || event.type === 'tool' || event.type === 'approval',
  )
  if (hasOpenTurn) {
    repairs.push({ type: 'turn/end', reason: 'interrupted', time: now })
  }
  return repairs
}

/** Strips large inline base64 images before writing to disk so JSONL logs never bloat */
export function stripMediaForDisk(event: SessionEvent): SessionEvent {
  if ((event.type !== 'user' && event.type !== 'tool') || typeof event.content === 'string' || !Array.isArray(event.content)) {
    return event
  }
  let changed = false
  const next: ChatPart[] = event.content.map((part) => {
    if (part.type === 'image') {
      if ('url' in part && typeof part.url === 'string' && part.url.startsWith('data:') && part.url.length > MAX_PERSISTED_IMAGE_CHARS) {
        changed = true
        return { type: 'text', text: '[图片已省略，未持久化]' }
      }
      if ('data' in part) {
        changed = true
        return { type: 'text', text: '[图片已省略，未持久化]' }
      }
    }
    return part
  })
  return changed ? { ...event, content: next } : event
}

/**
 * Physically trims events before the latest `compaction.upTo`, keeping `session/start`,
 * the latest `todo` (if any was dropped), the compaction summary with an adjusted `upTo`,
 * and all remaining tail events.
 */
export function trimCompactedEvents(events: readonly SessionEvent[]): SessionEvent[] {
  let compIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'compaction') {
      compIdx = i
      break
    }
  }
  if (compIdx < 0) return [...events]
  const compaction = events[compIdx] as Extract<SessionEvent, { type: 'compaction' }>
  const start = events.find(event => event.type === 'session/start')
  const upTo = Math.min(Math.max(0, compaction.upTo), events.length)

  // Preserve the latest todo from the dropped prefix if no newer todo exists in the tail
  const tailRaw = events.slice(upTo).filter(event => event.type !== 'compaction')
  let droppedTodo: Extract<SessionEvent, { type: 'todo' }> | undefined
  if (!tailRaw.some(event => event.type === 'todo')) {
    for (let i = upTo - 1; i >= 0; i--) {
      if (events[i].type === 'todo') {
        droppedTodo = events[i] as Extract<SessionEvent, { type: 'todo' }>
        break
      }
    }
  }

  const out: SessionEvent[] = []
  if (start) out.push(start)
  if (droppedTodo) out.push(droppedTodo)
  const nextUpTo = out.length + 1
  out.push({ ...compaction, upTo: nextUpTo })
  out.push(...tailRaw)
  return out
}

/**
 * Append-only JSONL persistence for harness sessions (`<storage>/sessions/<id>.jsonl`, design §13.1).
 * Automatically omits large base64 images on disk, trims files upon compaction, and prunes old sessions
 * beyond `maxSessions` (0 disables disk persistence completely).
 */
export class SessionStore {
  private readonly queues = new Map<string, Promise<void>>()
  /** chat -> { id, createdAt } for the latest session seen on disk or created in this run */
  private readonly latestByChat = new Map<string, { id: string; createdAt: number }>()
  /** filename -> cached summary keyed by mtimeMs + size to avoid re-reading unchanged files on every poll */
  private readonly summaryCache = new Map<string, { mtimeMs: number; size: number; summary: StoredSessionSummary | null }>()
  private indexed = false
  private readonly maxSessions: () => number

  constructor(readonly dir: string, options: SessionStoreOptions = {}) {
    this.maxSessions = options.maxSessions ?? (() => DEFAULT_MAX_SESSIONS)
    mkdirSync(dir, { recursive: true })
  }

  fileOf(id: string): string {
    return path.join(this.dir, `${id}.jsonl`)
  }

  private limit(): number {
    return Math.max(0, Math.floor(this.maxSessions()))
  }

  append(id: string, event: SessionEvent): void {
    const cap = this.limit()
    if (cap === 0) return
    if (event.type === 'session/start') {
      this.remember(event.chat, event.id, event.time)
    }
    const clean = stripMediaForDisk(event)
    const line = `${JSON.stringify(clean)}\n`
    const file = this.fileOf(id)
    const prev = this.queues.get(id) ?? Promise.resolve()
    const next = prev.then(async () => {
      await appendFile(file, line, 'utf8')
      if (event.type === 'compaction') {
        await this.trimFile(id)
      }
      if (event.type === 'session/start') {
        this.prune(id)
      }
    }).catch(() => {})
    this.queues.set(id, next)
    void next.finally(() => {
      if (this.queues.get(id) === next) this.queues.delete(id)
    })
  }

  private async trimFile(id: string): Promise<void> {
    const file = this.fileOf(id)
    if (!existsSync(file)) return
    const events = parseJsonl(readFileSync(file, 'utf8'))
    const trimmed = trimCompactedEvents(events)
    if (trimmed.length >= events.length) return
    const tmp = `${file}.tmp`
    const payload = `${trimmed.map(item => JSON.stringify(item)).join('\n')}\n`
    await writeFile(tmp, payload, 'utf8')
    await rename(tmp, file)
    this.summaryCache.delete(`${id}.jsonl`)
  }

  /** Removes oldest JSONL session files beyond `maxSessions`, always keeping `keepId` if given */
  prune(keepId?: string): number {
    const cap = this.limit()
    if (cap === 0 || !existsSync(this.dir)) return 0
    const all = this.listAll()
    if (all.length <= cap) return 0
    let removed = 0
    const kept = new Set<string>()
    if (keepId) kept.add(keepId)
    for (const item of all) {
      if (kept.size < cap) {
        kept.add(item.id)
        continue
      }
      if (kept.has(item.id)) continue
      if (this.delete(item.id)) removed++
    }
    return removed
  }

  async flush(): Promise<void> {
    while (this.queues.size) {
      await Promise.allSettled([...this.queues.values()])
    }
  }

  loadLatest(chat: string): StoredSession | undefined {
    if (this.limit() === 0) return undefined
    this.ensureIndex()
    const entry = this.latestByChat.get(chat)
    if (!entry) return undefined
    const stored = this.loadById(entry.id)
    if (!stored || stored.chat !== chat) return undefined
    return stored
  }

  loadById(id: string): StoredSession | undefined {
    if (!isSafeSessionId(id)) return undefined
    const file = this.fileOf(id)
    if (!existsSync(file)) return undefined
    return this.readStoredFile(file)
  }

  listAll(): StoredSessionSummary[] {
    if (!existsSync(this.dir)) return []
    let entries: string[]
    try {
      entries = readdirSync(this.dir)
    } catch {
      return []
    }
    const seenFiles = new Set<string>()
    const summaries: StoredSessionSummary[] = []
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue
      seenFiles.add(name)
      const file = path.join(this.dir, name)
      let st: { mtimeMs: number; size: number }
      try {
        st = statSync(file)
      } catch {
        this.summaryCache.delete(name)
        continue
      }
      const cached = this.summaryCache.get(name)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        if (cached.summary) summaries.push(cached.summary)
        continue
      }
      const stored = this.readStoredFile(file)
      const summary = stored ? summarizeStoredSession(stored) : null
      this.summaryCache.set(name, { mtimeMs: st.mtimeMs, size: st.size, summary })
      if (summary) summaries.push(summary)
    }
    for (const cachedName of this.summaryCache.keys()) {
      if (!seenFiles.has(cachedName)) this.summaryCache.delete(cachedName)
    }
    summaries.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt))
    return summaries
  }

  delete(id: string): boolean {
    if (!isSafeSessionId(id)) return false
    const file = this.fileOf(id)
    if (!existsSync(file)) return false
    try {
      unlinkSync(file)
    } catch {
      return false
    }
    this.summaryCache.delete(`${id}.jsonl`)
    this.latestByChat.clear()
    this.indexed = false
    return true
  }

  private readStoredFile(file: string): StoredSession | undefined {
    let events: SessionEvent[]
    try {
      events = parseJsonl(readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
    const start = events.find((event): event is Extract<SessionEvent, { type: 'session/start' }> => event.type === 'session/start')
    if (!start || typeof start.id !== 'string' || typeof start.chat !== 'string') return undefined
    return {
      id: start.id,
      chat: start.chat,
      model: start.model,
      ...start.isGroup ? { isGroup: true } : {},
      createdAt: start.time,
      events,
    }
  }

  private remember(chat: string, id: string, createdAt: number) {
    const existing = this.latestByChat.get(chat)
    if (!existing || createdAt >= existing.createdAt) {
      this.latestByChat.set(chat, { id, createdAt })
    }
  }

  private ensureIndex() {
    if (this.indexed) return
    this.indexed = true
    if (!existsSync(this.dir)) return
    let entries: string[]
    try {
      entries = readdirSync(this.dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue
      try {
        const text = readFileSync(path.join(this.dir, name), 'utf8')
        const firstLine = text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n')).trim()
        if (!firstLine) continue
        const parsed = JSON.parse(firstLine)
        if (parsed?.type === 'session/start' && typeof parsed.chat === 'string' && typeof parsed.id === 'string') {
          this.remember(parsed.chat, parsed.id, Number(parsed.time) || 0)
        }
      } catch {
        // Ignore unreadable or malformed files
      }
    }
  }
}
