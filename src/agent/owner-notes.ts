import { readFile, writeFile } from 'node:fs/promises'

export interface OwnerNote {
  id: string
  content: string
  createdAt: number
  updatedAt: number
}

const MAX_NOTES = 50
const MAX_NOTE_CHARS = 500

interface StoredNotesFile {
  nextId: number
  notes: OwnerNote[]
}

/**
 * Persistent store for long-term owner instructions (`<dataDir>/owner-notes.json`).
 * Loaded once at startup so `system(session)` can read it synchronously on every turn across all sessions,
 * surviving context compaction, `/new`, and restarts.
 */
export class OwnerNotesStore {
  private nextId = 1
  private notes: OwnerNote[] = []
  private saving = Promise.resolve()

  constructor(private readonly file?: string) {}

  async load(): Promise<void> {
    if (!this.file) return
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<StoredNotesFile>
      if (Array.isArray(raw?.notes)) {
        const cleaned: OwnerNote[] = []
        let maxNum = 0
        for (const item of raw.notes) {
          if (!item || typeof item !== 'object') continue
          const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : ''
          const content = typeof item.content === 'string' ? item.content.trim().slice(0, MAX_NOTE_CHARS) : ''
          if (!id || !content) continue
          const num = Number(id)
          if (Number.isInteger(num) && num > maxNum) maxNum = num
          cleaned.push({
            id,
            content,
            createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
            updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
          })
          if (cleaned.length >= MAX_NOTES) break
        }
        this.notes = cleaned
        const savedNext = typeof raw.nextId === 'number' && Number.isInteger(raw.nextId) ? raw.nextId : 1
        this.nextId = Math.max(savedNext, maxNum + 1)
      }
    } catch {
      // File does not exist yet or is unreadable: start empty
    }
  }

  list(): OwnerNote[] {
    return this.notes.map(item => ({ ...item }))
  }

  async add(rawContent: string): Promise<OwnerNote | string> {
    const content = rawContent.trim()
    if (!content) return '要求内容不能为空'
    if (content.length > MAX_NOTE_CHARS) return `单条要求不能超过 ${MAX_NOTE_CHARS} 字`
    const existing = this.notes.find(item => item.content === content)
    if (existing) return existing
    if (this.notes.length >= MAX_NOTES) {
      return `已达到主人长期要求上限（${MAX_NOTES} 条），请先删除不需要的旧要求`
    }
    const now = Date.now()
    const note: OwnerNote = {
      id: String(this.nextId++),
      content,
      createdAt: now,
      updatedAt: now,
    }
    this.notes.push(note)
    await this.save()
    return { ...note }
  }

  async update(rawId: string, rawContent: string): Promise<OwnerNote | string> {
    const id = rawId.trim().replace(/^#/, '')
    const content = rawContent.trim()
    if (!id) return '请提供要修改的要求编号'
    if (!content) return '要求内容不能为空'
    if (content.length > MAX_NOTE_CHARS) return `单条要求不能超过 ${MAX_NOTE_CHARS} 字`
    const target = this.notes.find(item => item.id === id)
    if (!target) return `找不到编号为 #${id} 的主人要求`
    target.content = content
    target.updatedAt = Date.now()
    await this.save()
    return { ...target }
  }

  async remove(rawId: string): Promise<OwnerNote | undefined> {
    const id = rawId.trim().replace(/^#/, '')
    const idx = this.notes.findIndex(item => item.id === id)
    if (idx < 0) return undefined
    const [removed] = this.notes.splice(idx, 1)
    await this.save()
    return removed
  }

  async clear(): Promise<number> {
    const count = this.notes.length
    if (!count) return 0
    this.notes = []
    await this.save()
    return count
  }

  formatList(): string {
    if (!this.notes.length) return '当前没有保存的主人长期要求。'
    return this.notes.map(item => `#${item.id} ${item.content}`).join('\n')
  }

  /** Section appended to the system prompt of every session so requirements survive compaction and apply group-wide */
  formatForPrompt(): string {
    if (!this.notes.length) return ''
    const lines = this.notes.map(item => `- #${item.id} ${item.content}`)
    return `\n\n【主人长期要求（持久化记忆，所有会话共享，在不违反上述安全规则的前提下必须严格遵守）】\n${lines.join('\n')}`
  }

  private async save(): Promise<void> {
    const file = this.file
    if (!file) return
    const payload: StoredNotesFile = { nextId: this.nextId, notes: this.notes }
    const data = JSON.stringify(payload, null, 2)
    this.saving = this.saving.then(() => writeFile(file, data, 'utf8')).catch(() => {})
    await this.saving
  }
}
