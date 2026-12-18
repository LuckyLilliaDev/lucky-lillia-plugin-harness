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
    // Opaque provider signatures (e.g. Gemini thoughtSignature) are not text tokens
    return Object.entries(part).reduce((sum: number, [key, item]) => (key === 'thoughtSignature' ? sum : sum + charsOf(item)), 0)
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

/** Formats token counts into concise human-readable units (e.g. `512`, `12.5K`, `27.92M`, `1.20B`). */
export function formatTokens(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0))
  if (n < 1_000) return String(n)
  const trim = (val: string) => val.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
  if (n < 1_000_000) return `${trim((n / 1_000).toFixed(2))}K`
  if (n < 1_000_000_000) return `${trim((n / 1_000_000).toFixed(2))}M`
  return `${trim((n / 1_000_000_000).toFixed(2))}B`
}

export function formatCacheSummary(input: number, cacheRead: number, cacheWrite = 0): string {
  if (cacheRead <= 0 && cacheWrite <= 0) return ''
  const parts: string[] = []
  if (cacheRead > 0) {
    const rate = input > 0 ? ` · ${Math.min(100, (cacheRead / input) * 100).toFixed(1)}%` : ''
    parts.push(`缓存命中 ${formatTokens(cacheRead)}${rate}`)
  }
  if (cacheWrite > 0) {
    parts.push(`缓存写入 ${formatTokens(cacheWrite)}`)
  }
  return `，${parts.join('，')}`
}

export interface ModelUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  calls: number
}

export interface UsageDetail {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  model?: string
}

export interface DailyUsageSnapshot {
  day: string
  total: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  calls: number
  limit: number
  models: Record<string, ModelUsage>
}

function sanitizeModels(raw: unknown): Record<string, ModelUsage> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, ModelUsage> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object') continue
    const item = value as Record<string, unknown>
    const input = typeof item.input === 'number' && Number.isFinite(item.input) ? item.input : 0
    const output = typeof item.output === 'number' && Number.isFinite(item.output) ? item.output : 0
    const cacheRead = typeof item.cacheRead === 'number' && Number.isFinite(item.cacheRead) ? item.cacheRead : 0
    const cacheWrite = typeof item.cacheWrite === 'number' && Number.isFinite(item.cacheWrite) ? item.cacheWrite : 0
    const total = typeof item.total === 'number' && Number.isFinite(item.total) ? item.total : input + output
    const calls = typeof item.calls === 'number' && Number.isFinite(item.calls) ? item.calls : 0
    out[key] = { input, output, cacheRead, cacheWrite, total, calls }
  }
  return out
}

/** Tokens used today (local date), kept in a file so a restart does not reset them */
export class DailyBudget {
  private day = ''
  private used = 0
  private inputUsed = 0
  private outputUsed = 0
  private cacheReadUsed = 0
  private cacheWriteUsed = 0
  private callCount = 0
  private models: Record<string, ModelUsage> = {}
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
          this.inputUsed = typeof saved.input === 'number' && Number.isFinite(saved.input) ? saved.input : 0
          this.outputUsed = typeof saved.output === 'number' && Number.isFinite(saved.output) ? saved.output : 0
          this.cacheReadUsed = typeof saved.cacheRead === 'number' && Number.isFinite(saved.cacheRead) ? saved.cacheRead : 0
          this.cacheWriteUsed = typeof saved.cacheWrite === 'number' && Number.isFinite(saved.cacheWrite) ? saved.cacheWrite : 0
          this.callCount = typeof saved.calls === 'number' && Number.isFinite(saved.calls) ? saved.calls : 0
          this.models = sanitizeModels(saved.models)
        }
      } catch {}
    })()
    return this.loaded
  }

  private resetIfNewDay() {
    const today = this.today()
    if (this.day !== today) {
      this.day = today
      this.used = 0
      this.inputUsed = 0
      this.outputUsed = 0
      this.cacheReadUsed = 0
      this.cacheWriteUsed = 0
      this.callCount = 0
      this.models = {}
    }
  }

  async spent(): Promise<number> {
    await this.load()
    this.resetIfNewDay()
    return this.used
  }

  async snapshot(): Promise<DailyUsageSnapshot> {
    await this.load()
    this.resetIfNewDay()
    const modelsCopy: Record<string, ModelUsage> = {}
    for (const [key, item] of Object.entries(this.models)) {
      modelsCopy[key] = { ...item }
    }
    return {
      day: this.day,
      total: this.used,
      input: this.inputUsed,
      output: this.outputUsed,
      cacheRead: this.cacheReadUsed,
      cacheWrite: this.cacheWriteUsed,
      calls: this.callCount,
      limit: this.limit(),
      models: modelsCopy,
    }
  }

  /** Whether `tokens` more fit; a limit of 0 means none */
  async allows(tokens: number): Promise<boolean> {
    const limit = this.limit()
    return !limit || await this.spent() + tokens <= limit
  }

  async add(tokens: number, detail?: UsageDetail) {
    await this.spent()
    this.used += tokens
    if (detail) {
      const inp = typeof detail.input === 'number' && Number.isFinite(detail.input) ? Math.max(0, detail.input) : 0
      const out = typeof detail.output === 'number' && Number.isFinite(detail.output) ? Math.max(0, detail.output) : 0
      const cRead = typeof detail.cacheRead === 'number' && Number.isFinite(detail.cacheRead) ? Math.max(0, detail.cacheRead) : 0
      const cWrite = typeof detail.cacheWrite === 'number' && Number.isFinite(detail.cacheWrite) ? Math.max(0, detail.cacheWrite) : 0
      this.inputUsed += inp
      this.outputUsed += out
      this.cacheReadUsed += cRead
      this.cacheWriteUsed += cWrite
      this.callCount += 1
      const model = detail.model?.trim()
      if (model) {
        const cur = this.models[model] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 }
        cur.input += inp
        cur.output += out
        cur.cacheRead += cRead
        cur.cacheWrite += cWrite
        cur.total += tokens
        cur.calls += 1
        this.models[model] = cur
      }
    }
    const file = this.file
    if (!file) return
    const data = JSON.stringify({
      day: this.day,
      used: this.used,
      input: this.inputUsed,
      output: this.outputUsed,
      cacheRead: this.cacheReadUsed,
      cacheWrite: this.cacheWriteUsed,
      calls: this.callCount,
      models: this.models,
    })
    this.saving = this.saving.then(() => writeFile(file, data)).catch(() => {})
    await this.saving
  }
}
