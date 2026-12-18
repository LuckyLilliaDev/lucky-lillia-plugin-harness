import { Context, h, Schema, type Bot, type NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { AgentSession } from '../../agent/session.js'
import { plainText } from '../../chat/index.js'
import { loadImageTarget } from '../../chat/media.js'
import { Owners } from '../../chat/owners.js'
import { assertHarnessSession } from '../../tools-service/guard.js'
import { errorText, fail } from '../../tools-service/index.js'
import type { AgentSession as PublicAgentSession } from '../../types.js'
import { parseChatKey } from '../commands/index.js'
import { resolvePath, type Sandbox } from '../files/paths.js'

export type AutoMuteSetting = false | { mute?: boolean; duration: number; prompt?: string; notify?: boolean }

export interface BotToolsOptions {
  owners?: Owners
  sandbox?: Sandbox
  /** When enabled, non-owner group turns may auto-mute the current sender without owner approval */
  autoMute?: () => AutoMuteSetting
}

const DEFAULT_MUTE_SECONDS = 600
const MAX_MUTE_SECONDS = 2_592_000
const MAX_FETCH_PAGES = 5
const LOCAL_ARCHIVE_LIMIT = 500
const LOCAL_ARCHIVE_CHANNELS = 100

interface LocalHistoryItem {
  id: string
  timestamp: number
  author: string
  userId: string
  text: string
}

function formatLocalTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function parseTimestampCursor(cursor?: string): number | undefined {
  if (!cursor) return undefined
  const trimmed = cursor.trim()
  const raw = trimmed.startsWith('ts:') ? trimmed.slice(3) : trimmed
  const num = Number(raw)
  return Number.isFinite(num) && num > 0 ? num : undefined
}

const STATUS_NAMES: Record<number, string> = {
  0: 'offline',
  1: 'online',
  2: 'connect',
  3: 'disconnect',
  4: 'reconnect',
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds === 0) return '0 秒'
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  const parts: string[] = []
  if (days) parts.push(`${days} 天`)
  if (hours) parts.push(`${hours} 小时`)
  if (minutes) parts.push(`${minutes} 分钟`)
  if (seconds && !days) parts.push(`${seconds} 秒`)
  return parts.join(' ')
}

function listBotSids(ctx: Context): string {
  const sids = [...ctx.bots].map(bot => bot.sid)
  return sids.length ? sids.join('、') : '（当前无已注册机器人）'
}

export function resolveSessionBot(ctx: Context, session: PublicAgentSession, botSid?: string): Bot | string {
  const explicit = botSid?.trim()
  if (explicit) {
    const found = ctx.bots.get(explicit)
    if (!found) return `找不到机器人 ${explicit}。当前可用：${listBotSids(ctx)}`
    return found
  }
  if (session instanceof AgentSession && session.origin?.botSid) {
    const found = ctx.bots.get(session.origin.botSid)
    if (found) return found
  }
  const parsed = parseChatKey(session.chat)
  if (parsed.sid) {
    const found = ctx.bots.get(parsed.sid)
    if (found) return found
  }
  if (ctx.bots.size === 1) return [...ctx.bots][0]
  return `无法确定目标机器人，请指定 bot 参数。当前可用：${listBotSids(ctx)}`
}

export function resolveSessionGuildId(session: PublicAgentSession, guildId?: string): string | undefined {
  const explicit = guildId?.trim()
  if (explicit) return explicit
  if (session instanceof AgentSession) {
    if (session.origin?.guildId) return session.origin.guildId
    if (session.isGroup && session.origin?.channelId) return session.origin.channelId
    if (session.isGroup) return parseChatKey(session.chat).channelId || undefined
  }
  return undefined
}

export function resolveSessionChannelId(session: PublicAgentSession, channelId?: string): string | undefined {
  const explicit = channelId?.trim()
  if (explicit) return explicit
  if (session instanceof AgentSession && session.origin?.channelId) return session.origin.channelId
  return parseChatKey(session.chat).channelId || undefined
}

/** True only when the call targets the current non-owner group sender under an active muteMeaningless rule */
export function isAutoMuteSelfCall(
  args: { bot?: string; guildId?: string; userId: string; durationSeconds?: number },
  session: PublicAgentSession,
  autoMute?: () => AutoMuteSetting,
): boolean {
  const cfg = autoMute?.()
  if (!cfg || cfg.duration <= 0) return false
  if (!(session instanceof AgentSession) || !session.isGroup) return false
  if (session.turn?.byOwner !== false) return false
  const senderId = session.turn.userId
  if (!senderId || args.userId.trim() !== senderId) return false
  if (args.durationSeconds !== undefined && args.durationSeconds <= 0) return false
  const currentBot = session.origin?.botSid
  if (args.bot?.trim() && currentBot && args.bot.trim() !== currentBot) return false
  const currentGuild = resolveSessionGuildId(session)
  if (args.guildId?.trim() && currentGuild && args.guildId.trim() !== currentGuild) return false
  return true
}

