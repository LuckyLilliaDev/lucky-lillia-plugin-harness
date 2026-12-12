import type { ChatPart } from '../ai.js'
import type { ToolResult } from '../types.js'

/** Cuts the text a result gives the model to `limit` characters, saying how much was left out */
export function truncateResult(result: ToolResult, limit: number): ToolResult {
  if (typeof result.content === 'string') return { ...result, content: truncateText(result.content, limit) }
  let left = limit
  const content: ChatPart[] = result.content.map((part) => {
    if (part.type !== 'text') return part
    const text = truncateText(part.text, Math.max(left, 0))
    left -= part.text.length
    return { ...part, text }
  })
  return { ...result, content }
}

export function truncateText(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n\n[输出被截断：共 ${text.length} 个字符，只保留了前 ${limit} 个。需要后面的内容就缩小范围，或者用 read 的 offset / limit 分段读]`
}
