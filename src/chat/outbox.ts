import { h, type Bot } from '@luckylillia-dev/plugin-sdk'
import { prepareMarkdownMedia, type MediaContext } from './media.js'

/** Characters of one QQ message */
export const PART_LENGTH = 1500
/** More parts than this go as one forwarded message, where the bot can */
const FORWARD_OVER = 3
/** Between two messages: QQ takes faster for spam */
const INTERVAL = 1200

/** Splits at line ends where it can, so code keeps its lines */
export function splitText(text: string, size = PART_LENGTH): string[] {
  const parts: string[] = []
  let rest = text.trim()
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size / 2) cut = size
    parts.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest) parts.push(rest)
  return parts
}

export interface ReplyTarget {
  messageId?: string
  referrer?: unknown
  userId?: string
}

export interface Target extends ReplyTarget {
  bot: Bot
  channelId: string
}

type QueueItem =
  | { kind: 'text'; text: string; reply?: ReplyTarget }
  | { kind: 'rich'; rich: h.Fragment; fallback: string; reply?: ReplyTarget }
  | { kind: 'media'; fragment: h.Fragment; reply?: ReplyTarget }

function sameReplyTarget(a?: ReplyTarget, b?: ReplyTarget): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.messageId !== undefined && a.messageId === b.messageId && a.referrer === b.referrer
}

/**
 * The messages of one chat, in order and spaced out. What comes while one is being sent waits and goes out
 * together with the others waiting, as one message (progress in bursts makes no flood).
 */
export class Outbox {
  private buffer: QueueItem[] = []
  private flushing?: Promise<void>
  private last = 0
  private sendingUserId?: string

  /** The userId whose reply is currently being delivered through bot.sendMessage */
  get activeUserId(): string | undefined {
    return this.sendingUserId
  }

  constructor(
    private target: Target,
    private readonly interval = INTERVAL,
    private readonly onError?: (error: unknown) => void,
    private readonly media?: MediaContext,
  ) {}

  /** The latest message's bot and channel: answers go where the owner wrote last */
  retarget(target: Target) {
    this.target = target
  }

  send(text: string, reply?: ReplyTarget): Promise<void> {
    if (!text.trim()) return Promise.resolve()
    this.buffer.push({ kind: 'text', text: text.trim(), reply })
    return this.flushing ??= this.flush()
  }

  /** Sends a rich fragment (e.g. markdown with buttons), falling back to markdown/plain text if rejected */
  sendRich(rich: h.Fragment, fallback: string, reply?: ReplyTarget): Promise<void> {
    this.buffer.push({ kind: 'rich', rich, fallback: fallback.trim(), reply })
    return this.flushing ??= this.flush()
  }

  /** Sends a standalone native media fragment (e.g. h.image for PNG/GIF without Markdown wrapper) */
  sendMedia(fragment: h.Fragment, reply?: ReplyTarget): Promise<void> {
    this.buffer.push({ kind: 'media', fragment, reply })
    return this.flushing ??= this.flush()
  }

  /** Resolves once everything queued is sent */
  async drain() {
    while (this.flushing) await this.flushing
  }

  private async wait() {
    const left = this.last + this.interval - Date.now()
    if (left > 0) await new Promise(resolve => setTimeout(resolve, left))
  }

  private async sendFragment(
    bot: Bot,
    channelId: string,
    markdown: h.Fragment,
    plain: h.Fragment,
    options?: { quote?: string; referrer?: unknown },
  ) {
    try {
      await bot.sendMessage(channelId, markdown, options)
    } catch {
      // Fall back to plain text when a platform rejects native markdown at send time
      await bot.sendMessage(channelId, plain, options)
    }
  }

  private async sendText(
    bot: Bot,
    channelId: string,
    text: string,
    options?: { quote?: string; referrer?: unknown },
  ) {
    const parts = splitText(text)
    if (parts.length > FORWARD_OVER && bot.features.includes('message.forward')) {
      const prepared = await Promise.all(parts.map(part => prepareMarkdownMedia(part, bot, this.media)))
      try {
        const markdown = h('message', { forward: true }, prepared.map(item => h('message', {}, item.markdownFragment ?? item.plain)))
        const plain = h('message', { forward: true }, prepared.map(item => h('message', {}, item.plain)))
        await this.sendFragment(bot, channelId, markdown, plain, options)
      } finally {
        await Promise.all(prepared.map(item => item.cleanup()))
      }
    } else {
      let quotedUsed = false
      const nextOptions = () => {
        if (!quotedUsed) {
          quotedUsed = true
          return options
        }
        return options?.referrer !== undefined ? { referrer: options.referrer } : undefined
      }
      for (const [index, part] of parts.entries()) {
        if (index) await this.wait()
        const prepared = await prepareMarkdownMedia(part, bot, this.media)
        try {
          if (prepared.markdownFragment) {
            await this.sendFragment(bot, channelId, prepared.markdownFragment, prepared.plain, nextOptions())
            this.last = Date.now()
          }
          for (const nativeImg of prepared.nativeImages) {
            if (quotedUsed) await this.wait()
            await bot.sendMessage(channelId, nativeImg, nextOptions())
            this.last = Date.now()
          }
        } finally {
          await prepared.cleanup()
        }
      }
    }
  }

  private optionsOf(reply?: ReplyTarget): { quote?: string; referrer?: unknown } | undefined {
    const messageId = reply !== undefined ? reply.messageId : this.target.messageId
    const referrer = reply !== undefined ? reply.referrer : this.target.referrer
    if (!messageId && referrer === undefined) return undefined
    return {
      ...messageId ? { quote: messageId } : {},
      ...referrer !== undefined ? { referrer } : {},
    }
  }

  private async flush() {
    try {
      while (this.buffer.length) {
        await this.wait()
        const { bot, channelId } = this.target
        const first = this.buffer[0]
        const options = this.optionsOf(first.reply)
        this.sendingUserId = first.reply?.userId ?? this.target.userId
        if (first.kind === 'media') {
          this.buffer.shift()
          try {
            await bot.sendMessage(channelId, first.fragment, options)
          } catch (error) {
            this.onError?.(error)
          } finally {
            this.sendingUserId = undefined
          }
          this.last = Date.now()
          continue
        }
        if (first.kind === 'rich') {
          this.buffer.shift()
          try {
            try {
              await bot.sendMessage(channelId, first.rich, options)
            } catch {
              if (first.fallback) await this.sendText(bot, channelId, first.fallback, options)
            }
          } catch (error) {
            this.onError?.(error)
          } finally {
            this.sendingUserId = undefined
          }
          this.last = Date.now()
          continue
        }
        // Merge consecutive queued text messages only when they target the exact same message
        const texts: string[] = []
        while (this.buffer.length && this.buffer[0].kind === 'text' && sameReplyTarget(this.buffer[0].reply, first.reply)) {
          texts.push((this.buffer.shift() as Extract<QueueItem, { kind: 'text' }>).text)
        }
        try {
          await this.sendText(bot, channelId, texts.join('\n\n'), options)
        } catch (error) {
          // Nothing to tell the owner through: the channel is what failed
          this.onError?.(error)
        } finally {
          this.sendingUserId = undefined
        }
        this.last = Date.now()
      }
    } finally {
      // Cleared synchronously before the returned promise settles, preventing a microtask race
      // where send() sees a stale `this.flushing` after the while loop already exited.
      this.flushing = undefined
      if (this.buffer.length) this.flushing = this.flush()
    }
  }
}
