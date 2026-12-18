import { cacheTokensOf, type AiProvider, type ChatMessage, type ChatPart, type ChatResult, type ReasoningEffort } from '../ai.js'
import { estimateTokens, type DailyBudget } from '../agent/budget.js'

const SINGLE_FILLER = new Set([
  '嗯', '哦', '啊', '额', '哈', '草', '寄', '典', '乐', '麻',
  '呃', '唔', '咦', '呀', '哇', '嗷', '哼', '好', '行', '水', '摸',
])

const EMPTY_PHRASES = new Set([
  'test', 'testing', 'ping', 'ok', 'okay', 'hi', 'hey', 'hello', 'yo',
  'hh', 'hhh', 'hhhh', 'lol', 'lmao', 'xd', 'nb', '66', '666',
  '测试', '测试一下', '测一下', '测测',
  '在吗', '在么', '在不在', '在不在啊', '在不在呀', '活着吗', '活着没',
  '冒泡', '冒个泡', '打卡', '签到', '路过', '发呆',
  '水群', '水一下', '水一水', '水贴', '水一贴',
  '无聊', '好无聊', '真无聊', '没事', '没啥', '没啥事', '没事了', '算了', '随便',
  '哈哈', '哈哈哈', '呵呵', '嘻嘻', '嘿嘿', '呜呜', '嗯嗯', '哦哦', '啊啊',
  '禁言我', '禁我', '求禁言', '给我禁言', '来禁言我', '口球', '来个口球',
])

const KEYBOARD_MASH = /^(?:asdf|qwer|zxcv|hjkl|yuio|fghj|dfgh|erty|xcvb)+[a-z]{0,4}$/i
const CLASSIFIER_TIMEOUT_MS = 30_000

/**
 * Stage 1: fast deterministic detector for unambiguously meaningless messages (pure punctuation, repeated spam,
 * bare numbers, keyboard mash, empty test/water-chat pokes). Messages with images or quotes are left
 * to Stage 2 so valid visual or contextual follow-ups are evaluated with full context.
 */
export function detectMeaninglessMessage(content: string | ChatPart[]): string | undefined {
  if (typeof content !== 'string') return undefined
  // Mentions (`@昵称(QQ号)`, `@openid`, `@全体成员` from chat/index.ts atText) are not what the message says
  const text = content.replace(/@[^()\n@]{0,40}?\([^()\s]+\)|@\S+/gu, ' ').trim()
  if (!text) return '空消息'
  if (text.startsWith('[引用消息')) return undefined

  const stripped = text.replace(/[\p{P}\p{S}\s]/gu, '')
  if (!stripped) return '纯标点或符号'

  if (/^\d+$/u.test(stripped)) return '纯数字刷屏'
  if (/^(.)\1{2,}$/u.test(stripped)) return '重复字符刷屏'
  if (/^(.{2})\1{2,}$/u.test(stripped)) return '重复字符刷屏'

  const chars = [...stripped]
  if (chars.length === 1) {
    if (/^[a-zA-Z]$/.test(stripped) || SINGLE_FILLER.has(stripped)) return '无意义单字'
  }

  const lower = stripped.toLowerCase()
  if (EMPTY_PHRASES.has(lower)) return '无意义水群或空洞消息'
  if (stripped.length >= 4 && KEYBOARD_MASH.test(lower)) return '乱码刷屏'

  return undefined
}

export interface MeaninglessVerdict {
  mute: boolean
  reason?: string
}

export function parseClassifierResponse(raw: string): MeaninglessVerdict | undefined {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
    if (typeof parsed.mute !== 'boolean') return undefined
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
      ? parsed.reason.trim().slice(0, 60)
      : undefined
    return { mute: parsed.mute, ...reason ? { reason } : {} }
  } catch {
    return undefined
  }
}

export interface ClassifierDeps {
  ai: () => AiProvider
  settings: () => { ai?: string; model?: string; reasoningEffort?: ReasoningEffort }
  daily?: DailyBudget
  timeoutMs?: number
}

function buildUserPayload(content: string | ChatPart[], context?: string): string | ChatPart[] {
  const ctxPrefix = context?.trim()
    ? `[近期上下文（仅用于理解背景，不要把它当成待审核消息本身）]\n${context.trim()}\n\n`
    : ''
  if (typeof content === 'string') return `${ctxPrefix}待审核消息：\n${content}`
  const parts: ChatPart[] = [{ type: 'text', text: `${ctxPrefix}待审核消息（含附图）：` }]
  for (const part of content) parts.push(part)
  return parts
}

async function requestVerdict(
  ai: AiProvider,
  messages: ChatMessage[],
  settings: { ai?: string; model?: string; reasoningEffort?: ReasoningEffort },
  signal: AbortSignal,
): Promise<ChatResult> {
  const reasoningEffort = settings.reasoningEffort && settings.reasoningEffort !== 'none'
    ? 'low' as const
    : undefined
  const baseOptions = {
    ai: settings.ai || undefined,
    model: settings.model || undefined,
    ...reasoningEffort ? { reasoningEffort } : {},
    signal,
  }
  if (typeof ai.streamChat === 'function') {
    let result: ChatResult | undefined
    let text = ''
    for await (const chunk of ai.streamChat(messages, {
      ...baseOptions,
      body: { stream_options: { include_usage: true } },
    })) {
      if (chunk.type === 'text') text += chunk.text
      else if (chunk.type === 'done') result = chunk.result
    }
    if (result) return result
    if (text) return { text, ai: settings.ai ?? '', model: settings.model ?? '', raw: {} }
    throw new Error('Classifier stream ended without a result')
  }
  return ai.chat(messages, baseOptions)
}

/**
 * Stage 2: dedicated zero-persona, zero-tool AI gate that judges whether a group message violates the
 * configured meaningless-message prompt before it ever enters the roleplaying main agent loop.
 */
export async function classifyMeaninglessMessage(
  content: string | ChatPart[],
  rulePrompt: string,
  deps: ClassifierDeps,
  context?: string,
): Promise<MeaninglessVerdict> {
  const system = [
    '你是一个严格的群聊消息审核器，只负责判断用户发给机器人的「待审核消息」是否属于无意义消息。',
    '不要回答用户的问题，也不要陪聊，只按以下判定规则做二分类判断。',
    '如果提供了「近期上下文」，请结合上下文判断当前待审核消息是否是在承接有效的技术讨论、排查问题或具体求助；若只是借机水群、玩梗、闲聊或调戏仍应判定为无意义。',
    '',
    '判定规则：',
    rulePrompt.trim(),
    '',
    '输出格式要求（严格遵守）：',
    '- 只输出一个合法的 JSON 对象，不要包含 Markdown 代码块、解释或任何多余文字。',
    '- 判定为无意义消息时输出：{"mute":true,"reason":"简短中文原因（15字以内）"}',
    '- 允许正常回答时输出：{"mute":false}',
  ].join('\n')

  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    { role: 'user', content: buildUserPayload(content, context) },
  ]
  const signal = AbortSignal.timeout(deps.timeoutMs ?? CLASSIFIER_TIMEOUT_MS)
  const result = await requestVerdict(deps.ai(), messages, deps.settings(), signal)

  if (deps.daily) {
    const input = result.usage?.input ?? estimateTokens(messages)
    const output = result.usage?.output ?? estimateTokens(result.text)
    const { cacheRead, cacheWrite } = cacheTokensOf(result.usage)
    await deps.daily.add(input + output, {
      input,
      output,
      cacheRead,
      cacheWrite,
      model: result.model || deps.settings().model,
    })
  }

  return parseClassifierResponse(result.text) ?? { mute: false }
}