function capabilitiesOf(bot: Bot): string[] {
  const caps: string[] = []
  if (typeof bot.getGuildList === 'function') caps.push('guild_list')
  if (typeof bot.getGuildMemberList === 'function' || typeof bot.getGuildMember === 'function') caps.push('guild_members')
  caps.push(typeof bot.getMessageList === 'function' ? 'chat_history' : 'chat_history(local)')
  if (typeof bot.sendPrivateMessage === 'function' || typeof bot.createDirectChannel === 'function') caps.push('dm')
  if (typeof bot.muteGuildMember === 'function') caps.push('mute')
  if (typeof bot.kickGuildMember === 'function') caps.push('kick')
  if (typeof bot.deleteMessage === 'function') caps.push('delete')
  return caps
}

function extractRoles(member: NeutralResource): string[] {
  const raw = member.roles
  if (!Array.isArray(raw)) return []
  const roles: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) roles.push(item.trim())
    else if (item && typeof item === 'object') {
      const label = item.name || item.id
      if (typeof label === 'string' && label.trim()) roles.push(label.trim())
    }
  }
  return roles
}

function formatMember(member: NeutralResource): { id: string; line: string; searchText: string } {
  const user = (member.user && typeof member.user === 'object' ? member.user : undefined) as NeutralResource | undefined
  const id = String(user?.id ?? member.id ?? '')
  const nick = typeof member.nick === 'string' ? member.nick.trim() : ''
  const name = typeof user?.name === 'string' ? user.name.trim() : typeof member.name === 'string' ? member.name.trim() : ''
  const display = nick && name && nick !== name ? `${nick} (${name})` : nick || name || '（无昵称）'
  const roles = extractRoles(member)
  const roleTag = roles.length ? ` [角色: ${roles.join(', ')}]` : ''
  const botTag = user?.is_bot ? ' [bot]' : ''
  const line = `- ${id || 'unknown'} | ${display}${roleTag}${botTag}`
  return { id, line, searchText: `${id} ${nick} ${name} ${roles.join(' ')}`.toLowerCase() }
}

function formatHistoryLine(item: LocalHistoryItem, includeIds: boolean): string {
  const ts = item.timestamp > 0 ? `[${formatLocalTime(item.timestamp)}]` : ''
  const idPart = includeIds && item.id ? `#${item.id}` : ''
  const author = includeIds && item.userId && item.author !== item.userId
    ? `${item.author}(${item.userId})`
    : item.author || item.userId || 'unknown'
  const head = [ts, idPart, author].filter(Boolean).join(' ')
  return `- ${head}: ${item.text || '（空消息）'}`
}

