import { h } from '@luckylillia-dev/plugin-sdk'
import type { AgentSession } from '../agent/session.js'
import type { ApprovalAnswer, ApprovalRequest } from '../tools-service/guard.js'

const DEFAULT_TIMEOUT = 600_000

export type ApprovalAction = 'allow' | 'deny' | 'allow-session'

export interface PendingApproval {
  id: string
  chat: string
  sessionId: string
  tool: string
  text: string
  sessionApproval: boolean
  createdAt: number
}

export type PendingApprovalSummary = Pick<PendingApproval, 'id' | 'chat' | 'tool'>

interface Entry {
  id: string
  chat: string
  session: AgentSession
  request: ApprovalRequest
  createdAt: number
  notify?: (text: string) => Promise<void>
  settle: (decision: 'allowed' | 'denied' | 'timeout' | 'cancelled', answer: ApprovalAnswer, by?: string) => void
}

/**
 * Pending tool approvals by short numeric ID (design §10).
 * Each request waits for an owner's chat reply (e.g. 同意/拒绝/y/n), a WebUI decision, a timeout or the turn's abort signal.
 */
export class ApprovalGate {
  private seq = 0
  private readonly pending = new Map<string, Entry>()

  constructor(private readonly timeout: () => number = () => DEFAULT_TIMEOUT) {}

  pendingOf(chat?: string): PendingApprovalSummary[] {
    const list: PendingApprovalSummary[] = []
    for (const entry of this.pending.values()) {
      if (chat !== undefined && entry.chat !== chat) continue
      list.push({ id: entry.id, chat: entry.chat, tool: entry.request.tool.name })
    }
    return list
  }

  /** Full details of pending approvals for WebUI and status views */
  list(chat?: string): PendingApproval[] {
    const result: PendingApproval[] = []
    for (const entry of this.pending.values()) {
      if (chat !== undefined && entry.chat !== chat) continue
      result.push({
        id: entry.id,
        chat: entry.chat,
        sessionId: entry.session.id,
        tool: entry.request.tool.name,
        text: entry.request.text,
        sessionApproval: entry.request.tool.sessionApproval !== false,
        createdAt: entry.createdAt,
      })
    }
    return result
  }

  ask(
    chat: string,
    session: AgentSession,
    request: ApprovalRequest,
    send: (text: string) => Promise<void>,
    timeoutMs?: number,
    sendRich?: (rich: h.Fragment, fallbackText: string) => Promise<void>,
  ): Promise<ApprovalAnswer> {
    const id = String(++this.seq)
    if (request.signal.aborted) {
      session.log({ type: 'approval', id, tool: request.tool.name, decision: 'cancelled' })
      return Promise.resolve({ allowed: false, reason: '已取消' })
    }

    const ms = timeoutMs ?? this.timeout()
    const sessionAllowed = request.tool.sessionApproval !== false
    const hint = sessionAllowed
      ? `回复 \`同意 ${id}\` 或 \`拒绝 ${id}\`（也可回复 \`本会话放行 ${id}\`，单条待确认时可省略编号）`
      : `回复 \`同意 ${id}\` 或 \`拒绝 ${id}\`（这个操作每次都要确认）`
    const body = `**需要确认 #${id}（\`${request.tool.name}\`）**\n\n${request.text}${sessionAllowed ? '' : '\n\n这个操作每次都要确认'}`
    const fallbackMessage = `**需要确认 #${id}（\`${request.tool.name}\`）**\n\n${request.text}\n\n${hint}`
    const buttons = [
      h('button', { type: 'input', text: `同意 ${id}`, style: 1 }, '同意'),
      h('button', { type: 'input', text: `拒绝 ${id}`, style: 0 }, '拒绝'),
      ...sessionAllowed ? [h('button', { type: 'input', text: `本会话放行 ${id}`, style: 0 }, '本会话放行')] : [],
    ]
    const rich: h.Fragment = [h('markdown', {}, h.text(body)), h('button-group', {}, buttons)]

    return new Promise<ApprovalAnswer>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const settle: Entry['settle'] = (decision, answer, by) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        request.signal.removeEventListener('abort', onAbort)
        this.pending.delete(id)
        session.log({
          type: 'approval',
          id,
          tool: request.tool.name,
          decision,
          ...by ? { by } : {},
        })
        resolve(answer)
      }

