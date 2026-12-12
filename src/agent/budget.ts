import { readFile, writeFile } from 'node:fs/promises'
import type { ChatMessage, ToolSpec } from '../ai.js'

/** Characters per token, roughly, for text mixing Chinese and code: an estimate, not a tokenizer (design §12) */
const CHARS_PER_TOKEN = 3

function charsOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + charsOf(item), 0)
  if (value && typeof value === 'object') {
    const part = value as Record<string, unknown>
    // An image costs about the same whatever its size
    if (part.type === 'image') return 1000 * CHARS_PER_TOKEN
    return Object.values(part).reduce((sum: number, item) => sum + charsOf(item), 0)
  }
  return 0
}

export function estimateTokens(value: unknown): number {
  return Math.ceil(charsOf(value) / CHARS_PER_TOKEN)
}

/** The input of the next request: the last answer's usage plus what came since, or everything estimated */
export function estimateInput(messages: ChatMessage[], specs: ToolSpec[], last?: { tokens: number; since: ChatMessage[] }): number {
  if (last) return last.tokens + estimateTokens(last.since)
  return estimateTokens(messages) + estimateTokens(JSON.stringify(specs))
}

/** Tokens used today (local date), kept in a file so a restart does not reset them */
export class DailyBudget {
  private day = ''
  private used = 0
  private loaded?: Promise<void>
  private saving = Promise.resolve()

  constructor(private readonly file: string | undefined, private readonly limit: () => number) {}

  private today() {
    const now = new Date()
    return `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
  }

  private load() {
    this.loaded ??= (async () => {
      if (!this.file) return
      try {
        const saved = JSON.parse(await readFile(this.file, 'utf8'))
        if (saved?.day === this.today() && Number.isFinite(saved.used)) {
          this.day = saved.day
          this.used = saved.used
        }
      } catch {}
    })()
    return this.loaded
  }

  async spent(): Promise<number> {
    await this.load()
    if (this.day !== this.today()) {
      this.day = this.today()
      this.used = 0
    }
    return this.used
  }

  /** Whether `tokens` more fit; a limit of 0 means none */
  async allows(tokens: number): Promise<boolean> {
    const limit = this.limit()
    return !limit || await this.spent() + tokens <= limit
  }

  async add(tokens: number) {
    await this.spent()
    this.used += tokens
    const file = this.file
    if (!file) return
    const data = JSON.stringify({ day: this.day, used: this.used })
    this.saving = this.saving.then(() => writeFile(file, data)).catch(() => {})
    await this.saving
  }
}