function normalizeMarkupText(raw: string): string {
  let text = raw ? plainText(raw) : ''
  const hasImg = raw.includes('<img') || raw.includes('<image')
  if (!text && hasImg) text = '[图片]'
  else if (hasImg) text += ' [含图片]'
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

function normalizeMessage(msg: NeutralResource): LocalHistoryItem {
  const id = String(msg.id ?? '')
  const timestamp = typeof msg.created_at === 'number' && Number.isFinite(msg.created_at)
    ? msg.created_at
    : typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
      ? msg.timestamp
      : 0
  const user = (msg.user && typeof msg.user === 'object' ? msg.user : undefined) as NeutralResource | undefined
  const member = (msg.member && typeof msg.member === 'object' ? msg.member : undefined) as NeutralResource | undefined
  const userId = typeof user?.id === 'string' ? user.id : ''
  const author = String(member?.nick || user?.nick || user?.name || userId || 'unknown')
  const raw = typeof msg.content === 'string' ? msg.content : ''
  return { id, timestamp, author, userId, text: normalizeMarkupText(raw) }
}

interface DatabaseLike {
  get?: (table: string, query: Record<string, unknown>, options?: Record<string, unknown>) => Promise<Record<string, unknown>[]>
}

async function queryChatRecorderHistory(
  ctx: Context,
  botSid: string,
  channelId: string,
  limit: number,
  beforeTs?: number,
): Promise<{ items: LocalHistoryItem[]; next?: string } | undefined> {
  const db = ctx.get('database') as DatabaseLike | undefined
  if (!db || typeof db.get !== 'function') return undefined
  try {
    const query: Record<string, unknown> = { botSid, channelId }
    if (beforeTs !== undefined) query.timestamp = { $lt: beforeTs }
    const rows = await db.get('chat_recorder_messages', query, {
      sort: { timestamp: 'desc' },
      limit: limit + 1,
    })
    if (!Array.isArray(rows) || !rows.length || typeof rows[0]?.text !== 'string') return undefined
    const hasMore = rows.length > limit
    const slice = hasMore ? rows.slice(0, limit) : rows
    const ordered = [...slice].reverse()
    const items: LocalHistoryItem[] = ordered.map((row) => {
      const content = typeof row.text === 'string' ? row.text : ''
      const recalled = !!row.recalled
      const clean = recalled
        ? '[已撤回]'
        : content.replace(/\s+/g, ' ').trim().slice(0, 240)
      return {
        id: typeof row.messageId === 'string' ? row.messageId : String(row.id ?? ''),
        timestamp: typeof row.timestamp === 'number' ? row.timestamp : 0,
        author: typeof row.senderName === 'string' && row.senderName.trim()
          ? row.senderName.trim()
          : typeof row.senderId === 'string' ? row.senderId : 'unknown',
        userId: typeof row.senderId === 'string' ? row.senderId : '',
        text: clean || '（空消息）',
      }
    })
    const oldestTs = items[0]?.timestamp
    const next = hasMore && oldestTs && oldestTs > 0 ? `ts:${oldestTs}` : undefined
    return { items, next }
  } catch {
    return undefined
  }
}

async function queryWebqqOfficialHistory(
  ctx: Context,
  botSid: string,
  channelId: string,
  limit: number,
  beforeTs?: number,
): Promise<{ items: LocalHistoryItem[]; next?: string } | undefined> {
  const db = ctx.get('database') as DatabaseLike | undefined
  if (!db || typeof db.get !== 'function') return undefined
  try {
    const query: Record<string, unknown> = { botSid, channelId }
    if (beforeTs !== undefined) query.timestamp = { $lt: beforeTs }
    const rows = await db.get('webqq_official_messages', query, {
      sort: { timestamp: 'desc' },
      limit: limit + 1,
    })
    if (!Array.isArray(rows) || !rows.length) return undefined
    const hasMore = rows.length > limit
    const slice = hasMore ? rows.slice(0, limit) : rows
    // Order oldest -> newest so summaries read chronologically
    const ordered = [...slice].reverse()
    const items: LocalHistoryItem[] = ordered.map((row) => {
      const content = typeof row.content === 'string' ? row.content : ''
      const recalled = !!row.recalled
      const clean = recalled
        ? '[已撤回]'
        : content.replace(/\s+/g, ' ').trim().slice(0, 240)
      return {
        id: typeof row.msgId === 'string' ? row.msgId : String(row.id ?? ''),
        timestamp: typeof row.timestamp === 'number' ? row.timestamp : 0,
        author: typeof row.senderName === 'string' && row.senderName.trim()
          ? row.senderName.trim()
          : typeof row.senderId === 'string' ? row.senderId : 'unknown',
        userId: typeof row.senderId === 'string' ? row.senderId : '',
        text: clean || '（空消息）',
      }
    })
    const oldestTs = items[0]?.timestamp
    const next = hasMore && oldestTs && oldestTs > 0 ? `ts:${oldestTs}` : undefined
    return { items, next }
  } catch {
    // Table does not exist (plugin-webqq-official not installed) or DB unavailable
    return undefined
  }
}

export function registerBotTools(ctx: Context, options: BotToolsOptions = {}) {
  const owners = options.owners ?? new Owners(ctx)
  const logger = ctx.logger('harness')

  // Lightweight rolling archive from bot/session so chat_history still works on protocols without getMessageList
  const localArchive = new Map<string, LocalHistoryItem[]>()
  ctx.on('bot/session', (session) => {
    if (session.type !== 'message-created' || !session.channelId) return
    const key = `${session.bot.sid}/${session.channelId}`
    const text = normalizeMarkupText(session.content || '')
    if (!text) return
    const author = String(
      session.event?.member?.nick
      || session.event?.user?.nick
      || session.event?.user?.name
      || session.userId
      || 'unknown',
    )
    let list = localArchive.get(key)
    if (!list) {
      if (localArchive.size >= LOCAL_ARCHIVE_CHANNELS) {
        const oldestKey = localArchive.keys().next().value
        if (oldestKey !== undefined) localArchive.delete(oldestKey)
      }
      list = []
      localArchive.set(key, list)
    }
    list.push({
      id: session.messageId ?? '',
      timestamp: session.timestamp || Date.now(),
      author,
      userId: session.userId ?? '',
      text,
    })
    if (list.length > LOCAL_ARCHIVE_LIMIT) list.splice(0, list.length - LOCAL_ARCHIVE_LIMIT)
  })

  ctx.tool({
    name: 'bot_list',
    description: '列出当前框架中所有已注册的机器人账号（跨协议），包括 sid、平台、在线状态、支持的功能和当前会话上下文。',
    parameters: Schema.object({}),
    readonly: true,
    policy: 'allow',
    async execute(_, { session }) {
      assertHarnessSession(session)
      const bots = [...ctx.bots]
      if (!bots.length) return { content: '当前没有任何已注册的机器人。' }
      const currentSid = session instanceof AgentSession ? session.origin?.botSid : parseChatKey(session.chat).sid
      const lines = bots.map((bot) => {
        const status = STATUS_NAMES[bot.status as number] ?? String(bot.status)
        const name = bot.user?.nick || bot.user?.name || ''
        const caps = capabilitiesOf(bot)
        const current = bot.sid === currentSid ? ' [当前会话]' : ''
        return `- ${bot.sid}${name ? ` (${name})` : ''} | 状态: ${status}${current} | 能力: ${caps.join(', ') || 'send'}`
      })
      if (session instanceof AgentSession && session.origin) {
        const ctxParts = [`当前会话上下文: bot=${session.origin.botSid}`, `channelId=${session.origin.channelId}`]
        if (session.origin.guildId) ctxParts.push(`guildId=${session.origin.guildId}`)
        if (session.turn?.userId) ctxParts.push(`sender=${session.turn.userId}`)
        lines.push('', ctxParts.join(', '))
      }
      return { content: lines.join('\n') }
    },
  })

  ctx.tool({
    name: 'guild_list',
    description: '列出指定机器人加入的群组 / 频道服务器列表（省略 bot 则默认当前会话的机器人）。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid，例如 qq:123456；省略则用当前会话机器人'),
      limit: Schema.natural().min(1).max(200).default(50).description('最多返回多少个群，默认 50'),
      next: Schema.string().description('分页游标（上一次返回的 next）'),
    }),
    readonly: true,
    policy: 'allow',
    async execute({ bot: botSid, limit, next }, { session }) {
      assertHarnessSession(session)
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)
      if (typeof bot.getGuildList !== 'function') {
        return fail(`机器人 ${bot.sid} 的协议不支持获取群组列表（getGuildList）`)
      }
      const max = limit ?? 50
      const items: NeutralResource[] = []
      let cursor = next?.trim() || undefined
      try {
        for (let page = 0; page < MAX_FETCH_PAGES && items.length < max; page++) {
          const result = await bot.getGuildList(cursor)
          items.push(...(result.data ?? []))
          cursor = result.next
          if (!cursor) break
        }
      } catch (error) {
        return fail(`获取群组列表失败：${errorText(error)}`)
      }
      const sliced = items.slice(0, max)
      if (!sliced.length) return { content: `机器人 ${bot.sid} 没有返回任何群组。` }
      const lines = sliced.map((guild) => {
        const id = String(guild.id ?? '')
        const name = typeof guild.name === 'string' && guild.name.trim() ? ` | ${guild.name.trim()}` : ''
        return `- ${id}${name}`
      })
      if (cursor) lines.push('', `还有更多群组，分页游标 next: ${cursor}`)
      return { content: lines.join('\n') }
    },
  })

  ctx.tool({
    name: 'guild_members',
    description: '查看群成员列表或单个成员信息（含角色/群主/管理员标识）。省略 bot 或 guildId 默认查当前群。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid；省略则用当前会话机器人'),
      guildId: Schema.string().description('群 ID / 服务器 ID；群聊中省略则默认当前群'),
      userId: Schema.string().description('可选：只查某一位成员的 ID'),
      query: Schema.string().description('可选：按昵称、用户名、ID 或角色名（如 owner、admin）过滤'),
      limit: Schema.natural().min(1).max(200).default(50).description('最多返回多少位成员，默认 50'),
      next: Schema.string().description('分页游标'),
    }),
    readonly: true,
    policy: 'allow',
    async execute({ bot: botSid, guildId: rawGuildId, userId, query, limit, next }, { session }) {
      assertHarnessSession(session)
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)
      const guildId = resolveSessionGuildId(session, rawGuildId)
      if (!guildId) return fail('请提供 guildId（当前会话不是群聊或未获取到群 ID）')

      const targetUser = userId?.trim()
      if (targetUser && typeof bot.getGuildMember === 'function') {
        try {
          const member = await bot.getGuildMember(guildId, targetUser)
          return { content: formatMember(member).line }
        } catch (error) {
          if (typeof bot.getGuildMemberList !== 'function') {
            return fail(`获取群成员失败：${errorText(error)}`)
          }
        }
      }

      if (typeof bot.getGuildMemberList !== 'function') {
        return fail(`机器人 ${bot.sid} 的协议不支持获取群成员列表（getGuildMemberList）`)
      }

      const max = limit ?? 50
      const needle = query?.trim().toLowerCase()
      const matched: string[] = []
      let scanned = 0
      let cursor = next?.trim() || undefined
      try {
        for (let page = 0; page < MAX_FETCH_PAGES && matched.length < max; page++) {
          const result = await bot.getGuildMemberList(guildId, cursor)
          const list = result.data ?? []
          scanned += list.length
          for (const raw of list) {
            const item = formatMember(raw)
            if (targetUser && item.id !== targetUser) continue
            if (needle && !item.searchText.includes(needle)) continue
            matched.push(item.line)
            if (matched.length >= max) break
          }
          cursor = result.next
          if (!cursor) break
        }
      } catch (error) {
        return fail(`获取群成员列表失败：${errorText(error)}`)
      }

      if (!matched.length) {
        return { content: `群 ${guildId} 中没有找到匹配的成员（已扫描 ${scanned} 条）。` }
      }
      const header = `群 ${guildId} 成员（共返回 ${matched.length} 条${cursor ? '，未完' : ''}）：`
      const lines = [header, ...matched]
      if (cursor) lines.push('', `分页游标 next: ${cursor}`)
      return { content: lines.join('\n') }
    },
  })

  ctx.tool({
    name: 'chat_history',
    description: '读取指定频道或群聊的历史消息记录（按本地时间正序排列）。优先使用协议原生接口；QQ 官方机器人等无原生拉取接口的协议会自动回退读取本地持久化数据库或内存缓存的历史记录。省略 bot 或 channelId 默认读当前会话。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid；省略则用当前会话机器人'),
      channelId: Schema.string().description('频道或群 ID；省略则默认当前会话'),
      limit: Schema.natural().min(1).max(200).default(50).description('最多拉取多少条消息，默认 50，最大 200'),
      next: Schema.string().description('分页游标（上一次返回的 next，用于继续向前翻页）'),
      includeIds: Schema.boolean().default(false).description('是否在每条消息中附带完整消息 ID 和用户 ID（默认 false，更省篇幅）'),
    }),
    readonly: true,
    policy: 'allow',
    async execute({ bot: botSid, channelId: rawChannelId, limit, next, includeIds }, { session }) {
      assertHarnessSession(session)
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)
      const channelId = resolveSessionChannelId(session, rawChannelId)
      if (!channelId) return fail('请提供 channelId（未获取到当前会话频道 ID）')
      const max = limit ?? 50
      const withIds = !!includeIds

      // Tier 1: native protocol getMessageList
      if (typeof bot.getMessageList === 'function') {
        try {
          const result = await bot.getMessageList(channelId, next?.trim() || undefined, 'before', max)
          const list = (result.data ?? []).map(normalizeMessage)
          if (list.length) {
            const lines = list.map(item => formatHistoryLine(item, withIds))
            if (result.next) lines.push('', `分页游标 next: ${result.next}`)
            return { content: lines.join('\n') }
          }
        } catch (error) {
          logger.warn(`native getMessageList failed for ${bot.sid}/${channelId}: ${errorText(error)}`)
        }
      }

      const beforeTs = parseTimestampCursor(next)

      // Tier 2: persisted chat_recorder_messages or webqq_official_messages in shared ctx.database
      const persisted = await queryChatRecorderHistory(ctx, bot.sid, channelId, max, beforeTs)
        ?? await queryWebqqOfficialHistory(ctx, bot.sid, channelId, max, beforeTs)
      if (persisted?.items.length) {
        const lines = [
          `频道 ${channelId} 本地记录（${persisted.items.length} 条${persisted.next ? '，可用 next 继续向前翻页' : ''}）：`,
          ...persisted.items.map(item => formatHistoryLine(item, withIds)),
        ]
        if (persisted.next) lines.push('', `分页游标 next: ${persisted.next}`)
        return { content: lines.join('\n') }
      }

      // Tier 3: Harness in-memory rolling archive from bot/session
      const cached = localArchive.get(`${bot.sid}/${channelId}`) ?? []
      const filtered = beforeTs !== undefined ? cached.filter(item => item.timestamp < beforeTs) : cached
      if (filtered.length) {
        const hasMore = filtered.length > max
        const slice = hasMore ? filtered.slice(-max) : filtered
        const nextCursor = hasMore && slice[0]?.timestamp > 0 ? `ts:${slice[0].timestamp}` : undefined
        const lines = [
          `频道 ${channelId} 近期缓存记录（${slice.length} 条，仅含启动后收到的消息）：`,
          ...slice.map(item => formatHistoryLine(item, withIds)),
        ]
        if (nextCursor) lines.push('', `分页游标 next: ${nextCursor}`)
        return { content: lines.join('\n') }
      }

      return { content: `频道 ${channelId} 暂无可用历史消息。` }
    },
  })

  ctx.tool({
    name: 'bot_send',
    description: '通过指定机器人向某个群/频道或私聊用户主动发送文字、原生图片/GIF（GIF 保持动态）或语音（音频单独一条发出，协议会转成平台的语音格式，如 QQ 的 silk）。回复当前提问一般无需用它（轮次结束会自动回复）。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid；省略则用当前会话机器人'),
      channelId: Schema.string().description('目标群或频道 ID；与 userId 二选一，均省略则用当前频道'),
      userId: Schema.string().description('目标私聊用户 ID（填写后按私聊发送）'),
      text: Schema.string().max(4000).description('要发送的消息正文（若传了 image 或 audio 可省略）'),
      image: Schema.string().description('可选：以原生图片/GIF 发送的图片路径（开发区相对路径或 http(s):// 地址，最大 20 MB）'),
      audio: Schema.string().description('可选：以语音发送的音频（开发区相对路径或 http(s):// 地址，mp3/wav/ogg/silk 等，最大 20 MB）'),
      quote: Schema.string().description('可选：要引用的消息 ID'),
      markdown: Schema.boolean().default(false).description('是否按 Markdown 格式发送文字（默认 false，纯文本）'),
    }),
    readonly: false,
    policy: 'ask',
    preview({ bot: botSid, channelId, userId, text, image, audio }, { session }) {
      const target = userId?.trim()
        ? `私聊用户 ${userId.trim()}`
        : `频道 ${resolveSessionChannelId(session, channelId) ?? '（未知）'}`
      const parts: string[] = []
      if (text?.trim()) {
        const snippet = text.trim()
        parts.push(snippet.length > 120 ? `${snippet.slice(0, 120)}…` : snippet)
      }
      if (image?.trim()) parts.push(`[原生图片: ${image.trim()}]`)
      if (audio?.trim()) parts.push(`[语音: ${audio.trim()}]`)
      return `使用机器人 ${botSid?.trim() || '当前机器人'} 向${target}发送消息：\n${parts.join('\n') || '（空）'}`
    },
    async execute({ bot: botSid, channelId: rawChannelId, userId, text, image, audio, quote, markdown }, { session }) {
      assertHarnessSession(session)
      const trimmedText = text?.trim() || ''
      const trimmedImg = image?.trim() || ''
      const trimmedAudio = audio?.trim() || ''
      if (!trimmedText && !trimmedImg && !trimmedAudio) return fail('请提供 text、image 或 audio 至少一项')
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)

      const fragments: h.Fragment[] = []
      if (trimmedText) {
        fragments.push(markdown ? h('markdown', {}, h.text(trimmedText)) : h.text(trimmedText))
      }
      if (trimmedImg) {
        const loaded = await loadImageTarget(trimmedImg, { ctx, sandbox: options.sandbox })
        if (typeof loaded === 'string') return fail(loaded)
        fragments.push(h.image(loaded.buf, loaded.info.mime))
      }
      if (trimmedAudio) {
        const voice = await loadAudioTarget(trimmedAudio, options.sandbox)
        if (typeof voice === 'string') return fail(voice)
        fragments.push(voice)
      }

      const sendOptions = quote?.trim() ? { quote: quote.trim() } : undefined

      try {
        const ids: string[] = []
        const dmUser = userId?.trim()
        let dmChannelId: string | undefined
        if (dmUser && typeof bot.sendPrivateMessage !== 'function') {
          if (typeof bot.createDirectChannel !== 'function') {
            return fail(`机器人 ${bot.sid} 的协议不支持主动发送私聊消息`)
          }
          const dm = await bot.createDirectChannel(dmUser)
          if (!dm?.id) return fail(`机器人 ${bot.sid} 创建私聊频道失败`)
          dmChannelId = String(dm.id)
        }
        const targetChannel = dmUser ? dmChannelId : resolveSessionChannelId(session, rawChannelId)
        if (!dmUser && !targetChannel) return fail('请提供 channelId 或 userId')

        for (let i = 0; i < fragments.length; i++) {
          const opts = i === 0 ? sendOptions : undefined
          const sent: NeutralResource[] = dmUser && typeof bot.sendPrivateMessage === 'function'
            ? await bot.sendPrivateMessage(dmUser, fragments[i], opts)
            : await bot.sendMessage(targetChannel!, fragments[i], opts)
          for (const item of sent ?? []) {
            if (item?.id) ids.push(String(item.id))
          }
        }
        return { content: ids.length ? `消息已发送（ID: ${ids.join(', ')}）` : '消息已发送' }
      } catch (error) {
        return fail(`发送消息失败：${errorText(error)}`)
      }
    },
  })

  ctx.tool({
    name: 'guild_mute',
    description: '禁言或解除禁言群成员。durationSeconds 单位为秒（默认 600 秒即 10 分钟，传 0 表示解除禁言）。禁止禁言机器人主人或机器人自己。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid；省略则用当前会话机器人'),
      guildId: Schema.string().description('群 ID；群聊中省略则默认当前群'),
      userId: Schema.string().required().min(1).description('要禁言或解禁的成员 ID'),
      durationSeconds: Schema.number().min(0).max(MAX_MUTE_SECONDS).default(DEFAULT_MUTE_SECONDS).description('禁言时长（秒），默认 600（10 分钟）；0 表示解除禁言'),
      reason: Schema.string().max(200).description('可选：禁言原因说明'),
    }),
    readonly: false,
    policy: 'ask',
    needsApproval(args, { session }) {
      const muteArgs = args as { bot?: string; guildId?: string; userId: string; durationSeconds?: number }
      return !isAutoMuteSelfCall(muteArgs, session, options.autoMute)
    },
    preview({ bot: botSid, guildId, userId, durationSeconds, reason }, { session }) {
      const targetGuild = resolveSessionGuildId(session, guildId) ?? '（当前群）'
      const seconds = durationSeconds ?? DEFAULT_MUTE_SECONDS
      const action = seconds <= 0
        ? `解除群 ${targetGuild} 成员 ${userId} 的禁言`
        : `禁言群 ${targetGuild} 成员 ${userId}，时长 ${formatDuration(seconds * 1000)}`
      const botNote = botSid?.trim() ? `（机器人 ${botSid.trim()}）` : ''
      const reasonNote = reason?.trim() ? `\n原因：${reason.trim()}` : ''
      return `${action}${botNote}${reasonNote}`
    },
    async execute({ bot: botSid, guildId: rawGuildId, userId: rawUserId, durationSeconds, reason }, { session }) {
      assertHarnessSession(session)
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)
      const guildId = resolveSessionGuildId(session, rawGuildId)
      if (!guildId) return fail('请提供 guildId（当前会话不是群聊或未获取到群 ID）')
      if (typeof bot.muteGuildMember !== 'function') {
        return fail(`机器人 ${bot.sid} 的协议不支持群成员禁言（muteGuildMember）`)
      }
      const userId = rawUserId.trim()
      if (!userId) return fail('userId 不能为空')
      if (userId === bot.selfId) return fail('不能禁言机器人自己')
      if (await owners.isUser(bot.platform, userId)) return fail('不能禁言机器人主人')

      const seconds = durationSeconds ?? DEFAULT_MUTE_SECONDS
      const durationMs = Math.max(0, Math.round(seconds * 1000))
      try {
        await bot.muteGuildMember(guildId, userId, durationMs)
      } catch (error) {
        logger.warn(`guild_mute failed for ${userId} in ${guildId} via ${bot.sid}: ${errorText(error)}`)
        return fail(`禁言操作失败（可能机器人权限不足或对方是群主/管理员）：${errorText(error)}`)
      }
      if (durationMs === 0) {
        logger.info(`guild_mute lifted for ${userId} in ${guildId} via ${bot.sid}`)
        return { content: `已解除群 ${guildId} 成员 ${userId} 的禁言。` }
      }
      const reasonNote = reason?.trim() ? `（原因：${reason.trim()}）` : ''
      logger.info(`guild_mute applied to ${userId} in ${guildId} for ${durationMs}ms via ${bot.sid}${reasonNote}`)
      return { content: `已禁言群 ${guildId} 成员 ${userId}，时长 ${formatDuration(durationMs)}${reasonNote}。` }
    },
  })

  ctx.tool({
    name: 'guild_kick',
    description: '将指定成员移出群聊（可选择是否同时拉黑拒绝再次加入）。禁止移出机器人主人或机器人自己。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid；省略则用当前会话机器人'),
      guildId: Schema.string().description('群 ID；群聊中省略则默认当前群'),
      userId: Schema.string().required().min(1).description('要移出的成员 ID'),
      permanent: Schema.boolean().default(false).description('是否拉黑 / 拒绝再次加群（默认 false）'),
      reason: Schema.string().max(200).description('可选：移出原因'),
    }),
    readonly: false,
    policy: 'ask',
    sessionApproval: false,
    preview({ bot: botSid, guildId, userId, permanent, reason }, { session }) {
      const targetGuild = resolveSessionGuildId(session, guildId) ?? '（当前群）'
      const mode = permanent ? '移出并拉黑' : '移出'
      const botNote = botSid?.trim() ? `（机器人 ${botSid.trim()}）` : ''
      const reasonNote = reason?.trim() ? `\n原因：${reason.trim()}` : ''
      return `将成员 ${userId} ${mode}群 ${targetGuild}${botNote}${reasonNote}`
    },
    async execute({ bot: botSid, guildId: rawGuildId, userId: rawUserId, permanent, reason }, { session }) {
      assertHarnessSession(session)
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)
      const guildId = resolveSessionGuildId(session, rawGuildId)
      if (!guildId) return fail('请提供 guildId（当前会话不是群聊或未获取到群 ID）')
      if (typeof bot.kickGuildMember !== 'function') {
        return fail(`机器人 ${bot.sid} 的协议不支持移出群成员（kickGuildMember）`)
      }
      const userId = rawUserId.trim()
      if (!userId) return fail('userId 不能为空')
      if (userId === bot.selfId) return fail('不能移出机器人自己')
      if (await owners.isUser(bot.platform, userId)) return fail('不能移出机器人主人')

      try {
        await bot.kickGuildMember(guildId, userId, !!permanent)
      } catch (error) {
        return fail(`移出群成员失败（可能机器人权限不足或对方是群主/管理员）：${errorText(error)}`)
      }
      const reasonNote = reason?.trim() ? `（原因：${reason.trim()}）` : ''
      return { content: `已将成员 ${userId} ${permanent ? '移出并拉黑' : '移出'}群 ${guildId}${reasonNote}。` }
    },
  })

  ctx.tool({
    name: 'message_delete',
    description: '撤回或删除指定频道/群中的一条消息。省略 bot 或 channelId 默认操作当前会话。',
    parameters: Schema.object({
      bot: Schema.string().description('机器人 sid；省略则用当前会话机器人'),
      channelId: Schema.string().description('频道或群 ID；省略则默认当前会话'),
      messageId: Schema.string().required().min(1).description('要撤回/删除的消息 ID'),
    }),
    readonly: false,
    policy: 'ask',
    preview({ bot: botSid, channelId, messageId }, { session }) {
      const targetChannel = resolveSessionChannelId(session, channelId) ?? '（当前频道）'
      const botNote = botSid?.trim() ? `（机器人 ${botSid.trim()}）` : ''
      return `撤回/删除频道 ${targetChannel} 的消息 ${messageId}${botNote}`
    },
    async execute({ bot: botSid, channelId: rawChannelId, messageId }, { session }) {
      assertHarnessSession(session)
      const bot = resolveSessionBot(ctx, session, botSid)
      if (typeof bot === 'string') return fail(bot)
      const channelId = resolveSessionChannelId(session, rawChannelId)
      if (!channelId) return fail('请提供 channelId（未获取到当前会话频道 ID）')
      if (typeof bot.deleteMessage !== 'function') {
        return fail(`机器人 ${bot.sid} 的协议不支持撤回/删除消息（deleteMessage）`)
      }
      try {
        await bot.deleteMessage(channelId, messageId.trim())
        return { content: `已撤回/删除消息 ${messageId.trim()}。` }
      } catch (error) {
        return fail(`撤回/删除消息失败：${errorText(error)}`)
      }
    },
  })
}

