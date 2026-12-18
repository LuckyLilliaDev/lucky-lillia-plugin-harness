import type { ChatPart } from '../ai.js'
import type { DailyBudget } from '../agent/budget.js'
import type { AgentSession, SessionManager } from '../agent/index.js'
import type { SessionEvent } from '../agent/session.js'
import {
  extractUserSnippet,
  summarizeStoredSession,
  type SessionStore,
  type StoredSession,
  type StoredSessionSummary,
} from '../agent/store.js'
import type { ApprovalAction, ApprovalGate } from '../chat/approval.js'
import type { Owners } from '../chat/owners.js'
import type { ToolExecutor } from '../tools-service/index.js'
import type { TodoItem } from '../types.js'

const MAX_INLINE_IMAGE_BYTES = 500 * 1024
const VALID_ACTIONS = new Set<ApprovalAction>(['allow', 'deny', 'allow-session'])

export interface HarnessApiDeps {
  tools: Pick<ToolExecutor, 'list'>
  manager: SessionManager
  approvals: ApprovalGate
  owners: Owners
  daily: DailyBudget
  dailyBudget: () => number
  store?: SessionStore
  prompt?: () => { template: string; defaultTemplate: string; migratedFromPersona: boolean }
}

export interface WebuiSessionSummary {
  id: string
  chat: string
  model: string
  isGroup: boolean
  createdAt: number
  updatedAt: number
  eventCount: number
  usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }
  lastUser?: string
  active: boolean
  running: boolean
  step: number
  status?: string
  queued: number
  todo: TodoItem[]
}

function summarizeLiveSession(session: AgentSession): WebuiSessionSummary {
  let updatedAt = session.createdAt
  let lastUser: string | undefined
  for (const event of session.events) {
    if (typeof event.time === 'number' && event.time > updatedAt) updatedAt = event.time
    if (event.type === 'user') {
      const snippet = extractUserSnippet(event.content)
      if (snippet) lastUser = snippet
    }
  }
  return {
    id: session.id,
    chat: session.chat,
    model: session.model,
    isGroup: session.isGroup,
    createdAt: session.createdAt,
    updatedAt,
    eventCount: session.events.length,
    usage: { ...session.usage },
    ...lastUser ? { lastUser } : {},
    active: true,
    running: !!session.turn,
    step: session.turn?.step ?? 0,
    ...session.turn?.status ? { status: session.turn.status } : {},
    queued: session.queue.length,
    todo: session.todo.map(item => ({ ...item })),
  }
}

function summarizeDiskSummary(summary: StoredSessionSummary): WebuiSessionSummary {
  return {
    ...summary,
    active: false,
    running: false,
    step: 0,
    queued: 0,
    todo: [],
  }
}

function summarizeDiskSession(stored: StoredSession): WebuiSessionSummary {
  const base = summarizeStoredSession(stored)
  let todo: TodoItem[] = []
  for (const event of stored.events) {
    if (event.type === 'todo') {
      todo = event.items.map(item => ({ ...item }))
    }
  }
  return {
    ...base,
    active: false,
    running: false,
    step: 0,
    queued: 0,
    todo,
  }
}

function sanitizeContent(content: string | ChatPart[]): string | ChatPart[] {
  if (typeof content === 'string' || !Array.isArray(content)) return content
  let changed = false
  const next: ChatPart[] = content.map((part) => {
    if (part.type === 'image') {
      if ('url' in part && typeof part.url === 'string') {
        if (part.url.length > MAX_INLINE_IMAGE_BYTES) {
          changed = true
          return { type: 'text', text: `[图片已省略，约 ${Math.round(part.url.length / 1024)} KB]` }
        }
        return part
      }
      changed = true
      return { type: 'text', text: '[图片]' }
    }
    return part
  })
  return changed ? next : content
}

function sanitizeEvents(events: readonly SessionEvent[]): SessionEvent[] {
  return events.map((event) => {
    if (event.type === 'user' || event.type === 'tool') {
      const content = sanitizeContent(event.content)
      return content === event.content ? event : { ...event, content }
    }
    if (event.type === 'assistant') {
      const hasToolSig = event.toolCalls?.some(call => 'thoughtSignature' in call && call.thoughtSignature !== undefined)
      if (!event.thoughtSignature && !hasToolSig) return event
      const { thoughtSignature: _sig, ...rest } = event
      return hasToolSig
        ? { ...rest, toolCalls: event.toolCalls!.map(({ thoughtSignature: _callSig, ...call }) => call) }
        : rest
    }
    return event
  })
}

function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

function parsePositiveInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function paginate<T>(items: readonly T[], url: URL): {
  slice: T[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  offset: number
} {
  const total = items.length
  const pageParam = url.searchParams.get('page')
  const sizeParam = url.searchParams.get('pageSize')
  if (!pageParam && !sizeParam) {
    return { slice: [...items], total, page: 1, pageSize: total, totalPages: 1, offset: 0 }
  }
  const pageSize = parsePositiveInt(sizeParam, 50, 1, 200)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = pageParam === 'last'
    ? totalPages
    : parsePositiveInt(pageParam, 1, 1, totalPages)
  const offset = (page - 1) * pageSize
  return {
    slice: items.slice(offset, offset + pageSize),
    total,
    page,
    pageSize,
    totalPages,
    offset,
  }
}

export function createHarnessApiHandler(deps: HarnessApiDeps): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const pathname = url.pathname
    const method = request.method.toUpperCase()

    if (pathname === '/api/harness/tools' && method === 'GET') {
      const list = deps.tools.list().map(def => ({
        name: def.name,
        description: def.description,
        readonly: !!def.readonly,
        defaultPolicy: def.policy ?? (def.readonly ? 'allow' : 'ask'),
        sessionApproval: def.sessionApproval !== false,
      }))
      return Response.json({ success: true, data: { tools: list } })
    }

    if (pathname === '/api/harness/prompt' && method === 'GET') {
      const info = deps.prompt?.()
      return Response.json({
        success: true,
        data: info ?? { template: '', defaultTemplate: '', migratedFromPersona: false },
      })
    }

    if (pathname === '/api/harness/status' && method === 'GET') {
      const [ownersList, dailySpent] = await Promise.all([
        deps.owners.list(),
        deps.daily.spent(),
      ])
      const live = deps.manager.all()
      return Response.json({
        success: true,
        data: {
          ownersCount: ownersList.length,
          activeSessions: live.length,
          runningSessions: live.filter(session => !!session.turn).length,
          pendingApprovals: deps.approvals.list().length,
          dailySpent,
          dailyBudget: deps.dailyBudget(),
        },
      })
    }

    if (pathname === '/api/harness/sessions' && method === 'GET') {
      const merged = new Map<string, WebuiSessionSummary>()
      for (const summary of deps.store?.listAll() ?? []) {
        merged.set(summary.id, summarizeDiskSummary(summary))
      }
      for (const session of deps.manager.all()) {
        merged.set(session.id, summarizeLiveSession(session))
      }
      const all = [...merged.values()].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt))
      const paged = paginate(all, url)
      return Response.json({
        success: true,
        data: {
          sessions: paged.slice,
          total: paged.total,
          page: paged.page,
          pageSize: paged.pageSize,
          totalPages: paged.totalPages,
        },
      })
    }

    const stopMatch = pathname.match(/^\/api\/harness\/sessions\/([^/]+)\/stop$/)
    if (stopMatch && method === 'POST') {
      const id = decodeSegment(stopMatch[1])
      if (!id) return Response.json({ success: false, message: '无效的会话编号' }, { status: 400 })
      const live = deps.manager.all().find(session => session.id === id)
      const stopped = live ? deps.manager.stop(live) : false
      return Response.json({ success: true, data: { stopped } })
    }

    const sessionMatch = pathname.match(/^\/api\/harness\/sessions\/([^/]+)$/)
    if (sessionMatch && method === 'GET') {
      const id = decodeSegment(sessionMatch[1])
      if (!id) return Response.json({ success: false, message: '无效的会话编号' }, { status: 400 })
      const live = deps.manager.all().find(session => session.id === id)
      const stored = live ? undefined : deps.store?.loadById(id)
      if (!live && !stored) {
        return Response.json({ success: false, message: '会话不存在' }, { status: 404 })
      }
      const rawEvents = live ? live.events : stored!.events
      const paged = paginate(rawEvents, url)
      return Response.json({
        success: true,
        data: {
          session: live ? summarizeLiveSession(live) : summarizeDiskSession(stored!),
          events: sanitizeEvents(paged.slice),
          totalEvents: paged.total,
          page: paged.page,
          pageSize: paged.pageSize,
          totalPages: paged.totalPages,
          offset: paged.offset,
          pendingApprovals: deps.approvals.list().filter(item => item.sessionId === id),
        },
      })
    }

    if (sessionMatch && method === 'DELETE') {
      const id = decodeSegment(sessionMatch[1])
      if (!id) return Response.json({ success: false, message: '无效的会话编号' }, { status: 400 })
      let deleted = false
      const live = deps.manager.all().find(session => session.id === id)
      if (live) {
        deps.manager.close(live)
        deleted = true
      }
      if (deps.store) {
        await deps.store.flush()
        if (deps.store.delete(id)) deleted = true
      }
      return Response.json({ success: true, data: { deleted } })
    }

    if (pathname === '/api/harness/approvals' && method === 'GET') {
      return Response.json({
        success: true,
        data: { approvals: deps.approvals.list() },
      })
    }

    const approvalMatch = pathname.match(/^\/api\/harness\/approvals\/([^/]+)$/)
    if (approvalMatch && method === 'POST') {
      const id = decodeSegment(approvalMatch[1])
      if (!id) return Response.json({ success: false, message: '无效的审批编号' }, { status: 400 })
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return Response.json({ success: false, message: '请求体不是合法的 JSON' }, { status: 400 })
      }
      const action = body && typeof body === 'object' ? (body as { action?: unknown }).action : undefined
      if (typeof action !== 'string' || !VALID_ACTIONS.has(action as ApprovalAction)) {
        return Response.json({ success: false, message: '无效的审批操作' }, { status: 400 })
      }
      const result = deps.approvals.decideById(id, action as ApprovalAction, 'webui')
      return Response.json(
        { success: result.ok, message: result.message, data: result },
        { status: result.ok ? 200 : 400 },
      )
    }

    return Response.json({ success: false, message: 'not found' }, { status: 404 })
  }
}
