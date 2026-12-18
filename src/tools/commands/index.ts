import { Context, h, Schema, type Bot, type Bots, type CommandInfo, type NeutralEvent, type Session } from '@luckylillia-dev/plugin-sdk'
import type { ChatPart } from '../../ai.js'
import { Owners } from '../../chat/owners.js'
import { assertHarnessSession } from '../../tools-service/guard.js'
import { fail } from '../../tools-service/index.js'
import type { ToolResult } from '../../types.js'

/** Harness's own chat commands, excluded from run_command to prevent recursive self-invocation. */
export const HARNESS_COMMANDS = new Set(['new', 'stop', 'status', 'y', 'n', 'y!', 'rollback', 'compact', 'note', 'model'])

/** Tagged on virtual sessions so harness listeners can ignore synthetic command runs if next() is called. */
export const VIRTUAL_SESSION = Symbol('harness.virtual-session')

export interface VirtualSession extends Session {
  readonly [VIRTUAL_SESSION]: true
}

export interface ParsedChatKey {
  sid: string
  platform: string
  selfId: string
  channelId: string
  userId?: string
}

/** Parses `<platform>:<selfId>/<channelId>` (and optional `#u:<userId>` suffix) produced by chatKey()/sessionKey(). */
export function parseChatKey(chat: string): ParsedChatKey {
  const userSplit = chat.indexOf('#u:')
  const base = userSplit >= 0 ? chat.slice(0, userSplit) : chat
  const userId = userSplit >= 0 ? chat.slice(userSplit + 3) || undefined : undefined
  const slash = base.indexOf('/')
  const sid = slash >= 0 ? base.slice(0, slash) : base
  const channelId = slash >= 0 ? base.slice(slash + 1) : ''
  const colon = sid.indexOf(':')
  const platform = colon >= 0 ? sid.slice(0, colon) : sid
  const selfId = colon >= 0 ? sid.slice(colon + 1) : ''
  return { sid, platform, selfId, channelId, ...userId ? { userId } : {} }
}

const normalizePlatform = (platform: string) => platform === 'luckylillia' ? 'ntqq' : platform
const normalizePlatformId = (id: string) => id.startsWith('luckylillia:') ? `ntqq:${id.slice('luckylillia:'.length)}` : id

/** Picks an owner userId matching `platform` (treating luckylillia as ntqq), or a bare platform-agnostic owner. */
export function pickOwnerId(owners: readonly string[], platform: string): string | undefined {
  const prefix = `${normalizePlatform(platform)}:`
  for (const owner of owners) {
    const normalized = normalizePlatformId(owner)
    if (normalized.startsWith(prefix)) {
      const id = normalized.slice(prefix.length)
      if (id) return id
    }
  }
  for (const owner of owners) {
    if (owner && !owner.includes(':')) return owner
  }
  return undefined
}

function resolvePrefix(commands: unknown): string {
  const current = (commands as { settings?: { current?: { prefixes?: unknown; bare?: unknown } } } | undefined)?.settings?.current
  if (!current) return '/'
  const prefixes = Array.isArray(current.prefixes)
    ? current.prefixes.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : []
  if (prefixes.length > 0) return prefixes[0]
  return current.bare ? '' : '/'
}

function formatCommandList(commands: readonly CommandInfo[]): string {
  if (!commands.length) return '当前没有其他插件注册可用指令'
  return commands.map((cmd) => {
    const desc = cmd.description ? ` — ${cmd.description}` : ''
    const aliases = cmd.aliases.length ? ` (别名: ${cmd.aliases.join(', ')})` : ''
    return `${cmd.syntax}${desc}${aliases} [${cmd.authority}]`
  }).join('\n')
}

const IMAGE_URL = /^(data:|https?:\/\/)/i

