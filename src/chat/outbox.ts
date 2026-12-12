import { h, type Bot } from '@luckylillia-dev/plugin-sdk'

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

export interface Target {
  bot: Bot
  channelId: string
  /** Passive reply context (e.g. QQ official bot); passed through to sendMessage */
  referrer?: unknown
}

type QueueItem =
  | { kind: 'text'; text: string }
  | { kind: 'rich'; rich: h.Fragment; fallback: string }

/**
 * The messages of one chat, in order and spaced out. What comes while one is being sent waits and goes out
 * together with the others waiting, as one message (progress in bursts makes no flood).
 */
export class Outbox {
  private buffer: QueueItem[] = []
  private flushing?: Promise<void>
  private last = 0

  constructor(
    private target: Target,
    private readonly interval = INTERVAL,
    private readonly onError?: (error: unknown) => void,
  ) {}

  /** The latest message's bot and channel: answers go where the owner wrote last */
  retarget(target: Target) {
    this.target = target
  }

  send(text: string): Promise<void> {
    if (!text.trim()) return Promise.resolve()
    this.buffer.push({ kind: 'text', text: text.trim() })
    return this.flushing ??= this.flush().finally(() => this.flushing = undefined)
  }

  /** Sends a rich fragment (e.g. markdown with buttons), falling back to markdown/plain text if rejected */
  sendRich(rich: h.Fragment, fallback: string): Promise<void> {
    this.buffer.push({ kind: 'rich', rich, fallback: fallback.trim() })
    return this.flushing ??= this.flush().finally(() => this.flushing = undefined)
  }

  /** Resolves once everything queued is sent */
  async drain() {
    while (this.flushing) await this.flushing
  }

  private async wait() {
    const left = this.last + this.interval - Date.now()
    if (left > 0) await new Promise(resolve => setTimeout(resolve, left))
  }

  private async sendFragment(bot: Bot, channelId: string, markdown: h.Fragment, plain: h.Fragment, options?: { referrer?: unknown }) {
    try {
      await bot.sendMessage(channelId, markdown, options)
    } catch {
      // Fall back to plain text when a platform rejects native markdown at send time
      await bot.sendMessage(channelId, plain, options)
    }
  }

  private async sendText(bot: Bot, channelId: string, text: string, options?: { referrer?: unknown }) {
    const parts = splitText(text)
    if (parts.length > FORWARD_OVER && bot.features.includes('message.forward')) {
      const markdown = h('message', { forward: true }, parts.map(part => h('message', {}, h('markdown', {}, h.text(part)))))
      const plain = h('message', { forward: true }, parts.map(part => h('message', {}, h.text(part))))
      await this.sendFragment(bot, channelId, markdown, plain, options)
    } else {
      for (const [index, part] of parts.entries()) {
        if (index) await this.wait()
        await this.sendFragment(bot, channelId, h('markdown', {}, h.text(part)), h.text(part), options)
        this.last = Date.now()
      }
    }
  }

  private async flush() {
    while (this.buffer.length) {
      await this.wait()
      const { bot, channelId, referrer } = this.target
      const options = referrer !== undefined ? { referrer } : undefined
      const first = this.buffer[0]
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
        }
        this.last = Date.now()
        continue
      }
      // Merge consecutive queued text messages so bursts do not flood the chat
      const texts: string[] = []
      while (this.buffer.length && this.buffer[0].kind === 'text') {
        texts.push((this.buffer.shift() as Extract<QueueItem, { kind: 'text' }>).text)
      }
      try {
        await this.sendText(bot, channelId, texts.join('\n\n'), options)
      } catch (error) {
        // Nothing to tell the owner through: the channel is what failed
        this.onError?.(error)
      }
      this.last = Date.now()
    }
  }
}
