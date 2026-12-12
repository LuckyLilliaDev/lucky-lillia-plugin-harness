// The model layer harness talks to: ctx.ai with tool calling (aiprovider 1.1, design §5.1).
// cordis first: TypeScript 7 splits `Context` in two when aiprovider's `declare module 'cordis'` is the first it sees
import type {} from '@luckylillia-dev/plugin-sdk'
export type {
  AiError, AiErrorKind, AiInfo, AiModelSelection, AiProvider, ChatMessage, ChatOptions, ChatPart, ChatResult, ReasoningEffort, StreamChunk, ToolCall, ToolSpec,
} from '@luckylillia-dev/plugin-aiprovider'
