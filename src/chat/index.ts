import { Context, h, type Http, type Session } from '@luckylillia-dev/plugin-sdk'
import type { ChatPart } from '../ai.js'
import type { DailyBudget } from '../agent/budget.js'
import type { ChatBinding, SessionManager } from '../agent/index.js'
import type { AgentSession } from '../agent/session.js'
import { VIRTUAL_SESSION } from '../tools/commands/index.js'
import { formatTodo } from '../tools/files/index.js'
import type { DeployPaths } from '../tools/framework/deploy.js'
import { rollbackCommand } from '../tools/framework/index.js'
import type { ApprovalGate } from './approval.js'
import { Outbox } from './outbox.js'
import { Owners } from './owners.js'

export interface ChatDeps {
  manager: SessionManager
  approvals: ApprovalGate
  daily: DailyBudget
  dailyBudget: () => number
  paths: DeployPaths
  model: () => string
  ownerOnly?: () => boolean
  allowGroups?: () => boolean
  /** Reply sent when a message queues during an active turn; empty string disables the notice */
  queueNotice?: () => string
  /** Optional manual compaction handler for /compact */
  compact?: (session: AgentSession) => Promise<{ compacted: boolean; summary?: string }>
  outboxInterval?: number
}

export function chatKey(session: Session): string {
  return `${session.platform}:${session.selfId}/${session.channelId ?? ''}`
}

function textOf(elements: h[]): string {
  let out = ''
  for (const element of elements) {
    if (element.type === 'text') out += String(element.attrs.content ?? '')
    else if (element.type === 'br') out += '\n'
    else if (element.type === 'p') {
      if (out && !out.endsWith('\n')) out += '\n'
      out += textOf(element.children)
      if (!out.endsWith('\n')) out += '\n'
    } else if (element.children.length) out += textOf(element.children)
  }
  return out
}

const MAX_USER_IMAGE_BYTES = 10 * 1024 * 1024
const IMAGE_FETCH_TIMEOUT = 15_000

export function plainText(markup: string): string {
  return textOf(h.parse(markup)).trim()
}

function imageUrlsOf(elements: h[]): string[] {
  const urls: string[] = []
  const visit = (list: h[]) => {
    for (const element of list) {
      if (element.type === 'img' || element.type === 'image') {
        const src = element.attrs.src ?? element.attrs.url
        if (typeof src === 'string' && src.trim()) urls.push(src.trim())
      } else if (element.children.length) {
        visit(element.children)
      }
    }
  }
  visit(elements)
  return urls
}

function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
}