function extractElements(elements: readonly h[], images: string[]): string {
  let out = ''
  for (const element of elements) {
    if (element.type === 'text') {
      out += String(element.attrs.content ?? '')
    } else if (element.type === 'br') {
      out += '\n'
    } else if (element.type === 'p') {
      if (out && !out.endsWith('\n')) out += '\n'
      out += extractElements(element.children, images)
      if (!out.endsWith('\n')) out += '\n'
    } else if (element.type === 'img' || element.type === 'image') {
      const src = String(element.attrs.src ?? element.attrs.url ?? '').trim()
      if (IMAGE_URL.test(src)) images.push(src)
      else if (src) out += `[图片: ${src}]`
    } else if (element.type === 'at') {
      const target = element.attrs.name ?? element.attrs.id
      if (target) out += `@${target}`
    } else if (element.type === 'face') {
      out += `[${element.attrs.name || '表情'}]`
    } else if (element.type === 'markdown') {
      out += typeof element.attrs.content === 'string'
        ? element.attrs.content
        : extractElements(element.children, images)
    } else if (element.type === 'a') {
      const label = extractElements(element.children, images)
      const href = String(element.attrs.href ?? '').trim()
      if (label && href && label !== href) out += `${label} (${href})`
      else out += label || href
    } else if (element.type === 'card') {
      const parts = [element.attrs.title, element.attrs.desc, element.attrs.url]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      if (parts.length) {
        if (out && !out.endsWith('\n')) out += '\n'
        out += parts.join('\n')
      }
      const img = String(element.attrs.image ?? '').trim()
      if (IMAGE_URL.test(img)) images.push(img)
    } else if (element.type === 'audio' || element.type === 'video' || element.type === 'file') {
      const src = String(element.attrs.src ?? element.attrs.url ?? '').trim()
      out += src ? `[${element.type}: ${src}]` : `[${element.type}]`
    } else if (element.children.length) {
      out += extractElements(element.children, images)
    }
  }
  return out
}

function formatCaptured(captured: readonly h[][]): ToolResult {
  const texts: string[] = []
  const images: string[] = []
  for (const message of captured) {
    const text = extractElements(message, images).trim()
    if (text) texts.push(text)
  }
  const combined = texts.join('\n')
  if (!combined && !images.length) return { content: '指令已执行，但没有返回文本内容' }
  if (!images.length) return { content: combined }
  const parts: ChatPart[] = []
  if (combined) parts.push({ type: 'text', text: combined })
  for (const url of images) parts.push({ type: 'image', url })
  return { content: parts }
}

