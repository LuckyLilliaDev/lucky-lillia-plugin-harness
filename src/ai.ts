// The model layer harness talks to: ctx.ai with tool calling (aiprovider 1.1, design §5.1).
// cordis first: TypeScript 7 splits `Context` in two when aiprovider's `declare module 'cordis'` is the first it sees
import type {} from '@luckylillia-dev/plugin-sdk'
export type {
  AiError, AiErrorKind, AiInfo, AiModelSelection, AiProvider, ChatMessage, ChatOptions, ChatPart, ChatResult, ReasoningEffort, StreamChunk, ToolCall, ToolSpec,
} from '@luckylillia-dev/plugin-aiprovider'

export interface TokenUsage {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

export function cacheTokensOf(usage: unknown): { cacheRead: number; cacheWrite: number } {
  if (!usage || typeof usage !== 'object') return { cacheRead: 0, cacheWrite: 0 }
  const u = usage as Record<string, unknown>
  const cacheRead = typeof u.cacheRead === 'number' && Number.isFinite(u.cacheRead) && u.cacheRead > 0 ? u.cacheRead : 0
  const cacheWrite = typeof u.cacheWrite === 'number' && Number.isFinite(u.cacheWrite) && u.cacheWrite > 0 ? u.cacheWrite : 0
  return { cacheRead, cacheWrite }
}