      const onAbort = () => settle('cancelled', { allowed: false, reason: '已取消' })
      const createdAt = Date.now()

      this.pending.set(id, { id, chat, session, request, createdAt, notify: send, settle })
      request.signal.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        settle('timeout', { allowed: false, reason: `等待主人确认超时（${Math.round(ms / 1000)} 秒）` })
      }, ms)

      void (sendRich ? sendRich(rich, fallbackMessage) : send(fallbackMessage)).catch(() => {})
    })
  }

  decideById(id: string, action: ApprovalAction, by = 'webui'): { ok: boolean; message: string } {
    const key = id.trim().replace(/^#/, '')
    const entry = key ? this.pending.get(key) : undefined
    if (!entry) return { ok: false, message: `没有编号为 ${key || id} 的待确认请求` }

    const tool = entry.request.tool
    if (action === 'allow-session') {
      if (tool.sessionApproval === false) {
        return { ok: false, message: `${tool.name} 不能在本会话内批量放行，每次都要单独确认` }
      }
      entry.session.allowed.add(tool.name)
      entry.settle('allowed', { allowed: true }, by)
      void entry.notify?.(`已在 WebUI 同意 #${entry.id}（${tool.name}）`).catch(() => {})
      return { ok: true, message: `已同意 #${entry.id}（${tool.name}），本会话内这个工具不再询问` }
    }
    if (action === 'allow') {
      entry.settle('allowed', { allowed: true }, by)
      void entry.notify?.(`已在 WebUI 同意 #${entry.id}（${tool.name}）`).catch(() => {})
      return { ok: true, message: `已同意 #${entry.id}（${tool.name}）` }
    }
    entry.settle('denied', { allowed: false, reason: '主人拒绝了这次操作' }, by)
    void entry.notify?.(`已在 WebUI 拒绝 #${entry.id}（${tool.name}）`).catch(() => {})
    return { ok: true, message: `已拒绝 #${entry.id}（${tool.name}）` }
  }

  decide(chat: string, id: string | undefined, action: ApprovalAction, by?: string): string {
    const key = id?.trim().replace(/^#/, '')
    let entry: Entry | undefined

    if (!key) {
      const mine = [...this.pending.values()].filter(item => item.chat === chat)
      if (!mine.length) return '当前没有待确认的请求'
      if (mine.length > 1) {
        const list = mine.map(item => `#${item.id} ${item.request.tool.name}`).join('、')
        return `当前有 ${mine.length} 个待确认请求（${list}），请带上编号，例如 同意 ${mine[0].id}`
      }
      entry = mine[0]
    } else {
      entry = this.pending.get(key)
      if (!entry) return `没有编号为 ${key} 的待确认请求`
      if (entry.chat !== chat) return `编号 ${key} 不是当前对话的请求`
    }

    const tool = entry.request.tool
    if (action === 'allow-session') {
      if (tool.sessionApproval === false) {
        return `${tool.name} 不能在本会话内批量放行，每次都要单独确认；同意这一次请回复 同意 ${entry.id}`
      }
      entry.session.allowed.add(tool.name)
      entry.settle('allowed', { allowed: true }, by)
      return `已同意 #${entry.id}（${tool.name}），本会话内这个工具不再询问`
    }
    if (action === 'allow') {
      entry.settle('allowed', { allowed: true }, by)
      return `已同意 #${entry.id}（${tool.name}）`
    }
    entry.settle('denied', { allowed: false, reason: '主人拒绝了这次操作' }, by)
    return `已拒绝 #${entry.id}（${tool.name}）`
  }

  dispose() {
    for (const entry of [...this.pending.values()]) {
      entry.settle('cancelled', { allowed: false, reason: '插件已停用，操作已取消' })
    }
  }
}