function createVirtualBot(
  realBot: Bot | undefined,
  parsed: ParsedChatKey,
  capture: (fragment: h.Fragment) => void,
): Bot {
  if (!realBot) {
    const platform = parsed.platform || 'harness'
    const selfId = parsed.selfId || 'bot'
    const sid = parsed.sid || `${platform}:${selfId}`
    return {
      platform,
      selfId,
      sid,
      status: 1,
      features: [],
      async sendMessage(_channelId, content) {
        capture(content)
        return []
      },
      async sendPrivateMessage(_userId, content) {
        capture(content)
        return []
      },
    }
  }
  return new Proxy(realBot, {
    get(target, prop) {
      if (prop === 'sendMessage') {
        return async (_channelId: string, content: h.Fragment) => {
          capture(content)
          return []
        }
      }
      if (prop === 'sendPrivateMessage') {
        return async (_userId: string, content: h.Fragment) => {
          capture(content)
          return []
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function registerCommandTools(ctx: Context) {
  const owners = new Owners(ctx)

  ctx.tool({
    name: 'run_command',
    description: '以主人身份执行其他插件注册的框架指令，并返回指令的回复内容。command 留空时列出全部可用指令及其用法说明（只读，无需审批）；执行具体指令时需要主人审批。不能调用 Harness 自己的指令。',
    parameters: Schema.object({
      command: Schema.string().default('').description('要执行的指令名（不含前缀，例如 ping）；留空则返回全部可用指令列表'),
      args: Schema.string().default('').description('传给指令的参数，可选'),
    }),
    policy: 'ask',
    needsApproval: ({ command }) => !!command.trim(),
    timeout: 60_000,
    preview: ({ command, args }) => {
      const name = command.trim().replace(/^[/!！]+/, '') || command.trim()
      return `以主人身份执行框架指令 \`/${name}${args.trim() ? ' ' + args.trim() : ''}\``
    },
    async execute({ command, args }, { session }) {
      assertHarnessSession(session)
      const commands = ctx.get('commands')
      if (!commands) return fail('框架指令服务不可用')

      const available = commands.list().filter(info => !HARNESS_COMMANDS.has(info.name.toLowerCase()))
      if (!command.trim()) return { content: formatCommandList(available) }

      const cmdName = command.trim().replace(/^[/!！]+/, '')
      if (!cmdName) return fail('指令名不能为空')

      const lower = cmdName.toLowerCase()
      if (HARNESS_COMMANDS.has(lower)) {
        return fail('不能通过 run_command 调用 Harness 自己的指令')
      }

      const matched = available.find(
        info => info.name.toLowerCase() === lower || info.aliases.some(alias => alias.toLowerCase() === lower),
      )
      if (!matched) {
        const names = available.map(info => info.name)
        const hint = names.length ? `可用指令：${names.join('、')}` : '当前没有其他插件注册可用指令'
        return fail(`未找到指令 ${cmdName}。${hint}`)
      }

      const prefix = resolvePrefix(commands)
      const trimmedArgs = args.trim()
      const fullCommandLine = `${prefix}${cmdName}${trimmedArgs ? ' ' + trimmedArgs : ''}`

      const captured: h[][] = []
      const capture = (fragment: h.Fragment) => {
        const normalized = h.normalize(fragment)
        if (normalized.length) captured.push(normalized)
      }

      const parsed = parseChatKey(session.chat)
      const bots = ctx.get('bots') as Bots | undefined
      let realBot: Bot | undefined = bots?.get(parsed.sid)
      if (!realBot && bots) {
        for (const candidate of bots) {
          realBot = candidate
          break
        }
      }

      const virtualBot = createVirtualBot(realBot, parsed, capture)
      const channelId = parsed.channelId || 'private:harness-owner'
      const fallbackUserId = channelId.startsWith('private:') && channelId.length > 'private:'.length
        ? channelId.slice('private:'.length)
        : 'harness-owner'
      const ownerUserId = pickOwnerId(await owners.list(), virtualBot.platform) ?? fallbackUserId

      const now = Date.now()
      const isDirect = channelId.startsWith('private:')
      const guildId = isDirect ? undefined : channelId
      const event: NeutralEvent = {
        sn: 0,
        type: 'message-created',
        platform: virtualBot.platform,
        self_id: virtualBot.selfId,
        timestamp: now,
        user: { id: ownerUserId },
        channel: { id: channelId },
        ...guildId ? { guild: { id: guildId } } : {},
        message: { content: fullCommandLine },
      }

      const virtualSession: VirtualSession = {
        [VIRTUAL_SESSION]: true,
        bot: virtualBot,
        event,
        type: 'message-created',
        platform: virtualBot.platform,
        selfId: virtualBot.selfId,
        timestamp: now,
        userId: ownerUserId,
        channelId,
        guildId,
        isDirect,
        content: fullCommandLine,
        elements: h.parse(fullCommandLine),
        stripped: { content: fullCommandLine, atSelf: true },
        async send(fragment) {
          capture(fragment)
          return []
        },
        async reply(fragment) {
          capture(fragment)
          return []
        },
        async sendQueued(fragment) {
          capture(fragment)
          return []
        },
        async prompt() {
          return undefined
        },
      }

      await ctx.waterfall('bot/message', virtualSession, async () => {})
      return formatCaptured(captured)
    },
  })
}