/** Downloads QQ / external image URLs to data: URLs so remote AI providers do not hit expired or blocked links */
async function resolveImageUrl(ctx: Context, url: string, logger: ReturnType<Context['logger']>): Promise<string> {
  if (url.startsWith('data:')) return url
  if (!/^https?:\/\//i.test(url)) return url
  try {
    const http = ctx.get('http') as Http | undefined
    const init: RequestInit = { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT) }
    const response = http ? await http.fetch(url, init) : await fetch(url, init)
    if (!response.ok) {
      logger.warn(`failed to download user image (${response.status}): ${url}`)
      return url
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (!bytes.length || bytes.length > MAX_USER_IMAGE_BYTES) {
      logger.warn(`user image skipped for data-url conversion (${bytes.length} bytes): ${url}`)
      return url
    }
    const headerMime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    const mime = sniffImageMime(bytes) || (headerMime?.startsWith('image/') ? headerMime : 'image/png')
    return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
  } catch (error) {
    logger.warn(`failed to download user image: ${error instanceof Error ? error.message : String(error)}`)
    return url
  }
}

export async function extractUserContent(
  ctx: Context,
  markup: string,
  logger: ReturnType<Context['logger']>,
): Promise<string | ChatPart[] | undefined> {
  const elements = h.parse(markup)
  const text = textOf(elements).trim()
  const urls = imageUrlsOf(elements)
  if (!text && !urls.length) return undefined
  if (!urls.length) return text
  const parts: ChatPart[] = []
  if (text) parts.push({ type: 'text', text })
  const resolved = await Promise.all(urls.map(url => resolveImageUrl(ctx, url, logger)))
  for (const url of resolved) parts.push({ type: 'image', url })
  return parts
}

function hasAtSelf(elements: h[], selfId: string): boolean {
  for (const element of elements) {
    if (element.type === 'at' && String(element.attrs.id ?? '') === selfId) return true
    if (element.children.length && hasAtSelf(element.children, selfId)) return true
  }
  return false
}

function prefixSender(content: string | ChatPart[], session: Session): string | ChatPart[] {
  const user = session.event?.member?.nick || session.event?.user?.nick || session.event?.user?.name || session.userId
  if (!user) return content
  const tag = session.userId && user !== session.userId ? `[${user}(${session.userId})] ` : `[${user}] `
  if (typeof content === 'string') return `${tag}${content}`
  const parts = [...content]
  if (parts[0]?.type === 'text') parts[0] = { type: 'text', text: `${tag}${parts[0].text}` }
  else parts.unshift({ type: 'text', text: tag.trimEnd() })
  return parts
}

export function registerChat(ctx: Context, deps: ChatDeps) {
  const owners = new Owners(ctx)
  const outboxes = new Map<string, Outbox>()

  const logger = ctx.logger('harness')
  const outboxOf = (chat: string, session: Session): Outbox => {
    const target = { bot: session.bot, channelId: session.channelId!, referrer: session.event?.referrer }
    const existing = outboxes.get(chat)
    if (existing) {
      existing.retarget(target)
      return existing
    }
    const created = new Outbox(target, deps.outboxInterval, (error) => {
      logger.warn(`failed to send message to ${chat}: ${error instanceof Error ? error.message : String(error)}`)
    })
    outboxes.set(chat, created)
    return created
  }

  const bindingOf = (chat: string, outbox: Outbox): ChatBinding => ({
    send: text => outbox.send(text),
    approve: (request, agentSession) => deps.approvals.ask(
      chat,
      agentSession,
      request,
      text => outbox.send(text),
      undefined,
      (rich, fallback) => outbox.sendRich(rich, fallback),
    ),
  })

  // Commands run before the message listener below
  ctx.command('new', '开一个新会话', { authority: 'owner' }).action(({ session }) => {
    if (!session.channelId) return
    const chat = chatKey(session)
    const outbox = outboxOf(chat, session)
    const had = !!deps.manager.of(chat)
    deps.manager.open(chat, bindingOf(chat, outbox), true, { isGroup: !session.isDirect })
    return had ? '已开启新会话，之前的上下文已清空' : '已开启新会话'
  })

  ctx.command('stop', '停止当前 AI 任务', { authority: 'owner' }).action(({ session }) => {
    if (!session.channelId) return
    const current = deps.manager.of(chatKey(session))
    if (!current || !deps.manager.stop(current)) return '当前没有正在运行的任务'
    return '正在停止当前任务'
  })

  ctx.command('status', '查看 Harness 状态', { authority: 'owner' }).action(async ({ session }) => {
    if (!session.channelId) return
    const chat = chatKey(session)
    const current = deps.manager.of(chat)
    const spent = await deps.daily.spent()
    const limit = deps.dailyBudget()
    const pending = deps.approvals.pendingOf(chat)

    const lines = [`模型：${current?.model || deps.model()}`]
    if (!current) {
      lines.push('会话：暂无')
    } else if (current.turn) {
      lines.push(`状态：运行中（第 ${current.turn.step} 步${current.turn.status ? `，${current.turn.status}` : ''}）`)
    } else {
      lines.push('状态：空闲')
    }
    if (current?.queue.length) lines.push(`排队消息：${current.queue.length} 条`)
    if (pending.length) lines.push(`待确认：${pending.map(item => `#${item.id} ${item.tool}`).join('、')}`)
    if (current) lines.push(`本会话用量：输入 ${current.usage.input} / 输出 ${current.usage.output} token`)
    lines.push(`今日用量：${spent}${limit ? ` / ${limit}` : ''} token`)
    if (current?.todo.length) lines.push(`任务清单：\n${formatTodo(current.todo)}`)
    return h.text(lines.join('\n'))
  })

  ctx.command('y [id:string]', '同意 AI 的操作请求', { authority: 'owner' }).action(({ session }, id?: string) => {
    if (!session.channelId) return
    return h.text(deps.approvals.decide(chatKey(session), id ? h.unescape(id) : undefined, 'allow', session.userId))
  })

  ctx.command('n [id:string]', '拒绝 AI 的操作请求', { authority: 'owner' }).action(({ session }, id?: string) => {
    if (!session.channelId) return
    return h.text(deps.approvals.decide(chatKey(session), id ? h.unescape(id) : undefined, 'deny', session.userId))
  })

  ctx.command('y! [id:string]', '本会话内同意 AI 使用这个工具', { authority: 'owner' }).action(({ session }, id?: string) => {
    if (!session.channelId) return
    return h.text(deps.approvals.decide(chatKey(session), id ? h.unescape(id) : undefined, 'allow-session', session.userId))
  })

  ctx.command('rollback <name:string>', '回滚一个已部署的 @harness 插件', { authority: 'owner' }).action(async (_, name: string) => {
    return h.text(await rollbackCommand(ctx, deps.paths, h.unescape(name)))
  })

  ctx.command('compact', '压缩当前会话较早的上下文为摘要', { authority: 'owner' }).action(async ({ session }) => {
    if (!session.channelId) return
    if (!deps.compact) return '当前未启用上下文压缩'
    const current = deps.manager.of(chatKey(session))
    if (!current) return '当前没有活跃会话'
    if (current.turn) return '当前任务正在运行中，请等它结束或先 /stop 再压缩'
    try {
      const outcome = await deps.compact(current)
      if (!outcome.compacted) return '当前会话历史较短，暂时不需要压缩'
      return h.text(`已压缩较早的上下文为摘要（${outcome.summary?.length ?? 0} 字），接下来会按摘要加最近对话继续`)
    } catch (error) {
      return h.text(`压缩失败：${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.on('bot/message', async (session, next) => {
    if ((session as unknown as Record<symbol, unknown>)[VIRTUAL_SESSION]) return next()
    if (!session.channelId) return next()
    const isGroup = !session.isDirect
    if (isGroup) {
      if (!(deps.allowGroups?.() ?? false)) return next()
      if (!session.stripped.atSelf && !hasAtSelf(session.elements ?? [], session.selfId)) return next()
    }
    const ownerOnly = deps.ownerOnly?.() ?? true
    if (ownerOnly && !await owners.is(session)) return next()
    const rawContent = await extractUserContent(ctx, session.stripped.content, logger)
    if (!rawContent) return next()
    const content = isGroup && !ownerOnly ? prefixSender(rawContent, session) : rawContent

    const chat = chatKey(session)
    const outbox = outboxOf(chat, session)
    const agentSession = deps.manager.open(chat, bindingOf(chat, outbox), false, { isGroup })
    const submitted = deps.manager.submit(agentSession, content, () => {
      void outbox.send('正在等另一个会话完成…')
    })
    if (submitted === 'queued') {
      const notice = (deps.queueNotice ? deps.queueNotice() : '已收到，会在下一步一并处理').trim()
      if (notice) void outbox.send(notice)
      return
    }
    // Do not await inside the middleware so /stop, /y, /n, /status and follow-up messages can run concurrently
    void submitted.then(outcome => outbox.send(outcome.text)).catch(() => {})
  })
}