const MAX_AUDIO_BYTES = 20 * 1024 * 1024
const AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.flac': 'audio/flac', '.amr': 'audio/amr', '.wma': 'audio/x-ms-wma', '.spx': 'audio/ogg', '.silk': 'audio/silk', '.slk': 'audio/silk',
}

/**
 * A voice message: an http(s) address is passed on for the protocol to fetch, a workspace file is read into a data: URL.
 * Each protocol converts it to its own voice format (QQ: silk), with the FFmpeg plugin where needed
 */
export async function loadAudioTarget(target: string, sandbox: Sandbox | undefined): Promise<h | string> {
  if (/^https?:\/\//i.test(target)) return h.audio(target)
  if (!sandbox) return '当前未配置开发区沙箱，无法读取本地音频'
  try {
    const resolved = await resolvePath(sandbox, target, 'read')
    const info = await stat(resolved.real)
    if (!info.isFile() || !info.size) return `不是音频文件：${target}`
    if (info.size > MAX_AUDIO_BYTES) return `音频太大（${Math.round(info.size / 1024 / 1024)} MB），最多 20 MB`
    const mime = AUDIO_MIME[path.extname(resolved.real).toLowerCase()]
    if (!mime) return `不支持的音频格式：${path.extname(resolved.real) || '无扩展名'}（支持 ${Object.keys(AUDIO_MIME).join(' ')}）`
    return h.audio(await readFile(resolved.real), mime)
  } catch (error) {
    return `无法读取开发区音频：${errorText(error)}`
  }
}
